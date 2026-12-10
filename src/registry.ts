import type { Knex } from 'knex';
import { ACTIONS, type Action } from './auth/abilities.js';
import type { Context } from './context.js';
import { type Dialect, dialectOf } from './db.js';
import type { Field } from './field.js';
import type { Messages } from './messages.js';
import { type Resource, TABLE_NAME_PATTERN } from './resource.js';
import type { TableNames } from './tables.js';

/** The options of the API once defaults are applied. */
export interface Settings {
  name: string;
  requireHttps: boolean;
  trustProxy: (ip: string) => boolean;
  pagination: { default: number; max: number };
  /** Null turns `/v1/batch` off. */
  batchMaxOperations: number | null;
  maxRequestBytes: number;
  compress: boolean;
  requireIfMatch: boolean;
  rateLimit: { perMinute: number; unauthenticatedPerMinute: number } | null;
  changes: { retentionDays: number; maxLimit: number; gapSeconds: number };
  idempotencyTtlHours: number;
  autoPrune: boolean;
  tables: TableNames;
  messages: Messages;
}

export type TableAbilities = Record<Action, boolean>;

/**
 * The published resources, by table name, checked once when the API is created, and what a
 * context may do with each of them.
 */
export class Registry {
  readonly dialect: Dialect;
  readonly resources: ReadonlyMap<string, Resource>;
  readonly #abilities = new WeakMap<Context, Map<string, Promise<TableAbilities>>>();

  constructor(
    readonly knex: Knex,
    resources: readonly Resource[],
    readonly settings: Settings,
  ) {
    this.dialect = dialectOf(knex);
    const map = new Map<string, Resource>();
    for (const resource of resources) {
      if (!TABLE_NAME_PATTERN.test(resource.table)) {
        throw new TypeError(`Invalid table name "${resource.table}".`);
      }
      if (map.has(resource.table)) {
        throw new TypeError(`The table name "${resource.table}" is published twice.`);
      }
      map.set(resource.table, resource);
    }
    this.resources = map;
    for (const resource of map.values()) {
      for (const field of resource.fields) {
        if (field.kind !== 'relation') {
          continue;
        }
        const target = field.relatedTable;
        if (target === undefined || !map.has(target)) {
          throw new TypeError(
            `Resource "${resource.table}": the relation "${field.name}" points to "${String(target)}", which is not published.`,
          );
        }
      }
    }
  }

  resource(table: string): Resource | undefined {
    return this.resources.get(table);
  }

  /** The resource a relation field points to. */
  related(field: Field): Resource | undefined {
    const table = field.relatedTable;
    return table === undefined ? undefined : this.resources.get(table);
  }

  /**
   * What the context may do with a table: the resource's actions, the token's abilities and the
   * resource's authorization for the table as a whole (cached for the request).
   */
  abilities(resource: Resource, context: Context): Promise<TableAbilities> {
    let cache = this.#abilities.get(context);
    if (cache === undefined) {
      cache = new Map();
      this.#abilities.set(context, cache);
    }
    let found = cache.get(resource.table);
    if (found === undefined) {
      found = this.#compute(resource, context);
      cache.set(resource.table, found);
    }
    return found;
  }

  async #compute(resource: Resource, context: Context): Promise<TableAbilities> {
    const out = { read: false, create: false, update: false, delete: false };
    for (const action of ACTIONS) {
      out[action] =
        resource.actions.includes(action) &&
        context.can(resource.table, action) &&
        // Updates and deletions are authorized record by record.
        (action === 'update' || action === 'delete' || (await resource.authorize(action, null, context)));
    }
    return out;
  }

  /** The resources the context can read, in the order they were given. */
  async readable(context: Context): Promise<Resource[]> {
    const out: Resource[] = [];
    for (const resource of this.resources.values()) {
      if ((await this.abilities(resource, context)).read) {
        out.push(resource);
      }
    }
    return out;
  }

  /**
   * The context may write the field: it is not read-only and, for a relation, the context can read
   * the related table (a token never points to records it cannot see).
   */
  async writable(field: Field, context: Context): Promise<boolean> {
    if (field.isReadOnly) {
      return false;
    }
    if (field.kind !== 'relation') {
      return true;
    }
    const related = this.related(field);
    return related !== undefined && (await this.abilities(related, context)).read;
  }
}
