import type { Knex } from 'knex';
import type { Context } from '../context.js';
import { nowMs, toNumber } from '../db.js';
import type { Row } from '../field.js';
import { ProblemError } from '../problem.js';
import { keyFits, wireKey } from '../records/keys.js';
import type { Serializer } from '../records/serializer.js';
import type { Registry } from '../registry.js';

export type ChangeOp = 'upsert' | 'delete';

/** A change waiting for its transaction to commit. */
export interface PendingChange {
  table: string;
  key: string;
  op: ChangeOp;
  tenant: string | null;
}

/** A change as the feed sends it. */
export interface FeedChange {
  table: string;
  op: ChangeOp;
  id: string | number;
  version?: string;
  at: string;
  data?: Record<string, unknown>;
}

export interface FeedPage {
  changes: FeedChange[];
  next_cursor: string;
  has_more: boolean;
}

interface ChangeRow {
  id: unknown;
  table_name: string;
  record_key: string;
  op: string;
  tenant: string | null;
  created_at: unknown;
}

/**
 * Writes and reads the change feed (section 11 of the specification).
 *
 * Changes are written once the transaction that made them commits, so the feed never announces a
 * change that was rolled back. Positions are the ids of the feed's rows. A row id is taken when
 * the row is written; a smaller id can still appear for a moment after a larger one (two requests
 * writing at once). So the feed never hands out a position past a gap in the ids that is younger
 * than `changes.gapSeconds`: the position it gives is the "horizon", below which every id is
 * either visible or will never appear.
 */
export class ChangeFeed {
  constructor(
    private readonly knex: Knex,
    private readonly registry: Registry,
    private readonly serializer: Serializer,
  ) {}

  get #table(): string {
    return this.registry.settings.tables.changes;
  }

  /** Writes changes now (call it after the transaction that made them committed). */
  async write(changes: readonly PendingChange[]): Promise<void> {
    if (changes.length === 0) {
      return;
    }
    const now = nowMs();
    const rows = changes.map((change) => ({
      table_name: change.table,
      record_key: [...change.key].slice(0, 255).join(''),
      op: change.op,
      tenant: change.tenant === null ? null : [...change.tenant].slice(0, 191).join(''),
      created_at: now,
    }));
    // One statement per row keeps ids in the order of the changes on every database.
    for (const row of rows) {
      await this.knex(this.#table).insert(row);
    }
  }

  /** Reads a cursor sent by a client: null when absent. */
  static parseCursor(cursor: unknown): number | null {
    if (cursor === undefined || cursor === null || cursor === '') {
      return null;
    }
    if (typeof cursor !== 'string' || !/^(0|[1-9]\d{0,15})$/.test(cursor) || !Number.isSafeInteger(Number(cursor))) {
      throw ProblemError.invalid('invalid_cursor', 'The cursor is not valid; start again without it.');
    }
    return Number(cursor);
  }

  /** The position every change up to which can be served safely. */
  async horizon(): Promise<number> {
    const gap = Math.max(0, this.registry.settings.changes.gapSeconds);
    if (gap === 0) {
      // No wait for late commits: right only where changes are written one at a time.
      const max = await this.knex(this.#table).max({ id: 'id' }).first();
      return toNumber((max as Record<string, unknown> | undefined)?.id);
    }
    const cut = nowMs() - gap * 1000;
    // The newest change old enough that nothing below it can still appear.
    const settledRow = await this.knex(this.#table).where('created_at', '<', cut).orderBy('id', 'desc').first('id');
    const settled = toNumber(settledRow?.id);

    // Younger changes count while their ids follow each other without a gap. Before any change is
    // old enough, ids are expected to start at 1: a first change with a larger id waits until it
    // is old enough, since a smaller id could still appear.
    let horizon = settled;
    const young = await this.knex(this.#table).where('id', '>', settled).orderBy('id').limit(10000).select('id');
    for (const row of young) {
      const id = toNumber(row.id);
      if (id !== horizon + 1) {
        break;
      }
      horizon = id;
    }
    return horizon;
  }

  /** The changes after `since`, oldest first, as the context sees them. */
  async read(
    context: Context,
    since: number,
    tables: readonly string[],
    limit: number,
    includeRecords: boolean,
  ): Promise<FeedPage> {
    await this.#checkCursor(since);
    const horizon = Math.max(since, await this.horizon());

    const query = this.knex(this.#table)
      .where('id', '>', since)
      .where('id', '<=', horizon)
      .whereIn('op', ['upsert', 'delete'])
      .whereIn('table_name', [...tables])
      .orderBy('id')
      .limit(limit + 1);
    const tenant = context.tenant;
    if (tenant !== null) {
      query.where((q) => {
        q.whereNull('tenant').orWhere('tenant', tenant);
      });
    }
    let rows: ChangeRow[] = await query;
    const hasMore = rows.length > limit;
    if (hasMore) {
      rows = rows.slice(0, limit);
    }
    const next = hasMore ? toNumber((rows[rows.length - 1] as ChangeRow).id) : horizon;
    return {
      changes: await this.#present(context, collapse(rows), includeRecords),
      next_cursor: String(next),
      has_more: hasMore,
    };
  }

  /**
   * Removes changes older than `days` days. The newest removed position is kept as a `pruned`
   * marker, so that a cursor older than what is kept is recognized (410 cursor_expired).
   *
   * @returns the number of changes removed
   */
  async prune(days: number): Promise<number> {
    const cut = nowMs() - Math.max(1, days) * 86_400_000;
    const floorRow = await this.knex(this.#table).where('created_at', '<', cut).orderBy('id', 'desc').first('id');
    if (floorRow === undefined) {
      return 0;
    }
    const floor = toNumber(floorRow.id);
    let removed = 0;
    for (;;) {
      const ids = (await this.knex(this.#table).where('id', '<', floor).orderBy('id').limit(500).select('id')).map(
        (row) => row.id,
      );
      if (ids.length > 0) {
        removed += toNumber(await this.knex(this.#table).whereIn('id', ids).delete());
      }
      if (ids.length < 500) {
        break;
      }
    }
    const updated = await this.knex(this.#table)
      .where('id', floor)
      .whereNot('op', 'pruned')
      .update({ op: 'pruned', tenant: null });
    return removed + toNumber(updated);
  }

  /**
   * A cursor older than what the feed keeps, or newer than anything it ever had (the database was
   * restored or reset), cannot be followed: the client must download the tables again.
   */
  async #checkCursor(since: number): Promise<void> {
    const oldest = await this.knex(this.#table).orderBy('id').first('id', 'op');
    const newestRow = await this.knex(this.#table).max({ id: 'id' }).first();
    const newest = toNumber((newestRow as Record<string, unknown> | undefined)?.id);
    const expired = (oldest !== undefined && oldest.op === 'pruned' && since < toNumber(oldest.id)) || since > newest;
    if (expired) {
      throw ProblemError.make(
        410,
        'cursor_expired',
        'The change feed no longer goes back that far. Download the tables again.',
      );
    }
  }

  /**
   * Turns rows into changes as the context sees the records now: a record it cannot see (any
   * more) is a deletion.
   */
  async #present(context: Context, rows: ChangeRow[], includeRecords: boolean): Promise<FeedChange[]> {
    const loaded = await this.#load(context, rows);
    const changes: FeedChange[] = [];
    for (const row of rows) {
      const resource = this.registry.resource(row.table_name);
      if (resource === undefined) {
        continue;
      }
      const found = row.op === 'upsert' ? loaded.get(row.table_name)?.get(row.record_key) : undefined;
      const record = found === undefined ? null : this.serializer.record(resource, found);
      const change: FeedChange = {
        table: row.table_name,
        op: record !== null ? 'upsert' : 'delete',
        id: resource.keyType === 'integer' ? wireKey('integer', row.record_key) : row.record_key,
        at: '',
      };
      if (record !== null) {
        change.version = String(record._version);
      }
      change.at = new Date(toNumber(row.created_at)).toISOString();
      if (record !== null && includeRecords) {
        change.data = record;
      }
      changes.push(change);
    }
    return changes;
  }

  /** Loads the records of the upserts with the context's scope, one query per table and chunk. */
  async #load(context: Context, rows: ChangeRow[]): Promise<Map<string, Map<string, Row>>> {
    const keys = new Map<string, Set<string>>();
    for (const row of rows) {
      if (row.op === 'upsert') {
        const set = keys.get(row.table_name) ?? new Set<string>();
        set.add(row.record_key);
        keys.set(row.table_name, set);
      }
    }
    const out = new Map<string, Map<string, Row>>();
    for (const [table, set] of keys) {
      const resource = this.registry.resource(table);
      if (resource === undefined) {
        continue;
      }
      const list = [...set]
        .map((key) => (resource.keyType === 'integer' ? wireKey('integer', key) : key))
        .filter((key) => keyFits(resource.keyType, key));
      const found = new Map<string, Row>();
      for (let i = 0; i < list.length; i += 500) {
        const chunk = list.slice(i, i + 500);
        const records: Row[] = await resource
          .query(this.knex, context)
          .whereIn(resource.qualify(resource.keyName), chunk as Knex.Value[]);
        for (const record of records) {
          if (await resource.authorize('read', record, context)) {
            found.set(String(record[resource.keyName]), record);
          }
        }
      }
      out.set(table, found);
    }
    return out;
  }
}

/** Keeps only the latest change of each record, in the order of those latest changes. */
function collapse(rows: ChangeRow[]): ChangeRow[] {
  const latest = new Map<string, ChangeRow>();
  for (const row of rows) {
    const id = `${row.table_name}\u0000${row.record_key}`;
    latest.delete(id);
    latest.set(id, row);
  }
  return [...latest.values()];
}
