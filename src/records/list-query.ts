import { createHash } from 'node:crypto';
import type { Knex } from 'knex';
import type { Dialect } from '../db.js';
import { toNumber } from '../db.js';
import type { Field, Row } from '../field.js';
import { isTextual } from '../kinds.js';
import { ProblemError } from '../problem.js';
import type { Registry } from '../registry.js';
import type { Resource } from '../resource.js';
import { addressKeyFits, wireKey } from './keys.js';
import { instantToDb, parseInstant } from './values.js';

/** The query string, as `URLSearchParams` or as an object (`filter[name][op]` already nested or not). */
export type QueryInput = URLSearchParams | Record<string, unknown>;

interface Filter {
  field: Field;
  op: string;
  value: string;
}

interface Sort {
  field: Field;
  desc: boolean;
}

export interface ListPage {
  rows: Row[];
  nextCursor: string | null;
  hasMore: boolean;
  total: number | null;
}

const ESCAPE = '!';

/** Escapes the wildcards of a text searched literally. */
export function escapeLike(text: string): string {
  return text
    .replaceAll(ESCAPE, ESCAPE + ESCAPE)
    .replaceAll('%', `${ESCAPE}%`)
    .replaceAll('_', `${ESCAPE}_`);
}

/** Reads `filter[name][op]=value` and `filter[name]=value` from a flat query string. */
function filtersOf(query: QueryInput): unknown {
  if (!(query instanceof URLSearchParams)) {
    return query.filter;
  }
  let found = false;
  const filters: Record<string, Record<string, string>> = {};
  for (const [name, value] of query) {
    const match = /^filter\[([^\]]*)\](?:\[([^\]]*)\])?$/.exec(name);
    if (match === null) {
      if (name === 'filter' || name.startsWith('filter[')) {
        throw ProblemError.invalid('invalid_filter', 'Write filters as filter[field][operator]=value.');
      }
      continue;
    }
    found = true;
    const field = match[1] ?? '';
    const op = match[2] ?? 'eq';
    filters[field] ??= {};
    (filters[field] as Record<string, string>)[op] = value;
  }
  return found ? filters : undefined;
}

function param(query: QueryInput, name: string): unknown {
  if (query instanceof URLSearchParams) {
    return query.has(name) ? query.get(name) : undefined;
  }
  return query[name];
}

/**
 * A list request: filters, search, sorting and paging, applied only to declared fields and only
 * as bound values.
 *
 * Without `sort`, pages follow the key (keyset paging: fast and stable while records change, which
 * is what clients downloading a table need). With `sort`, the cursor holds an offset tied to the
 * query it was made for.
 */
export class ListQuery {
  readonly #filters: Filter[] = [];
  #search: string | null = null;
  readonly #sort: Sort[] = [];
  #limit = 100;
  #cursor: { k?: string | number; o?: number; q?: string } | null = null;
  #only: string[] | null = null;
  #count = false;

  constructor(
    private readonly resource: Resource,
    query: QueryInput,
    private readonly registry: Registry,
  ) {
    this.#parseFilters(filtersOf(query));
    this.#parseSearch(param(query, 'search'));
    this.#parseSort(param(query, 'sort'));
    this.#parseLimit(param(query, 'limit'));
    this.#parseFields(param(query, 'fields'));
    const count = param(query, 'count');
    this.#count = typeof count === 'string' && ['1', 'true', 'on', 'yes'].includes(count.toLowerCase());
    this.#parseCursor(param(query, 'cursor'));
  }

  /** The fields asked for with `fields=`, or null for all. */
  get only(): string[] | null {
    return this.#only;
  }

  get #dialect(): Dialect {
    return this.registry.dialect;
  }

  /** Runs the query on the resource's scoped query. */
  async run(query: Knex.QueryBuilder): Promise<ListPage> {
    for (const filter of this.#filters) {
      this.#applyFilter(query, filter.field, filter.op, filter.value);
    }
    if (this.#search !== null) {
      this.#applySearch(query, this.#search);
    }
    let total: number | null = null;
    if (this.#count) {
      const counted = await query.clone().clearSelect().clearOrder().count({ total: '*' }).first();
      total = toNumber((counted as Record<string, unknown> | undefined)?.total);
    }
    const key = this.resource.qualify(this.resource.keyName);
    const offset = this.#cursor?.o ?? 0;
    if (this.#sort.length === 0) {
      query.orderBy(key, 'asc');
      if (this.#cursor?.k !== undefined) {
        query.where(key, '>', this.#cursor.k);
      }
    } else {
      for (const sort of this.#sort) {
        query.orderBy(this.resource.qualify(sort.field.columnName), sort.desc ? 'desc' : 'asc');
      }
      query.orderBy(key, 'asc');
      if (offset > 0) {
        query.offset(offset);
      }
    }

    const rows: Row[] = await query.limit(this.#limit + 1);
    const hasMore = rows.length > this.#limit;
    const page = rows.slice(0, this.#limit);
    let nextCursor: string | null = null;
    if (hasMore) {
      const last = page[page.length - 1] as Row;
      nextCursor =
        this.#sort.length === 0
          ? encode({ k: wireKey(this.resource.keyType, last[this.resource.keyName]) })
          : encode({ o: offset + this.#limit, q: this.#signature() });
    }
    return { rows: page, nextCursor, hasMore, total };
  }

  // --- Parsing ---------------------------------------------------------------

  #parseFilters(filters: unknown): void {
    if (filters === undefined || filters === null) {
      return;
    }
    if (typeof filters !== 'object' || Array.isArray(filters)) {
      throw ProblemError.invalid('invalid_filter', 'Write filters as filter[field][operator]=value.');
    }
    for (const [name, spec] of Object.entries(filters as Record<string, unknown>)) {
      const field = this.resource.field(name);
      if (field === undefined || field.filterOperators.length === 0) {
        throw ProblemError.invalid('invalid_filter', `The field [${name.slice(0, 64)}] cannot be filtered.`);
      }
      const pairs =
        spec !== null && typeof spec === 'object' && !Array.isArray(spec)
          ? (spec as Record<string, unknown>)
          : { eq: spec };
      for (const [op, value] of Object.entries(pairs)) {
        if (!(field.filterOperators as string[]).includes(op)) {
          throw ProblemError.invalid(
            'invalid_filter',
            `The field [${name}] cannot be filtered with [${op.slice(0, 32)}].`,
          );
        }
        if (value !== null && value !== undefined && typeof value === 'object') {
          throw ProblemError.invalid('invalid_filter', `The value of the filter on [${name}] must be text.`);
        }
        this.#filters.push({ field, op, value: value === null || value === undefined ? '' : String(value) });
      }
    }
  }

  #parseSearch(search: unknown): void {
    if (search === undefined || search === null || search === '') {
      return;
    }
    if (typeof search !== 'string' || [...search].length > 200) {
      throw ProblemError.invalid('invalid_request', 'The search is limited to 200 characters.');
    }
    if (!this.resource.fields.some((field) => field.isSearchable)) {
      throw ProblemError.invalid('invalid_request', 'This table cannot be searched.');
    }
    const term = search.trim();
    this.#search = term === '' ? null : term;
  }

  #parseSort(sort: unknown): void {
    if (sort === undefined || sort === null || sort === '') {
      return;
    }
    if (typeof sort !== 'string' || sort.length > 512) {
      throw ProblemError.invalid('invalid_sort', 'Write the sort as a comma-separated list of fields.');
    }
    for (const part of sort.split(',')) {
      const desc = part.startsWith('-');
      const name = part.replace(/^-+/, '');
      if (name === this.resource.keyName) {
        continue;
      }
      const field = this.resource.field(name);
      if (field === undefined || !field.isSortable) {
        throw ProblemError.invalid('invalid_sort', `The field [${name.slice(0, 64)}] cannot be sorted.`);
      }
      this.#sort.push({ field, desc });
    }
  }

  #parseLimit(limit: unknown): void {
    const { default: fallback, max } = this.registry.settings.pagination;
    if (limit === undefined || limit === null || limit === '') {
      this.#limit = Math.min(fallback, max);
      return;
    }
    const text = String(limit);
    if (typeof limit === 'object' || !/^\+?\d{1,9}$/.test(text) || Number(text) < 1) {
      throw ProblemError.invalid('invalid_request', 'The limit must be a positive whole number.');
    }
    this.#limit = Math.min(Number(text), max);
  }

  #parseFields(fields: unknown): void {
    if (fields === undefined) {
      return;
    }
    if (fields !== null && typeof fields !== 'string') {
      throw ProblemError.invalid('invalid_request', 'Write the fields as a comma-separated list.');
    }
    this.#only = [];
    for (const name of String(fields ?? '').split(',')) {
      if (name === '') {
        continue;
      }
      if (this.resource.field(name) === undefined) {
        throw ProblemError.invalid('invalid_request', `The field [${name.slice(0, 64)}] does not exist.`);
      }
      this.#only.push(name);
    }
  }

  #parseCursor(cursor: unknown): void {
    if (cursor === undefined || cursor === null || cursor === '') {
      return;
    }
    const decoded = typeof cursor === 'string' && cursor.length <= 1024 ? decode(cursor) : null;
    let valid = false;
    if (decoded !== null) {
      if (this.#sort.length === 0) {
        const k = decoded.k;
        valid =
          (typeof k === 'number' && Number.isSafeInteger(k)) ||
          (typeof k === 'string' && addressKeyFits(this.resource.keyType, k));
      } else {
        valid =
          typeof decoded.o === 'number' &&
          Number.isSafeInteger(decoded.o) &&
          decoded.o >= 0 &&
          decoded.q === this.#signature();
      }
    }
    if (!valid || decoded === null) {
      throw ProblemError.invalid('invalid_cursor', 'The cursor is not valid for this list; start again without it.');
    }
    this.#cursor = decoded as { k?: string | number; o?: number; q?: string };
  }

  // --- Applying --------------------------------------------------------------

  #applyFilter(query: Knex.QueryBuilder, field: Field, op: string, raw: string): void {
    const column = this.resource.qualify(field.columnName);
    const value = (text: string) => this.#cast(field, text);
    const list = () =>
      raw
        .split(',')
        .map((item) => item.trim())
        .filter((item) => item !== '')
        .map(value);

    if (field.kind === 'date' && op !== 'empty' && op !== 'not_empty') {
      const single = ['eq', 'neq', 'lt', 'lte', 'gt', 'gte'].includes(op);
      this.#applyDateFilter(query, field, column, op, single ? [value(raw) as string] : (list() as string[]));
      return;
    }

    switch (op) {
      case 'eq':
        query.where(column, '=', value(raw) as Knex.Value);
        break;
      case 'neq':
        query.where((q) => {
          q.where(column, '!=', value(raw) as Knex.Value).orWhereNull(column);
        });
        break;
      case 'lt':
        query.where(column, '<', value(raw) as Knex.Value);
        break;
      case 'lte':
        query.where(column, '<=', value(raw) as Knex.Value);
        break;
      case 'gt':
        query.where(column, '>', value(raw) as Knex.Value);
        break;
      case 'gte':
        query.where(column, '>=', value(raw) as Knex.Value);
        break;
      case 'in':
        query.whereIn(column, list() as Knex.Value[]);
        break;
      case 'not_in': {
        const values = list() as Knex.Value[];
        query.where((q) => {
          q.whereNotIn(column, values).orWhereNull(column);
        });
        break;
      }
      case 'between': {
        const values = list();
        if (values.length !== 2) {
          throw ProblemError.invalid('invalid_filter', `The filter between on [${field.name}] needs two values.`);
        }
        query.whereBetween(column, values as [Knex.Value, Knex.Value]);
        break;
      }
      case 'contains':
        if (field.kind === 'multi_select') {
          this.#like(query, column, `%"${escapeLike(raw)}"%`, 'and', true);
        } else {
          this.#like(query, column, `%${escapeLike(raw)}%`);
        }
        break;
      case 'starts_with':
        this.#like(query, column, `${escapeLike(raw)}%`);
        break;
      case 'ends_with':
        this.#like(query, column, `%${escapeLike(raw)}`);
        break;
      case 'empty':
        this.#empty(query, field, column, true);
        break;
      case 'not_empty':
        this.#empty(query, field, column, false);
        break;
      default:
        throw ProblemError.invalid('invalid_filter', `Unknown operator [${op}].`);
    }
  }

  /**
   * Days compare as ranges (`>= day` and `< next day`), so that a date stored with a time of day
   * still matches its day, and indexes are still used.
   */
  #applyDateFilter(query: Knex.QueryBuilder, field: Field, column: string, op: string, days: string[]): void {
    const next = (day: string) => {
      const date = new Date(`${day}T00:00:00Z`);
      date.setUTCDate(date.getUTCDate() + 1);
      return date.toISOString().slice(0, 10);
    };
    const on = (q: Knex.QueryBuilder, day: string) => {
      q.where(column, '>=', day).where(column, '<', next(day));
    };
    const anyOf = (q: Knex.QueryBuilder) => {
      for (const day of days) {
        q.orWhere((w) => on(w, day));
      }
    };
    const first = days[0] ?? '';
    switch (op) {
      case 'eq':
        query.where((q) => on(q, first));
        break;
      case 'neq':
        query.where((q) => {
          q.where(column, '<', first).orWhere(column, '>=', next(first)).orWhereNull(column);
        });
        break;
      case 'lt':
        query.where(column, '<', first);
        break;
      case 'lte':
        query.where(column, '<', next(first));
        break;
      case 'gt':
        query.where(column, '>=', next(first));
        break;
      case 'gte':
        query.where(column, '>=', first);
        break;
      case 'in':
        query.where(anyOf);
        break;
      case 'not_in':
        query.where((q) => {
          q.whereNot(anyOf).orWhereNull(column);
        });
        break;
      case 'between':
        if (days.length !== 2) {
          throw ProblemError.invalid('invalid_filter', `The filter between on [${field.name}] needs two values.`);
        }
        query.where(column, '>=', days[0] as string).where(column, '<', next(days[1] as string));
        break;
      default:
        throw ProblemError.invalid('invalid_filter', `Unknown operator [${op}].`);
    }
  }

  #empty(query: Knex.QueryBuilder, field: Field, column: string, empty: boolean): void {
    const textual = isTextual(field.kind) || field.kind === 'select' || field.kind === 'color';
    const structured = field.kind === 'multi_select' || field.kind === 'json';
    const blank = ['', '[]', '{}', 'null'];
    const text = this.#textColumn(column, true);
    if (empty) {
      query.where((q) => {
        q.whereNull(column);
        if (textual) {
          q.orWhere(column, '=', '');
        }
        if (structured) {
          q.orWhereRaw(`${text.sql} in (?, ?, ?, ?)`, [...text.bindings, ...blank]);
        }
      });
    } else {
      query.whereNotNull(column);
      if (textual) {
        query.where(column, '!=', '');
      }
      if (structured) {
        query.whereRaw(`${text.sql} not in (?, ?, ?, ?)`, [...text.bindings, ...blank]);
      }
    }
  }

  #applySearch(query: Knex.QueryBuilder, term: string): void {
    const pattern = `%${escapeLike(term)}%`;
    query.where((q) => {
      for (const field of this.resource.fields) {
        if (field.isSearchable) {
          this.#like(q, this.resource.qualify(field.columnName), pattern, 'or');
        }
      }
    });
  }

  /** A column read as text (`??` binds the column name, which Knex quotes). */
  #textColumn(column: string, structured: boolean): { sql: string; bindings: string[] } {
    switch (this.#dialect) {
      case 'pg':
        return { sql: '??::text', bindings: [column] };
      case 'mysql':
        return structured ? { sql: 'CAST(?? AS CHAR)', bindings: [column] } : { sql: '??', bindings: [column] };
      case 'mssql':
        return structured
          ? { sql: 'CAST(?? AS NVARCHAR(MAX))', bindings: [column] }
          : { sql: '??', bindings: [column] };
      default:
        return { sql: '??', bindings: [column] };
    }
  }

  /**
   * Case-insensitive LIKE with an escape character that means the same on SQLite, MySQL, MariaDB,
   * PostgreSQL and SQL Server. The column is a name from the resource's definition (quoted by
   * Knex); the pattern is always a bound value.
   */
  #like(query: Knex.QueryBuilder, column: string, pattern: string, boolean: 'and' | 'or' = 'and', structured = false) {
    const text = this.#textColumn(column, structured);
    const sql =
      this.#dialect === 'pg'
        ? `${text.sql} ILIKE ? ESCAPE '${ESCAPE}'`
        : `LOWER(${text.sql}) LIKE ? ESCAPE '${ESCAPE}'`;
    const bindings = [...text.bindings, this.#dialect === 'pg' ? pattern : pattern.toLowerCase()];
    if (boolean === 'or') {
      query.orWhereRaw(sql, bindings);
    } else {
      query.whereRaw(sql, bindings);
    }
  }

  /** A filter value of the field's kind, refused when it does not fit. */
  #cast(field: Field, value: string): unknown {
    const invalid = () =>
      ProblemError.invalid(
        'invalid_filter',
        `The value [${[...value].slice(0, 50).join('')}] does not fit the field [${field.name}].`,
      );
    switch (field.kind) {
      case 'integer':
        if (!/^-?\d{1,16}$/.test(value)) {
          throw invalid();
        }
        return Number(value);
      case 'decimal':
        if (!/^[+-]?(\d+(\.\d*)?|\.\d+)$/.test(value)) {
          throw invalid();
        }
        return value;
      case 'boolean': {
        const lower = value.toLowerCase();
        if (lower === 'true' || lower === '1') {
          return true;
        }
        if (lower === 'false' || lower === '0') {
          return false;
        }
        throw invalid();
      }
      case 'date': {
        const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
        const date = match === null ? null : new Date(`${value}T00:00:00Z`);
        if (date === null || Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value) {
          throw invalid();
        }
        return value;
      }
      case 'date_time': {
        const date = parseInstant(value);
        if (date === null) {
          throw invalid();
        }
        return instantToDb(date, this.#dialect);
      }
      case 'time':
        if (!/^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/.test(value)) {
          throw invalid();
        }
        return value.length === 5 ? `${value}:00` : value;
      case 'relation': {
        const related = this.registry.related(field);
        if (!addressKeyFits(related?.keyType ?? 'string', value)) {
          throw invalid();
        }
        return related?.keyType === 'integer' ? Number(value) : value;
      }
      default:
        if ([...value].length > 1000) {
          throw invalid();
        }
        return value;
    }
  }

  /** Ties an offset cursor to the query it was made for. */
  #signature(): string {
    const parts = [
      this.#sort.map((sort) => [sort.field.name, sort.desc]),
      this.#filters.map((filter) => [filter.field.name, filter.op, filter.value]),
      this.#search,
    ];
    return createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 12);
  }
}

function encode(data: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify({ v: 1, ...data })).toString('base64url');
}

function decode(cursor: string): Record<string, unknown> | null {
  if (!/^[A-Za-z0-9_-]+$/.test(cursor)) {
    return null;
  }
  try {
    const data: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    return data !== null && typeof data === 'object' && (data as Record<string, unknown>).v === 1
      ? (data as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}
