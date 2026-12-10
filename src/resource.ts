import type { Knex } from 'knex';
import { ACTIONS, type Action } from './auth/abilities.js';
import type { Context } from './context.js';
import type { Field, Row } from './field.js';
import type { ValidationErrors } from './problem.js';

export type KeyType = 'integer' | 'string' | 'uuid';

export const TABLE_NAME_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;

/** What every hook receives. */
export interface HookArgs {
  context: Context;
  /** The transaction the write runs in: use it for every query of the hook. */
  trx: Knex.Transaction;
}

export interface CreatingArgs extends HookArgs {
  /** The row about to be inserted (column -> value): change it to set what the server owns. */
  row: Row;
  /** The validated values sent by the client, by field name. */
  values: Record<string, unknown>;
}

export interface UpdatingArgs extends HookArgs {
  /** The row as it will be saved (column -> value): change it to set what the server owns. */
  row: Row;
  /** The row as it was before the change. */
  before: Row;
  /** The validated values sent by the client, by field name (only the fields that change). */
  values: Record<string, unknown>;
}

export interface DeletingArgs extends HookArgs {
  /** The row about to be deleted. */
  row: Row;
}

export interface ValidateArgs {
  context: Context;
  /** The values sent by the client, by field name, already checked for their kinds. */
  values: Record<string, unknown>;
  /** The record being changed, or null while creating. */
  row: Row | null;
  db: Knex | Knex.Transaction;
}

type MaybePromise<T> = T | Promise<T>;

/** How a table is published. Only `table` and `fields` are required. */
export interface ResourceDefinition {
  /** The name of the table in the API (`[a-z][a-z0-9_]*`). */
  table: string;
  /** The table in your database (default: `table`). */
  dbTable?: string;
  /** The key column (default: `id`). Its name is also the key's name in the API. */
  key?: string;
  /** `integer` (default), `string` or `uuid`. */
  keyType?: KeyType;
  /**
   * Gives the key of a new record when the database does not (UUIDs are made for you when the
   * key type is `uuid`).
   */
  generateKey?: (context: Context) => MaybePromise<string | number>;
  label?: string;
  description?: string;
  /** The field that names a record (shown in relations and lists). */
  title?: string;
  /** What the table allows at all (tokens may allow less). Default: every action. */
  actions?: Action[];
  /** The published fields, in display order. The key is published on its own. */
  fields: Field[];
  /**
   * Fill `created_at` / `updated_at` columns when the API writes (`true`), or name the columns
   * (`{ createdAt: 'created', updatedAt: false }`).
   */
  timestamps?: boolean | { createdAt?: string | false; updatedAt?: string | false };
  /** Delete by setting this column to the current time (`true` means `deleted_at`). */
  softDeletes?: boolean | string;
  /**
   * Limits the records every request can reach (tenancy, hidden records...). Applied to lists,
   * reads, writes, relation checks and the change feed.
   */
  scope?: (query: Knex.QueryBuilder, context: Context) => void;
  /**
   * Whether the request may do `action` on the table (`row` null) or on a record. Runs after the
   * token's abilities. Default: allowed.
   */
  authorize?: (action: Action, row: Row | null, context: Context) => MaybePromise<boolean>;
  /**
   * The tenant a record belongs to: changes of other tenants are never sent to a token bound to a
   * tenant. Leave it out when the table is not split by tenant.
   */
  tenant?: (row: Row) => string | number | null | undefined;
  /** Before a new record is inserted. Throw a ProblemError to refuse. */
  creating?: (args: CreatingArgs) => MaybePromise<void>;
  /** Before a changed record is saved. Throw a ProblemError to refuse. */
  updating?: (args: UpdatingArgs) => MaybePromise<void>;
  /** Before a record is deleted. Throw a ProblemError to refuse. */
  deleting?: (args: DeletingArgs) => MaybePromise<void>;
  /** Rules about several fields: return messages by field name (`_` for the whole record). */
  validate?: (args: ValidateArgs) => MaybePromise<ValidationErrors | null | undefined | void>;
}

function headline(name: string): string {
  return name
    .split('_')
    .filter((word) => word !== '')
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
}

/** A published table. Create it with `defineResource()`. */
export class Resource {
  readonly table: string;
  readonly dbTable: string;
  readonly keyName: string;
  readonly keyType: KeyType;
  readonly label: string;
  readonly description: string | undefined;
  readonly title: string | undefined;
  readonly actions: readonly Action[];
  /** The published fields, without the key. */
  readonly fields: readonly Field[];
  readonly createdAtColumn: string | null;
  readonly updatedAtColumn: string | null;
  readonly softDeleteColumn: string | null;

  readonly #definition: ResourceDefinition;
  readonly #byName: Map<string, Field>;

  constructor(definition: ResourceDefinition) {
    this.#definition = definition;
    const where = `Resource "${String(definition.table)}"`;
    if (typeof definition.table !== 'string' || !TABLE_NAME_PATTERN.test(definition.table)) {
      throw new TypeError(`${where}: the table name must be lowercase letters, digits and underscores.`);
    }
    this.table = definition.table;
    this.dbTable = definition.dbTable ?? definition.table;
    this.keyName = definition.key ?? 'id';
    this.keyType = definition.keyType ?? 'integer';
    if (!['integer', 'string', 'uuid'].includes(this.keyType)) {
      throw new TypeError(`${where}: the key type must be integer, string or uuid.`);
    }
    this.label = definition.label ?? headline(definition.table);
    this.description = definition.description;
    this.title = definition.title;
    this.actions = definition.actions ?? [...ACTIONS];
    for (const action of this.actions) {
      if (!ACTIONS.includes(action)) {
        throw new TypeError(`${where}: unknown action "${String(action)}".`);
      }
    }

    const fields = definition.fields.filter((field) => field.name !== this.keyName);
    this.#byName = new Map();
    for (const field of fields) {
      if (this.#byName.has(field.name)) {
        throw new TypeError(`${where}: the field "${field.name}" is listed twice.`);
      }
      if ((field.kind === 'select' || field.kind === 'multi_select') && field.optionList.length === 0) {
        throw new TypeError(`${where}: the field "${field.name}" needs options.`);
      }
      this.#byName.set(field.name, field);
    }
    this.fields = fields;
    if (this.title !== undefined && this.title !== this.keyName && !this.#byName.has(this.title)) {
      throw new TypeError(`${where}: the title field "${this.title}" is not published.`);
    }

    const timestamps = definition.timestamps ?? false;
    const option = (value: string | false | undefined, fallback: string) =>
      value === false ? null : (value ?? fallback);
    this.createdAtColumn =
      timestamps === false ? null : timestamps === true ? 'created_at' : option(timestamps.createdAt, 'created_at');
    this.updatedAtColumn =
      timestamps === false ? null : timestamps === true ? 'updated_at' : option(timestamps.updatedAt, 'updated_at');
    const soft = definition.softDeletes ?? false;
    this.softDeleteColumn = soft === false ? null : soft === true ? 'deleted_at' : soft;
  }

  field(name: string): Field | undefined {
    return this.#byName.get(name);
  }

  /** A column of the table, qualified with the table's name (`customers.name`). */
  qualify(column: string): string {
    return `${this.dbTable}.${column}`;
  }

  /** The table's rows a context may reach: soft-deleted rows left out, then the resource's scope. */
  query(db: Knex | Knex.Transaction, context: Context): Knex.QueryBuilder {
    const query = db(this.dbTable).select(`${this.dbTable}.*`);
    if (this.softDeleteColumn !== null) {
      query.whereNull(this.qualify(this.softDeleteColumn));
    }
    this.#definition.scope?.(query, context);
    return query;
  }

  async authorize(action: Action, row: Row | null, context: Context): Promise<boolean> {
    const authorize = this.#definition.authorize;
    return authorize === undefined ? true : Boolean(await authorize(action, row, context));
  }

  tenantOf(row: Row): string | null {
    const tenant = this.#definition.tenant?.(row);
    return tenant === null || tenant === undefined ? null : String(tenant);
  }

  /** @internal */
  get hooks(): Pick<ResourceDefinition, 'creating' | 'updating' | 'deleting' | 'validate' | 'generateKey'> {
    const { creating, updating, deleting, validate, generateKey } = this.#definition;
    return { creating, updating, deleting, validate, generateKey };
  }
}

/**
 * Publishes a table of your database as a table of the Tarandaly Data API.
 *
 *     export const customers = defineResource({
 *       table: 'customers',
 *       title: 'name',
 *       fields: [
 *         field.text('name').required().max(120).searchable().sortable(),
 *         field.email('email').unique().filterable(),
 *       ],
 *       scope: (query, context) => { query.where('customers.team_id', context.tenant) },
 *     });
 */
export function defineResource(definition: ResourceDefinition): Resource {
  return new Resource(definition);
}
