/**
 * A Knex migration that creates the package's tables, for applications that manage their schema
 * with `knex migrate`. Add a file to your migrations folder with:
 *
 *     export { up, down } from '@tarandaly/data-api/knex-migration';
 *
 * It uses the default table names; with other names, call `createTables(knex, names)` from a
 * migration of your own.
 */
import type { Knex } from 'knex';
import { createTables, DEFAULT_TABLES, dropTables } from './tables.js';

export async function up(knex: Knex): Promise<void> {
  await createTables(knex, DEFAULT_TABLES);
}

export async function down(knex: Knex): Promise<void> {
  await dropTables(knex, DEFAULT_TABLES);
}
