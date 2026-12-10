import type { Knex } from 'knex';

/** The names of the package's own tables. */
export interface TableNames {
  tokens: string;
  changes: string;
  idempotency: string;
}

export const DEFAULT_TABLES: TableNames = {
  tokens: 'tarandaly_tokens',
  changes: 'tarandaly_changes',
  idempotency: 'tarandaly_idempotency_keys',
};

/**
 * Creates the package's tables when they do not exist yet. Times are kept as epoch milliseconds
 * (big integers), which mean the same on every database.
 */
export async function createTables(knex: Knex, names: TableNames = DEFAULT_TABLES): Promise<string[]> {
  const created: string[] = [];

  // Tokens of devices and integrations: only a SHA-256 hash of each is kept.
  if (!(await knex.schema.hasTable(names.tokens))) {
    await knex.schema.createTable(names.tokens, (table) => {
      table.bigIncrements('id').primary();
      table.string('name', 120).notNullable();
      table.string('token_hash', 64).notNullable().unique();
      table.text('abilities').notNullable();
      table.string('tenant', 191).nullable();
      table.string('user_id', 64).nullable().index();
      table.bigInteger('last_used_at').nullable();
      table.bigInteger('expires_at').nullable();
      table.bigInteger('revoked_at').nullable();
      table.bigInteger('created_at').notNullable();
      table.bigInteger('updated_at').notNullable();
    });
    created.push(names.tokens);
  }

  // The change feed: one row per change of a published record.
  if (!(await knex.schema.hasTable(names.changes))) {
    await knex.schema.createTable(names.changes, (table) => {
      table.bigIncrements('id').primary();
      table.string('table_name', 64).notNullable();
      table.string('record_key', 255).notNullable();
      table.string('op', 8).notNullable();
      table.string('tenant', 191).nullable();
      // UTC, written by the application (not the database clock).
      table.bigInteger('created_at').notNullable();
      table.index(['table_name', 'id']);
      table.index(['created_at']);
    });
    created.push(names.changes);
  }

  // Answers of creations sent with an Idempotency-Key.
  if (!(await knex.schema.hasTable(names.idempotency))) {
    await knex.schema.createTable(names.idempotency, (table) => {
      table.bigIncrements('id').primary();
      table.bigInteger('token_id').notNullable();
      table.string('idempotency_key', 128).notNullable();
      table.string('request_hash', 64).notNullable();
      table.integer('status').notNullable();
      table.text('response', 'longtext').notNullable();
      table.bigInteger('created_at').notNullable();
      table.unique(['token_id', 'idempotency_key']);
      table.index(['created_at']);
    });
    created.push(names.idempotency);
  }

  return created;
}

/** Drops the package's tables (for tests, or to remove the package). */
export async function dropTables(knex: Knex, names: TableNames = DEFAULT_TABLES): Promise<void> {
  await knex.schema.dropTableIfExists(names.idempotency);
  await knex.schema.dropTableIfExists(names.changes);
  await knex.schema.dropTableIfExists(names.tokens);
}
