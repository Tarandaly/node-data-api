# Tarandaly Data API for Node.js

[![Tests](https://github.com/Tarandaly/node-data-api/actions/workflows/tests.yml/badge.svg)](https://github.com/Tarandaly/node-data-api/actions/workflows/tests.yml)
[![Checks](https://github.com/Tarandaly/node-data-api/actions/workflows/checks.yml/badge.svg)](https://github.com/Tarandaly/node-data-api/actions/workflows/checks.yml)
[![npm](https://img.shields.io/npm/v/@tarandaly/data-api.svg)](https://www.npmjs.com/package/@tarandaly/data-api)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)

Connect your Node.js application to the [Tarandaly](https://desktop.tarandaly.com) desktop app. You publish the
tables you choose; Tarandaly users then browse, filter, create, edit and delete those records in their own
workspaces, also while offline, and your application stays the only place where data is validated, authorized and
saved.

The package implements the [Tarandaly Data API v1](https://github.com/Tarandaly/data-api-spec) (an open OpenAPI 3.1
protocol) at the **Sync** conformance level, with batches and idempotency keys, on top of
[Knex](https://knexjs.org):

* schema discovery: the fields you publish, with their kinds, limits, options and relations;
* lists with filters, search, sorting and cursors, on the fields you declare only;
* reads and writes with optimistic concurrency (`_version`, `If-Match`, `412` with the current record);
* atomic batches and exactly-once creations (`Idempotency-Key`);
* a change feed with tombstones, `304` polling and no missed changes;
* tokens with per-table abilities, hashed at rest, rate limits, HTTPS enforcement and RFC 9457 errors;
* adapters for Express, Fastify, `node:http` and Fetch handlers (Hono, Next.js, Bun, Deno).

A complete example application lives in
[Tarandaly/node-data-api-example](https://github.com/Tarandaly/node-data-api-example). The same protocol is
available for Laravel in [Tarandaly/laravel-data-api](https://github.com/Tarandaly/laravel-data-api).

## Requirements

* Node.js 22.18 or newer
* Knex 3.1 or newer, with the driver of your database: SQLite (`better-sqlite3`), PostgreSQL (`pg`), MySQL or
  MariaDB (`mysql2`), SQL Server (`tedious`)
* Any framework: Express 4 or 5, Fastify 4 or 5, a plain `node:http` server, or anything that speaks the Fetch API

The package is ESM. CommonJS applications can load it with `require()` on Node.js 22.12 and newer.

## Installation

```bash
npm install @tarandaly/data-api knex
npm install better-sqlite3   # or pg, mysql2, tedious
```

## Quick start

**1. Describe your tables.** Draft a resource from a table of your database, then review it:

```bash
npx tarandaly-data-api resource customers
```

```js
// src/tarandaly.js
import { createDataApi, defineResource, field, ProblemError } from '@tarandaly/data-api';
import { knex } from './db.js';

export const countries = defineResource({
  table: 'countries',
  title: 'name',
  actions: ['read'],
  fields: [field.text('name').required().max(80).searchable().sortable()],
});

export const customers = defineResource({
  table: 'customers',
  title: 'name',
  timestamps: true, // fills created_at and updated_at
  fields: [
    field.text('name').required().max(120).searchable().sortable().filterable(),
    field.email('email').unique().searchable().filterable(),
    field.select('status', { active: 'Active', blocked: 'Blocked' }).default('active').filterable(),
    field.decimal('balance', 2).readOnly().sortable(),
    field.belongsTo('country_id', countries).filterable(),
    field.dateTime('created_at').readOnly().role('created_at'),
  ],
  // Optional: the records a token can reach.
  scope: (query, context) => {
    query.where('customers.team_id', context.tenant);
  },
  deleting: async ({ row, trx }) => {
    if (await trx('orders').where('customer_id', row.id).first()) {
      throw ProblemError.conflict('A customer with orders cannot be deleted.');
    }
  },
});

export const api = createDataApi({
  knex,
  name: 'My shop', // shown in Tarandaly
  resources: [countries, customers],
});
```

**2. Create the package's tables** (tokens, the change feed and idempotency keys), once:

```js
await api.migrate(); // or: npx tarandaly-data-api migrate
```

With `knex migrate`, add a migration that re-exports the package's:
`export { up, down } from '@tarandaly/data-api/knex-migration';`

**3. Mount the API.** Users paste the address where it is mounted (`https://your-app.example/tarandaly`):

```js
// Express
app.use('/tarandaly', api.express());

// Fastify
await app.register(api.fastify(), { prefix: '/tarandaly' });

// node:http
http.createServer(api.nodeHandler()).listen(3000);

// Hono, Next.js route handlers, Bun, Deno (Fetch API)
app.all('/tarandaly/*', (c) => api.fetch(c.req.raw, { ip: getConnInfo(c).remote.address }));
```

Mount it before body parsers when you can: the API reads the raw body itself, with its own size limit. A body
that `express.json()` already parsed is used as it is.

**4. Create a token** for each computer or person. Point the command to your API with a `tarandaly.config.js`:

```js
// tarandaly.config.js
export { api as default } from './src/tarandaly.js';
```

```bash
npx tarandaly-data-api token "Front desk PC" --abilities "customers:*,countries:read"
```

The token is shown once; only its SHA-256 hash is stored. In code: `await api.tokens.create(name, abilities)`.

**5. Connect Tarandaly.** In the desktop app, open **Connections** (under the Data Manager), press **Connect a
database** and choose **Web app**. Paste the address of the API and the token, press **Test connection** (it shows
the tables the token can read and what it may do with each), then save. Bring each table in with **Import a
table…**: Tarandaly keeps a copy of its records on the computer and sends every change to your application.

Tarandaly never creates tables or columns in your application: what it can see and change is what your resources
publish. The steps for Tarandaly users are in the [user guide](https://desktop.tarandaly.com/en/docs/web-apps).

## Fields

Only the fields a resource lists are published, and only the fields that are not read-only can be written: the
list is the allowlist of the API. The request body is never written to the database as it is.

| Builder | Kind | Value on the wire |
|---|---|---|
| `field.text(name)` | `text` | string (255 characters unless `.max()`) |
| `field.longText(name)` | `long_text` | string (`.format('markdown')` for Markdown) |
| `field.integer(name)` | `integer` | integer |
| `field.decimal(name, scale)` | `decimal` | string, such as `"12.50"` |
| `field.boolean(name)` | `boolean` | `true` / `false` |
| `field.date(name)` | `date` | `"YYYY-MM-DD"` |
| `field.dateTime(name)` | `date_time` | RFC 3339 in UTC, such as `"2026-12-06T10:15:00Z"` |
| `field.time(name)` | `time` | `"HH:MM:SS"` |
| `field.select(name, options)` | `select` | one option value |
| `field.multiSelect(name, options)` | `multi_select` | list of option values (stored as JSON text) |
| `field.email()`, `url()`, `phone()`, `color()` | same | string |
| `field.json(name)` | `json` | any JSON value (stored as JSON text) |
| `field.belongsTo(name, target)` | `relation` | key of a record of the target, given by its name (`'countries'`) or its resource |

Options are `{ value: 'Label' }`, or `[{ value: 'active', label: 'Active', color: 'green' }]` with a color from the
Tarandaly palette (`gray`, `red`, `orange`, `amber`, `yellow`, `lime`, `green`, `emerald`, `teal`, `cyan`, `sky`,
`blue`, `indigo`, `violet`, `purple`, `fuchsia`, `pink`, `rose`).

Modifiers:

| Modifier | Meaning |
|---|---|
| `.required()` | A value is needed to create a record, and it cannot be emptied. |
| `.nullable(false)` | `null` is refused (fields are nullable unless required). |
| `.readOnly()` | Published, never written through the API. |
| `.default(value)` | Used when a creation does not give the field. |
| `.max()`, `.min()`, `.scale()` | Limits of texts (characters) and numbers. |
| `.unique()` | No other record of the table has the value (for per-tenant uniqueness, use the resource's [`validate`](#validation)). |
| `.check((value, info) => message)` | A check of your own: return a message to refuse the value. |
| `.sortable()`, `.searchable()`, `.filterable()` | What lists may do with the field (`.filterable(['eq', 'in'])` to allow some operators only). |
| `.column('db_column')` | The column behind the field, when its name differs. |
| `.readUsing((row) => ...)` | A computed, read-only value. |
| `.role('created_at' \| 'updated_at')` | Tells clients the field holds that time. |
| `.label()`, `.description()` | Shown in Tarandaly. |

The key is published on its own: `key` (default `id`) and `keyType` (`integer`, `string` or `uuid`; UUIDs are
made for new records, or give `generateKey`).

## Who can do what

Every request goes through, in order:

1. **The token's abilities**: `customers:read`, `customers:write` (create and update), `customers:delete`,
   `customers:*`, `*:read`, or `*`. A token that cannot read a table does not see it at all (absent from the
   schema, `404`).
2. **The resource's actions**: `actions: ['read']` makes a table read-only for every token.
3. **Your authorization**: a token created with `--user <id>` acts as that user; `resolveUser` gives the user to
   your hooks as `context.user`, and the resource's `authorize(action, row, context)` decides (`row` is `null` for
   the table as a whole).
4. **The resource's scope**: `scope(query, context)` limits the records every request reaches: lists, reads,
   writes, relation checks and the change feed. A record outside the scope is "not found".
5. **Validation**: kinds, limits, options, relation targets the token can see, then your own checks.

```js
const api = createDataApi({
  knex,
  resources,
  resolveUser: (userId) => knex('users').where('id', userId).first(), // undefined refuses the token
});

const invoices = defineResource({
  table: 'invoices',
  fields: [/* ... */],
  authorize: (action, row, context) =>
    action === 'read' || context.user.role === 'manager' || (row !== null && row.owner_id === context.user.id),
});
```

### Tenants

A token created with `--tenant <id>` is bound to a tenant. Use `context.tenant` in `scope` and `creating`, and
return the record's tenant from `tenant` so that the change feed never sends a tenant the changes of another:

```js
defineResource({
  table: 'customers',
  fields: [/* ... */],
  scope: (query, context) => {
    query.where('customers.team_id', context.tenant);
  },
  tenant: (row) => row.team_id,
  creating: ({ row, context }) => {
    row.team_id = context.tenant; // what the server owns is never taken from the client
  },
});
```

### Validation

Each field's own checks run first: its kind, limits, options, `.required()`, `.unique()`, `.check()` and, for a
relation, a related record the token can see. Rules about several fields, or that need the token's context or the
record being changed (`null` for a creation), go in the resource's `validate`, which runs once every field is
valid. Return messages by field name (`_` for the whole record):

```js
defineResource({
  table: 'invoices',
  fields: [/* ... */],
  validate: async ({ values, row, context, db }) => {
    const issued = values.issued_on ?? row?.issued_on;
    if (values.due_on && values.due_on < issued) {
      return { due_on: ['The due date cannot be before the issue date.'] };
    }
  },
});
```

Tarandaly shows the messages next to the fields. Write them in your users' language with the `messages` option
(`{attribute}`, `{max}`, `{min}` and `{scale}` are filled in):

```js
createDataApi({ knex, resources, messages: { required: 'حقل {attribute} مطلوب.' } });
```

### Hooks

`creating`, `updating` and `deleting` run inside the write's transaction, before the record is saved or deleted.
Use the `trx` they receive for every query. Change `row` to set what the server owns; throw a `ProblemError` to
refuse with a message people understand:

```js
defineResource({
  table: 'invoices',
  fields: [/* ... */],
  creating: async ({ row, trx }) => {
    const { last } = await trx('invoices').max({ last: 'id' }).first();
    row.number = `INV-${String(Number(last ?? 0) + 1).padStart(5, '0')}`; // PostgreSQL gives text
  },
  updating: ({ row, before }) => {
    if (row.status === 'paid' && before.status !== 'paid') {
      row.paid_at = new Date();
    }
  },
});
```

`context.db` is the running transaction while a write runs (and your Knex instance otherwise): use it in
`authorize` when it needs the database. On SQLite, Knex has a single connection, so a query outside the running
transaction would wait for it.

## The change feed

Tarandaly keeps a copy of each table and follows `GET /v1/changes` to stay up to date. The package records a change
for every write it makes, once its transaction commits.

Changes your own code makes are not seen automatically (Knex has no model events). Record them, with the
transaction when there is one, so that a rolled-back change is never announced:

```js
await knex.transaction(async (trx) => {
  await trx('customers').where('id', id).update({ status: 'active' });
  await api.recordChange('customers', id, 'upsert', { trx });
});
await api.recordChange('customers', id, 'delete');
```

Give `tenant` (or the `row`) when the table is split by tenant. Old changes and idempotency answers are removed
while the API serves requests (`autoPrune`, every six hours) or with `npx tarandaly-data-api prune` from a
scheduled job. A client whose position is older than `changes.retentionDays` must download the tables again
(`410`).

The feed never skips a change that commits late: it holds back positions past a gap younger than
`changes.gapSeconds` (5 seconds by default). Keep the clocks of your servers in sync. In your own tests, set
`changes: { gapSeconds: 0 }` so that the feed serves changes at once.

## Options

| Option | Default | Meaning |
|---|---|---|
| `knex`, `resources` | required | Your Knex instance and the published resources. |
| `name` | `Node.js` | The name Tarandaly shows for the server. |
| `prefix` | `/tarandaly` | Where `nodeHandler()` and `fetch()` answer (Express and Fastify use their mount path). |
| `requireHttps` | `true` | Plain HTTP is refused except from the computer itself to `localhost`. |
| `trustProxy` | `false` | Proxies whose `X-Forwarded-*` headers count, for `nodeHandler()` and `fetch()`: `true`, a list of addresses, or a function. Express and Fastify use their own `trust proxy` settings. |
| `rateLimit` | `{ perMinute: 120, unauthenticatedPerMinute: 30 }` | Requests per minute per token and per address; `store` shares counts between processes; `false` turns limits off. |
| `pagination` | `{ default: 100, max: 500 }` | Page sizes. |
| `batch` | `{ maxOperations: 100 }` | `false` turns `/v1/batch` off. |
| `maxRequestBytes` | 1 MiB | Largest request body. |
| `requireIfMatch` | `false` | Updates and deletions must send the version they change. |
| `changes` | `{ retentionDays: 30, maxLimit: 1000, gapSeconds: 5 }` | The change feed. |
| `idempotency` | `{ ttlHours: 24 }` | How long creation answers are kept for their idempotency key. |
| `autoPrune` | `true` | Remove old changes and answers while serving. |
| `tables` | `tarandaly_tokens`, `tarandaly_changes`, `tarandaly_idempotency_keys` | Other names for the package's tables. |
| `messages` | English | Validation messages. |
| `resolveUser` | none | The user a token acts as. |
| `onError` | `console.error` | Receives unexpected errors (answered as `500 server_error`). |

## Command line

`npx tarandaly-data-api <command>` loads `tarandaly.config.js` (or `.mjs`, `.ts`, `.mts`, or `--config <file>`),
which exports your API. In a TypeScript project without a build step, run your own script with `runCli(api)` through
your usual runner (`tsx`, or Node.js type stripping).

| Command | Does |
|---|---|
| `migrate` | Creates the package's tables. |
| `resource <db-table> [--table <name>]` | Prints a resource drafted from a database table (secret-looking columns are left out). |
| `token <name> [--abilities <list>] [--tenant <id>] [--user <id>] [--days <n>]` | Creates a token, shown once. |
| `tokens [--all]` | Lists tokens. |
| `revoke <id>` | Revokes a token at once. |
| `prune` | Removes old changes and expired idempotency answers. |
| `check` | Shows the published tables and fields. |

## Security

* Tokens carry about 285 bits of randomness, start with `tdk_` (so secret scanners recognize them) and are stored
  as SHA-256 hashes. Revoke a token as soon as a device is lost.
* HTTPS is required except on the computer itself. Behind a proxy or a load balancer that ends TLS, trust it
  (`trustProxy`, or your framework's setting) so that requests count as secure.
* Filters and sorting work only on declared fields, and every value reaches the database as a bound value.
* Errors are RFC 9457 problems without stack traces or SQL; unexpected errors go to `onError`.
* Answers carry `Cache-Control: no-store`. CORS is not enabled: tokens are for devices, not browsers.
* Rate limits are counted in memory by default. With several processes or servers, give a shared `rateLimit.store`.

Report vulnerabilities as described in [SECURITY.md](SECURITY.md).

## Testing

```bash
npm test            # Vitest on SQLite in memory
npm run typecheck   # TypeScript
npm run lint        # Biome
```

The same tests run on PostgreSQL, MySQL, MariaDB and SQL Server in CI. To run them on your own server, set
`DB_CLIENT` (`pg`, `mysql2` or `mssql`), `DB_HOST`, `DB_PORT`, `DB_USER`, `DB_PASSWORD` and `DB_DATABASE`.

## Versioning

The package follows [Semantic Versioning](https://semver.org). Its major version follows the protocol's major
version. Changes are listed in [CHANGELOG.md](CHANGELOG.md).

## License

Apache License 2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
