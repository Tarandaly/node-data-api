import { gunzipSync } from 'node:zlib';
import knexFactory, { type Knex } from 'knex';
import {
  type ApiRequest,
  createDataApi,
  type DataApi,
  type DataApiOptions,
  defineResource,
  dropTables,
  field,
  ProblemError,
} from '../src/index.js';

/** The database of the tests: SQLite in memory, or the server named by DB_CLIENT (CI). */
export function makeKnex(): Knex {
  const client = process.env.DB_CLIENT ?? 'better-sqlite3';
  if (client === 'better-sqlite3') {
    return knexFactory({
      client,
      connection: { filename: ':memory:' },
      useNullAsDefault: true,
      pool: {
        afterCreate: (connection: { pragma: (sql: string) => void }, done: (error: Error | null) => void) => {
          connection.pragma('foreign_keys = ON');
          done(null);
        },
      },
    });
  }
  const host = process.env.DB_HOST ?? '127.0.0.1';
  const port = Number(process.env.DB_PORT);
  const user = process.env.DB_USER ?? 'root';
  const password = process.env.DB_PASSWORD ?? '';
  const database = process.env.DB_DATABASE ?? 'tarandaly_test';
  if (client === 'mssql') {
    return knexFactory({
      client,
      connection: { server: host, port, user, password, database, options: { trustServerCertificate: true } },
    });
  }
  // MySQL 8.4 signs in with caching_sha2_password, which needs the server's public key without TLS:
  // acceptable for a test database on the same machine or CI network only.
  const connection: Record<string, unknown> = { host, port, user, password, database };
  if (client === 'mysql2') {
    connection.allowPublicKeyRetrieval = true;
  }
  return knexFactory({ client, connection: connection as Knex.StaticConnectionConfig });
}

export const DB_TABLES = ['invoices', 'products', 'customers', 'countries'];

/** Creates the tables of the tests (and the package's), empty but for two countries. */
export async function freshDatabase(knex: Knex, api: DataApi): Promise<void> {
  for (const table of DB_TABLES) {
    await knex.schema.dropTableIfExists(table);
  }
  await dropTables(knex, api.settings.tables);
  await knex.schema.createTable('countries', (table) => {
    table.increments('id');
    table.string('name', 80).notNullable();
    table.string('code', 2).notNullable();
  });
  await knex.schema.createTable('customers', (table) => {
    table.increments('id');
    table.string('name', 120).notNullable();
    table.string('email', 190).nullable().unique();
    table.string('status', 20).notNullable().defaultTo('active');
    table.text('tags').nullable();
    table.decimal('balance', 12, 2).notNullable().defaultTo(0);
    table.date('birthday').nullable();
    table.text('notes').nullable();
    table.integer('country_id').unsigned().nullable().references('id').inTable('countries');
    table.string('team', 20).nullable();
    table.boolean('vip').notNullable().defaultTo(false);
    table.time('opens_at').nullable();
    table.dateTime('created_at').nullable();
    table.dateTime('updated_at').nullable();
  });
  await knex.schema.createTable('products', (table) => {
    table.uuid('id').primary();
    table.string('sku', 40).notNullable().unique();
    table.string('name', 120).notNullable();
    table.decimal('price', 12, 2).notNullable();
    table.boolean('active').notNullable().defaultTo(true);
    table.text('attributes').nullable();
    table.string('color', 9).nullable();
    table.string('website', 255).nullable();
  });
  await knex.schema.createTable('invoices', (table) => {
    table.increments('id');
    table.string('number', 20).nullable();
    table.integer('customer_id').unsigned().notNullable().references('id').inTable('customers');
    table.string('status', 20).notNullable().defaultTo('draft');
    table.date('issued_on').notNullable();
    table.date('due_on').nullable();
    table.decimal('total', 12, 2).notNullable().defaultTo(0);
    table.dateTime('paid_at').nullable();
    table.dateTime('created_at').nullable();
    table.dateTime('updated_at').nullable();
  });
  await api.migrate();
  await knex('countries').insert([
    { name: 'Egypt', code: 'EG' },
    { name: 'Morocco', code: 'MA' },
  ]);
}

export const countries = defineResource({
  table: 'countries',
  title: 'name',
  actions: ['read'],
  fields: [
    field.text('name').required().max(80).sortable().searchable().filterable(['eq', 'contains', 'starts_with']),
    field.text('code').required().max(2).unique().filterable(['eq', 'in']),
  ],
});

export const customers = defineResource({
  table: 'customers',
  title: 'name',
  timestamps: true,
  fields: [
    field.text('name').required().max(120).sortable().searchable().filterable(),
    field.email('email').label('E-mail').max(190).unique().searchable().filterable(),
    field
      .select('status', [
        { value: 'active', label: 'Active', color: 'green' },
        { value: 'blocked', label: 'Blocked', color: 'red' },
      ])
      .required()
      .default('active')
      .sortable()
      .filterable(),
    field.multiSelect('tags', { vip: 'VIP', wholesale: 'Wholesale' }).filterable(),
    field.decimal('balance', 2).readOnly().sortable().filterable(),
    field.date('birthday').sortable().filterable(),
    field.longText('notes').max(5000),
    field.belongsTo('country_id', 'countries').label('Country').filterable(),
    field.boolean('vip').default(false).filterable(),
    field.time('opens_at').filterable(),
    field.dateTime('created_at').readOnly().role('created_at').sortable().filterable(['gte', 'lt', 'between']),
    field.dateTime('updated_at').readOnly().role('updated_at').sortable(),
  ],
  scope: (query, context) => {
    if (context.tenant !== null) {
      query.where('customers.team', context.tenant);
    }
  },
  tenant: (row) => (row.team as string | null) ?? null,
  creating: ({ row, context }) => {
    row.team = context.tenant;
  },
  deleting: async ({ row, trx }) => {
    const invoices = await trx('invoices')
      .where('customer_id', row.id as number)
      .first('id');
    if (invoices !== undefined) {
      throw ProblemError.conflict('A customer with invoices cannot be deleted.');
    }
  },
});

export const products = defineResource({
  table: 'products',
  keyType: 'uuid',
  title: 'name',
  fields: [
    field.text('sku').label('SKU').required().max(40).unique().filterable(['eq']),
    field.text('name').required().max(120).searchable().sortable(),
    field.decimal('price', 2).required().min(0).sortable().filterable(),
    field.boolean('active').default(true).filterable(),
    field.json('attributes'),
    field.color('color'),
    field.url('website'),
  ],
});

export const invoices = defineResource({
  table: 'invoices',
  title: 'number',
  timestamps: true,
  fields: [
    field.text('number').readOnly().filterable(['eq']),
    field
      .belongsTo('customer_id', () => customers)
      .label('Customer')
      .required()
      .filterable(),
    field.select('status', { draft: 'Draft', sent: 'Sent', paid: 'Paid' }).required().default('draft').filterable(),
    field.date('issued_on').required().sortable().filterable(),
    field.date('due_on'),
    field.decimal('total', 2).required().min(0),
    field.dateTime('paid_at').readOnly(),
  ],
  validate: ({ values, row }) => {
    const issued = (values.issued_on ?? row?.issued_on) as string | undefined;
    const due = values.due_on as string | null | undefined;
    if (typeof due === 'string' && typeof issued === 'string' && due < issued) {
      return { due_on: ['The due date cannot be before the issue date.'] };
    }
    return null;
  },
  creating: async ({ row, trx }) => {
    const last = await trx('invoices').max({ id: 'id' }).first();
    row.number = `INV-${String(Number(last?.id ?? 0) + 1).padStart(5, '0')}`;
  },
  updating: ({ row, before }) => {
    if (row.status === 'paid' && before.status !== 'paid') {
      row.paid_at = new Date('2026-12-01T10:00:00Z');
    }
  },
  authorize: (action, row) => action !== 'delete' || row === null || row.status === 'draft',
});

export function makeApi(knex: Knex, options: Partial<DataApiOptions> = {}): DataApi {
  return createDataApi({
    knex,
    name: 'Test shop',
    resources: [countries, customers, products, invoices],
    rateLimit: false,
    autoPrune: false,
    changes: { gapSeconds: 0 },
    ...options,
  });
}

export interface Answer {
  status: number;
  headers: Record<string, string>;
  json: Record<string, unknown> & { data?: unknown; [key: string]: unknown };
}

export interface CallOptions {
  token?: string | null;
  body?: unknown;
  headers?: Record<string, string>;
  ip?: string;
  secure?: boolean;
  host?: string;
}

/** Sends a request to the API as an adapter would (loopback, no compression). */
export async function call(api: DataApi, method: string, url: string, options: CallOptions = {}): Promise<Answer> {
  const [path = '/', query = ''] = url.split('?', 2) as [string, string?];
  const headers: Record<string, string> = { ...options.headers };
  if (options.token) {
    headers.authorization = `Bearer ${options.token}`;
  }
  let raw: Buffer | null = null;
  if (options.body !== undefined) {
    raw = Buffer.from(typeof options.body === 'string' ? options.body : JSON.stringify(options.body));
    headers['content-type'] ??= 'application/json';
  }
  const request: ApiRequest = {
    method,
    path,
    query: new URLSearchParams(query),
    headers,
    ip: options.ip ?? '127.0.0.1',
    secure: options.secure ?? false,
    host: options.host ?? 'localhost:3000',
    base: 'http://localhost:3000/tarandaly',
    readBody: async () => raw,
  };
  const answer = await api.handle(request);
  let body = answer.body;
  if (body !== null && answer.headers['Content-Encoding'] === 'gzip') {
    body = gunzipSync(body);
  }
  return {
    status: answer.status,
    headers: answer.headers,
    json: body === null || body.length === 0 ? {} : JSON.parse(body.toString('utf8')),
  };
}

/** A database and API ready for a test file, with one token that may do everything. */
/**
 * Another API with other options over the same database and connection: the tables, and the token
 * of the test file, are kept. On a database server, the test files of a run share one database, so
 * a second setup() would reset the tables under the first API.
 */
export async function variant(knex: Knex, options: Partial<DataApiOptions>) {
  const api = makeApi(knex, options);
  const { plain: token } = await api.tokens.create('Test computer', ['*']);
  return { knex, api, token };
}

export async function setup(options: Partial<DataApiOptions> = {}) {
  const knex = makeKnex();
  const api = makeApi(knex, options);
  await freshDatabase(knex, api);
  const { plain: token } = await api.tokens.create('Test computer', ['*']);
  return { knex, api, token };
}
