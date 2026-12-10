import type { Knex } from 'knex';

/** The databases the package knows how to talk to. */
export type Dialect = 'pg' | 'mysql' | 'sqlite' | 'mssql' | 'other';

/** The database family of a Knex instance (or transaction). */
export function dialectOf(db: Knex | Knex.Transaction): Dialect {
  const client = db.client as { dialect?: unknown; config?: { client?: unknown } };
  const name = String(client.dialect ?? client.config?.client ?? '').toLowerCase();
  if (name.includes('postgres') || name === 'pg' || name.includes('cockroach') || name.includes('redshift')) {
    return 'pg';
  }
  if (name.includes('mysql') || name.includes('maria')) {
    return 'mysql';
  }
  if (name.includes('sqlite')) {
    return 'sqlite';
  }
  if (name.includes('mssql')) {
    return 'mssql';
  }
  return 'other';
}

/** A number the database may give as text (PostgreSQL bigints, counts...). */
export function toNumber(value: unknown): number {
  if (typeof value === 'number') {
    return value;
  }
  if (typeof value === 'bigint') {
    return Number(value);
  }
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

/** The key an insert returned: `[{ id: 5 }]`, `[5]` (MySQL) or a bigint as text. */
export function insertedKey(result: unknown, keyColumn: string): unknown {
  const first = Array.isArray(result) ? result[0] : result;
  if (first !== null && typeof first === 'object' && !(first instanceof Date)) {
    return (first as Record<string, unknown>)[keyColumn];
  }
  return first;
}

interface DriverError {
  code?: unknown;
  errno?: unknown;
  number?: unknown;
  message?: unknown;
}

function errorParts(error: unknown): { code: string; errno: number; message: string } {
  const e = (error ?? {}) as DriverError;
  return {
    code: String(e.code ?? ''),
    errno: Number(e.errno ?? e.number ?? Number.NaN),
    message: String(e.message ?? '').toLowerCase(),
  };
}

/** A unique index refused the write. */
export function isUniqueViolation(error: unknown): boolean {
  const { code, errno, message } = errorParts(error);
  return (
    code === '23505' ||
    code === 'ER_DUP_ENTRY' ||
    errno === 1062 ||
    code === 'SQLITE_CONSTRAINT_UNIQUE' ||
    code === 'SQLITE_CONSTRAINT_PRIMARYKEY' ||
    errno === 2627 ||
    errno === 2601 ||
    message.includes('unique constraint') ||
    message.includes('duplicate key')
  );
}

/** A foreign key refused the write (a related record is missing, or other records use this one). */
export function isForeignKeyViolation(error: unknown): boolean {
  const { code, errno, message } = errorParts(error);
  return (
    code === '23503' ||
    code === 'ER_ROW_IS_REFERENCED_2' ||
    code === 'ER_NO_REFERENCED_ROW_2' ||
    errno === 1451 ||
    errno === 1452 ||
    errno === 1216 ||
    errno === 1217 ||
    code === 'SQLITE_CONSTRAINT_FOREIGNKEY' ||
    errno === 547 ||
    message.includes('foreign key constraint')
  );
}

/** Any integrity rule of the database refused the write (unique, foreign key, not null, check). */
export function isConstraintViolation(error: unknown): boolean {
  const { code, errno } = errorParts(error);
  return (
    isUniqueViolation(error) ||
    isForeignKeyViolation(error) ||
    code.startsWith('23') ||
    code.startsWith('SQLITE_CONSTRAINT') ||
    errno === 1048 ||
    errno === 3819 ||
    errno === 515
  );
}

/** Whether the database supports `SELECT ... FOR UPDATE` through Knex. */
export function supportsRowLocks(dialect: Dialect): boolean {
  return dialect === 'pg' || dialect === 'mysql' || dialect === 'mssql';
}

/** The current time in milliseconds (the package's own tables keep times as numbers). */
export function nowMs(): number {
  return Date.now();
}

/** A time kept by the package (epoch milliseconds, maybe as text) as a Date, or null. */
export function msToDate(value: unknown): Date | null {
  if (value === null || value === undefined || value === '') {
    return null;
  }
  const ms = toNumber(value);
  return ms > 0 ? new Date(ms) : null;
}
