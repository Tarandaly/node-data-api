import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import type { Action } from '../auth/abilities.js';
import type { ChangeFeed, PendingChange } from '../changes/feed.js';
import type { Context } from '../context.js';
import { insertedKey, isConstraintViolation, isForeignKeyViolation, supportsRowLocks } from '../db.js';
import type { Row } from '../field.js';
import { ProblemError } from '../problem.js';
import type { Registry } from '../registry.js';
import type { Resource } from '../resource.js';
import { checkIdempotencyKey, fingerprint, type IdempotencyGuard, type Outcome } from './idempotency.js';
import { quote, versionMatches } from './if-match.js';
import { addressKeyFits, wireKey } from './keys.js';
import type { Serializer, WireRecord } from './serializer.js';
import type { Validator } from './validator.js';
import { hookDatesToDb, instantToDb, toDb, toWire } from './values.js';

/** A transaction and the changes it made, written to the feed once it commits. */
export interface Unit {
  trx: Knex.Transaction;
  changes: PendingChange[];
}

/** Builds the address of a record (the `Location` of a creation). */
export type Locate = (table: string, key: string | number) => string | null;

/**
 * The writes of the API, shared by the record routes and the batch route, so that an operation of
 * a batch is authorized and validated exactly like the single request it stands for.
 *
 * Every operation checks, in order: the resource allows the action, the token has the ability, the
 * resource authorizes it, the record is within the resource's scope, the version matches, and the
 * values are valid.
 */
export class Operations {
  constructor(
    private readonly knex: Knex,
    private readonly registry: Registry,
    private readonly serializer: Serializer,
    private readonly validator: Validator,
    private readonly idempotency: IdempotencyGuard,
    private readonly feed: ChangeFeed,
  ) {}

  /**
   * Runs `work` in a transaction: a new one whose changes are written to the feed after it commits,
   * or a savepoint of `outer` (an atomic batch), whose changes join the outer ones when it succeeds.
   */
  async inUnit<T>(context: Context, outer: Unit | null, work: (unit: Unit) => Promise<T>): Promise<T> {
    const changes: PendingChange[] = [];
    const run = async (trx: Knex.Transaction) => {
      const restore = context.useDb(trx);
      try {
        return await work({ trx, changes });
      } finally {
        restore();
      }
    };
    if (outer !== null) {
      const result = await outer.trx.transaction(run);
      outer.changes.push(...changes);
      return result;
    }
    const result = await this.knex.transaction(run);
    await this.feed.write(changes);
    return result;
  }

  /** The resource of a table the context can read, and may use for `action`. */
  resource(table: string, context: Context, action: Action): Promise<Resource> {
    return this.#resource(table, context, action);
  }

  async #resource(table: string, context: Context, action: Action): Promise<Resource> {
    const resource = this.registry.resource(table);
    if (resource === undefined || !(await this.registry.abilities(resource, context)).read) {
      throw ProblemError.notFound();
    }
    if (action !== 'read' && (!resource.actions.includes(action) || !context.can(table, action))) {
      throw ProblemError.forbidden(`The token may not ${action} records of [${table}].`);
    }
    return resource;
  }

  /** A record within the resource's scope that the context may read. */
  async find(
    resource: Resource,
    id: string,
    context: Context,
    db: Knex | Knex.Transaction = this.knex,
    lock = false,
  ): Promise<Row> {
    if (!addressKeyFits(resource.keyType, id)) {
      throw ProblemError.notFound();
    }
    const query = resource.query(db, context).where(resource.qualify(resource.keyName), wireKey(resource.keyType, id));
    if (lock && supportsRowLocks(this.registry.dialect)) {
      query.forUpdate();
    }
    const row: Row | undefined = await query.first();
    if (row === undefined || !(await resource.authorize('read', row, context))) {
      throw ProblemError.notFound();
    }
    return row;
  }

  // --- Writes ----------------------------------------------------------------

  async create(
    context: Context,
    table: string,
    data: Record<string, unknown>,
    options: { idempotencyKey?: string | null; unit?: Unit | null; locate?: Locate } = {},
  ): Promise<Outcome> {
    const resource = await this.#resource(table, context, 'create');
    const run = async (store?: (trx: Knex.Transaction, outcome: Outcome) => Promise<void>) => {
      if (!(await resource.authorize('create', null, context))) {
        throw ProblemError.forbidden();
      }
      const values = await this.validator.validate(resource, data, context, null, options.unit?.trx ?? this.knex);
      return this.inUnit(context, options.unit ?? null, async (unit) => {
        const record = await this.#insert(resource, values, context, unit);
        const key = record[resource.keyName] as string | number;
        const headers: Record<string, string> = { ETag: quote(String(record._version)) };
        const location = options.locate?.(table, key);
        if (location) {
          headers.Location = location;
        }
        const outcome: Outcome = { status: 201, data: record, headers, replayed: false };
        await store?.(unit.trx, outcome);
        return outcome;
      });
    };
    const key = options.idempotencyKey ?? null;
    if (key === null) {
      return run();
    }
    checkIdempotencyKey(key);
    const hash = fingerprint(table, data);
    return this.idempotency.once(context, key, hash, options.unit?.trx ?? this.knex, () =>
      run((trx, outcome) => this.idempotency.store(trx, context, key, hash, outcome)),
    );
  }

  async update(
    context: Context,
    table: string,
    id: string,
    data: Record<string, unknown>,
    ifMatch: string[] | null,
    unit: Unit | null = null,
  ): Promise<Outcome> {
    this.#requireIfMatch(ifMatch);
    const resource = await this.#resource(table, context, 'update');
    const record = await this.inUnit(context, unit, async (current) => {
      const row = await this.find(resource, id, context, current.trx, true);
      if (!(await resource.authorize('update', row, context))) {
        throw ProblemError.forbidden();
      }
      this.#checkVersion(resource, row, ifMatch);
      const values = await this.validator.validate(resource, data, context, row, current.trx);
      return this.#update(resource, row, values, context, current);
    });
    return { status: 200, data: record, headers: { ETag: quote(String(record._version)) }, replayed: false };
  }

  async delete(
    context: Context,
    table: string,
    id: string,
    ifMatch: string[] | null,
    unit: Unit | null = null,
  ): Promise<Outcome> {
    this.#requireIfMatch(ifMatch);
    const resource = await this.#resource(table, context, 'delete');
    await this.inUnit(context, unit, async (current) => {
      const row = await this.find(resource, id, context, current.trx, true);
      if (!(await resource.authorize('delete', row, context))) {
        throw ProblemError.forbidden();
      }
      this.#checkVersion(resource, row, ifMatch);
      await resource.hooks.deleting?.({ context, trx: current.trx, row });
      const key = row[resource.keyName] as Knex.Value;
      try {
        const query = current.trx(resource.dbTable).where(resource.keyName, key);
        if (resource.softDeleteColumn !== null) {
          await query.update({ [resource.softDeleteColumn]: instantToDb(new Date(), this.registry.dialect) });
        } else {
          await query.delete();
        }
      } catch (error) {
        if (isForeignKeyViolation(error) || isConstraintViolation(error)) {
          throw ProblemError.conflict(this.registry.settings.messages.deleteConstraint);
        }
        throw error;
      }
      current.changes.push({ table, key: String(key), op: 'delete', tenant: resource.tenantOf(row) });
    });
    return { status: 204, data: null, headers: {}, replayed: false };
  }

  // --- Steps -----------------------------------------------------------------

  async #insert(
    resource: Resource,
    values: Record<string, unknown>,
    context: Context,
    unit: Unit,
  ): Promise<WireRecord> {
    const dialect = this.registry.dialect;
    const row: Row = {};
    for (const field of resource.fields) {
      if (field.isReadOnly || !field.isColumn) {
        continue;
      }
      if (Object.hasOwn(values, field.name)) {
        row[field.columnName] = toDb(field, values[field.name], dialect);
      } else if (field.hasDefault) {
        row[field.columnName] = toDb(field, field.defaultValue, dialect);
      }
    }
    const now = instantToDb(new Date(), dialect);
    if (resource.createdAtColumn !== null && row[resource.createdAtColumn] === undefined) {
      row[resource.createdAtColumn] = now;
    }
    if (resource.updatedAtColumn !== null && row[resource.updatedAtColumn] === undefined) {
      row[resource.updatedAtColumn] = now;
    }
    const generate = resource.hooks.generateKey;
    if (generate !== undefined) {
      row[resource.keyName] = await generate(context);
    } else if (resource.keyType === 'uuid') {
      row[resource.keyName] = randomUUID();
    }
    await resource.hooks.creating?.({ context, trx: unit.trx, row, values });
    hookDatesToDb(row, resource.fields, dialect);

    let result: unknown;
    try {
      const insert = unit.trx(resource.dbTable).insert(row);
      result = await (dialect === 'mysql' || dialect === 'other' ? insert : insert.returning(resource.keyName));
    } catch (error) {
      throw this.#saveError(error);
    }
    const key = row[resource.keyName] ?? insertedKey(result, resource.keyName);
    const saved: Row | undefined = await unit
      .trx(resource.dbTable)
      .where(resource.keyName, key as Knex.Value)
      .first();
    if (saved === undefined) {
      throw new Error(`The record created in [${resource.dbTable}] could not be read again.`);
    }
    unit.changes.push({
      table: resource.table,
      key: String(saved[resource.keyName]),
      op: 'upsert',
      tenant: resource.tenantOf(saved),
    });
    return this.serializer.record(resource, saved);
  }

  async #update(
    resource: Resource,
    before: Row,
    values: Record<string, unknown>,
    context: Context,
    unit: Unit,
  ): Promise<WireRecord> {
    const dialect = this.registry.dialect;
    const row: Row = { ...before };
    for (const field of resource.fields) {
      if (field.isReadOnly || !field.isColumn || !Object.hasOwn(values, field.name)) {
        continue;
      }
      // Unchanged values are left alone, so that a write of the same values changes nothing.
      const same =
        JSON.stringify(toWire(field, before[field.columnName])) ===
        JSON.stringify(toWire(field, toDb(field, values[field.name], dialect)));
      if (!same) {
        row[field.columnName] = toDb(field, values[field.name], dialect);
      }
    }
    await resource.hooks.updating?.({ context, trx: unit.trx, row, before, values });
    hookDatesToDb(row, resource.fields, dialect);

    const patch: Row = {};
    for (const [column, value] of Object.entries(row)) {
      if (column !== resource.keyName && !sameValue(before[column], value)) {
        patch[column] = value;
      }
    }
    const key = before[resource.keyName] as Knex.Value;
    if (Object.keys(patch).length > 0) {
      if (resource.updatedAtColumn !== null && !Object.hasOwn(patch, resource.updatedAtColumn)) {
        patch[resource.updatedAtColumn] = instantToDb(new Date(), dialect);
      }
      try {
        await unit.trx(resource.dbTable).where(resource.keyName, key).update(patch);
      } catch (error) {
        throw this.#saveError(error);
      }
    }
    const saved: Row | undefined = await unit.trx(resource.dbTable).where(resource.keyName, key).first();
    if (saved === undefined) {
      throw ProblemError.notFound();
    }
    if (Object.keys(patch).length > 0) {
      const oldTenant = resource.tenantOf(before);
      const tenant = resource.tenantOf(saved);
      if (oldTenant !== tenant) {
        // The record moved to another tenant: the tokens of the old one are told it left (the feed
        // sends it to them as a deletion, as they can no longer see it).
        unit.changes.push({ table: resource.table, key: String(key), op: 'upsert', tenant: oldTenant });
      }
      unit.changes.push({ table: resource.table, key: String(key), op: 'upsert', tenant });
    }
    return this.serializer.record(resource, saved);
  }

  #saveError(error: unknown): unknown {
    if (isConstraintViolation(error)) {
      return ProblemError.validation({ _: [this.registry.settings.messages.constraint] });
    }
    return error;
  }

  #checkVersion(resource: Resource, row: Row, ifMatch: string[] | null): void {
    if (ifMatch === null) {
      return;
    }
    const current = this.serializer.version(resource, row);
    if (!versionMatches(ifMatch, current)) {
      throw ProblemError.make(
        412,
        'version_mismatch',
        `The record changed since version ${ifMatch[0] ?? ''}.`,
        { current: this.serializer.record(resource, row) },
        { ETag: quote(current) },
      );
    }
  }

  #requireIfMatch(ifMatch: string[] | null): void {
    if (ifMatch === null && this.registry.settings.requireIfMatch) {
      throw ProblemError.make(428, 'precondition_required', 'Send If-Match with the version of the record you saw.');
    }
  }
}

/** Two values of a column are the same (dates compared by time). */
function sameValue(a: unknown, b: unknown): boolean {
  if (a instanceof Date || b instanceof Date) {
    const left = a instanceof Date ? a.getTime() : a;
    const right = b instanceof Date ? b.getTime() : b;
    return left === right;
  }
  return a === b;
}
