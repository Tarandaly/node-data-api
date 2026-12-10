import type { Knex } from 'knex';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DataApi } from '../src/index.js';
import { call, setup } from './support.js';

let knex: Knex;
let api: DataApi;
let token: string;

beforeAll(async () => {
  ({ knex, api, token } = await setup());
});

afterAll(async () => {
  await knex.destroy();
});

describe('transport and authentication', () => {
  it('refuses requests without a valid token', async () => {
    const answer = await call(api, 'GET', '/v1');
    expect(answer.status).toBe(401);
    expect(answer.headers['WWW-Authenticate']).toBe('Bearer realm="tarandaly", error="invalid_token"');
    expect(answer.headers['Content-Type']).toBe('application/problem+json');
    expect(answer.json).toMatchObject({
      type: 'https://github.com/Tarandaly/data-api-spec/blob/main/problems.md#unauthenticated',
      status: 401,
      code: 'unauthenticated',
    });

    expect((await call(api, 'GET', '/v1', { token: 'tdk_unknown' })).status).toBe(401);
  });

  it('refuses revoked and expired tokens', async () => {
    const revoked = await api.tokens.create('Old laptop', ['*']);
    await api.tokens.revoke(revoked.token.id);
    expect((await call(api, 'GET', '/v1', { token: revoked.plain })).status).toBe(401);

    const expired = await api.tokens.create('Trial', ['*'], { expiresAt: new Date(Date.now() - 1000) });
    expect((await call(api, 'GET', '/v1', { token: expired.plain })).status).toBe(401);
  });

  it('requires HTTPS except from loopback to a loopback name', async () => {
    const remote = await call(api, 'GET', '/v1', { token, ip: '203.0.113.9', host: 'shop.example.com' });
    expect(remote.status).toBe(403);
    expect(remote.json.code).toBe('https_required');

    // A loopback address asking for a public name is not local.
    const spoofed = await call(api, 'GET', '/v1', { token, ip: '127.0.0.1', host: 'shop.example.com' });
    expect(spoofed.status).toBe(403);

    expect((await call(api, 'GET', '/v1', { token, ip: '::1', host: '[::1]:3000' })).status).toBe(200);
    expect((await call(api, 'GET', '/v1', { token, ip: '::ffff:127.0.0.1', host: 'app.localhost' })).status).toBe(200);
    const secure = await call(api, 'GET', '/v1', { token, ip: '203.0.113.9', host: 'shop.example.com', secure: true });
    expect(secure.status).toBe(200);
  });

  it('answers 404 and 405 as problems', async () => {
    expect((await call(api, 'GET', '/v2', { token })).json.code).toBe('not_found');
    expect((await call(api, 'GET', '/v1/tables/nothing/records', { token })).status).toBe(404);
    const wrong = await call(api, 'PUT', '/v1/tables/customers/records/1', { token, body: { data: {} } });
    expect(wrong.status).toBe(405);
    expect(wrong.headers.Allow).toBe('GET, PATCH, DELETE, HEAD');
  });

  it('sets the headers of every answer', async () => {
    const answer = await call(api, 'GET', '/v1', { token });
    expect(answer.headers['Cache-Control']).toBe('no-store, private');
    expect(answer.headers['X-Content-Type-Options']).toBe('nosniff');
    expect(answer.headers.Vary).toBe('Authorization, Accept-Encoding');
  });

  it('compresses large answers when the client accepts gzip', async () => {
    const answer = await call(api, 'GET', '/v1/schema', { token, headers: { 'accept-encoding': 'br, gzip;q=0.8' } });
    expect(answer.headers['Content-Encoding']).toBe('gzip');
    expect(answer.json.tables).toHaveLength(4);
    const refused = await call(api, 'GET', '/v1/schema', { token, headers: { 'accept-encoding': 'gzip;q=0' } });
    expect(refused.headers['Content-Encoding']).toBeUndefined();
  });

  it('limits the rate of requests per token', async () => {
    const limited = await setup({ rateLimit: { perMinute: 2, unauthenticatedPerMinute: 1 } });
    try {
      const first = await call(limited.api, 'GET', '/v1', { token: limited.token });
      expect(first.headers['X-RateLimit-Limit']).toBe('2');
      expect(first.headers['X-RateLimit-Remaining']).toBe('1');
      await call(limited.api, 'GET', '/v1', { token: limited.token });
      const third = await call(limited.api, 'GET', '/v1', { token: limited.token });
      expect(third.status).toBe(429);
      expect(third.json.code).toBe('rate_limited');
      expect(Number(third.headers['Retry-After'])).toBeGreaterThan(0);

      expect((await call(limited.api, 'GET', '/v1')).status).toBe(401);
      expect((await call(limited.api, 'GET', '/v1')).status).toBe(429);
    } finally {
      await limited.knex.destroy();
    }
  });
});

describe('discovery', () => {
  it('describes the server, the token and the capabilities', async () => {
    const answer = await call(api, 'GET', '/v1', { token });
    expect(answer.status).toBe(200);
    expect(answer.json).toMatchObject({
      protocol: 'tarandaly-data-api',
      version: '1.0',
      server: { name: 'Test shop', software: '@tarandaly/data-api' },
      token: { name: 'Test computer', abilities: ['*'], expires_at: null },
      capabilities: {
        records: {
          max_limit: 500,
          default_limit: 100,
          search: true,
          count: true,
          idempotency: true,
          if_match_required: false,
        },
        batch: { max_operations: 100, atomic: true },
        changes: { max_limit: 1000, retention_days: 30, not_modified: true },
        schema: { not_modified: true },
      },
      limits: { max_request_bytes: 1048576, rate_limit: null },
    });
    expect((answer.json.server as { time: string }).time).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
  });
});

describe('schema', () => {
  it('lists the readable tables with their fields and abilities', async () => {
    const answer = await call(api, 'GET', '/v1/schema', { token });
    expect(answer.status).toBe(200);
    const tables = answer.json.tables as Record<string, unknown>[];
    expect(tables.map((table) => table.name)).toEqual(['countries', 'customers', 'products', 'invoices']);
    expect(tables[0]).toMatchObject({
      name: 'countries',
      label: 'Countries',
      key: { name: 'id', type: 'integer' },
      title: 'name',
      search: true,
      abilities: { read: true, create: false, update: false, delete: false },
    });
    const customerFields = tables[1]?.fields as Record<string, unknown>[];
    expect(customerFields.find((field) => field.name === 'status')).toEqual({
      name: 'status',
      label: 'Status',
      kind: 'select',
      required: true,
      nullable: false,
      read_only: false,
      default: 'active',
      options: [
        { value: 'active', label: 'Active', color: 'green' },
        { value: 'blocked', label: 'Blocked', color: 'red' },
      ],
      sortable: true,
      searchable: false,
      filterable: ['eq', 'neq', 'in', 'not_in', 'empty', 'not_empty'],
    });
    expect(customerFields.find((field) => field.name === 'country_id')).toMatchObject({
      label: 'Country',
      kind: 'relation',
      relation: { table: 'countries', type: 'belongs_to' },
    });
    expect(customerFields.find((field) => field.name === 'notes')).toMatchObject({ format: 'plain', max_length: 5000 });
    expect(customerFields.find((field) => field.name === 'created_at')).toMatchObject({
      read_only: true,
      role: 'created_at',
    });
    expect(tables[2]).toMatchObject({ key: { name: 'id', type: 'uuid' } });
  });

  it('answers 304 when the schema did not change', async () => {
    const first = await call(api, 'GET', '/v1/schema', { token });
    const etag = first.headers.ETag as string;
    expect(etag).toMatch(/^"[0-9a-f]{20}"$/);
    expect(etag).toBe(`"${first.json.version}"`);
    const again = await call(api, 'GET', '/v1/schema', { token, headers: { 'if-none-match': etag } });
    expect(again.status).toBe(304);
    expect(again.json).toEqual({});
  });

  it('shows only what the token may read and do', async () => {
    const limited = await api.tokens.create('Reports', ['customers:read', 'invoices:read', 'invoices:write']);
    const answer = await call(api, 'GET', '/v1/schema', { token: limited.plain });
    const tables = answer.json.tables as Record<string, unknown>[];
    expect(tables.map((table) => table.name)).toEqual(['customers', 'invoices']);
    expect(tables[1]?.abilities).toEqual({ read: true, create: true, update: true, delete: false });

    // A relation to a table the token cannot read shows the key only, read-only.
    const country = (tables[0]!.fields as Record<string, unknown>[]).find((field) => field.name === 'country_id');
    expect(country).toMatchObject({ kind: 'integer', read_only: true });
    expect(country?.relation).toBeUndefined();

    expect((await call(api, 'GET', '/v1/tables/products/records', { token: limited.plain })).status).toBe(404);
    const create = await call(api, 'POST', '/v1/tables/customers/records', {
      token: limited.plain,
      body: { data: { name: 'Nope' } },
    });
    expect(create.status).toBe(403);
    expect(create.json.code).toBe('forbidden');
  });
});
