import type { Knex } from 'knex';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { DataApi } from '../src/index.js';
import { call, freshDatabase, setup } from './support.js';

let knex: Knex;
let api: DataApi;
let token: string;

beforeAll(async () => {
  ({ knex, api, token } = await setup());
});

beforeEach(async () => {
  await freshDatabase(knex, api);
  token = (await api.tokens.create('Test computer', ['*'])).plain;
});

afterAll(async () => {
  await knex.destroy();
});

const create = (table: string, data: Record<string, unknown>, headers: Record<string, string> = {}) =>
  call(api, 'POST', `/v1/tables/${table}/records`, { token, body: { data }, headers });

async function seedCustomers(): Promise<void> {
  const people = [
    { name: 'Amira Hassan', email: 'amira@example.com', status: 'active', tags: ['vip'], birthday: '1990-04-12' },
    { name: 'Omar Farouk', email: 'omar@example.com', status: 'blocked', tags: ['wholesale'], birthday: '1985-11-02' },
    { name: 'Salma Adel', email: null, status: 'active', tags: [], birthday: null },
    { name: 'Youssef 50%_off', email: 'youssef@example.com', status: 'active', tags: ['vip', 'wholesale'] },
  ];
  for (const person of people) {
    expect((await create('customers', { ...person, country_id: 1 })).status).toBe(201);
  }
}

describe('list', () => {
  it('pages through a table by key', async () => {
    await seedCustomers();
    const first = await call(api, 'GET', '/v1/tables/customers/records?limit=3', { token });
    expect(first.status).toBe(200);
    expect((first.json.data as unknown[]).length).toBe(3);
    expect(first.json.has_more).toBe(true);
    const cursor = first.json.next_cursor as string;
    const second = await call(api, 'GET', `/v1/tables/customers/records?limit=3&cursor=${cursor}`, { token });
    expect((second.json.data as { name: string }[]).map((row) => row.name)).toEqual(['Youssef 50%_off']);
    expect(second.json).toMatchObject({ next_cursor: null, has_more: false });
  });

  it('sends records with their key, version and published fields', async () => {
    await seedCustomers();
    const answer = await call(api, 'GET', '/v1/tables/customers/records?limit=1', { token });
    const record = (answer.json.data as Record<string, unknown>[])[0];
    expect(record).toMatchObject({
      id: 1,
      name: 'Amira Hassan',
      email: 'amira@example.com',
      status: 'active',
      tags: ['vip'],
      balance: '0.00',
      birthday: '1990-04-12',
      notes: null,
      country_id: 1,
      vip: false,
      opens_at: null,
    });
    expect(record?._version).toMatch(/^[0-9a-f]{20}$/);
    expect(record?.created_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    expect(record).not.toHaveProperty('team');
  });

  it('sorts with a cursor tied to the query', async () => {
    await seedCustomers();
    const first = await call(api, 'GET', '/v1/tables/customers/records?sort=-name&limit=2', { token });
    expect((first.json.data as { name: string }[]).map((row) => row.name)).toEqual(['Youssef 50%_off', 'Salma Adel']);
    const cursor = first.json.next_cursor as string;
    const second = await call(api, 'GET', `/v1/tables/customers/records?sort=-name&limit=2&cursor=${cursor}`, {
      token,
    });
    expect((second.json.data as { name: string }[]).map((row) => row.name)).toEqual(['Omar Farouk', 'Amira Hassan']);

    const other = await call(api, 'GET', `/v1/tables/customers/records?sort=name&limit=2&cursor=${cursor}`, { token });
    expect(other.status).toBe(400);
    expect(other.json.code).toBe('invalid_cursor');
  });

  it('refuses sorts and filters on fields that do not allow them', async () => {
    const sort = await call(api, 'GET', '/v1/tables/customers/records?sort=notes', { token });
    expect(sort.json.code).toBe('invalid_sort');
    const filter = await call(api, 'GET', '/v1/tables/customers/records?filter[notes][eq]=x', { token });
    expect(filter.json.code).toBe('invalid_filter');
    const operator = await call(api, 'GET', '/v1/tables/customers/records?filter[status][contains]=a', { token });
    expect(operator.json.code).toBe('invalid_filter');
    const value = await call(api, 'GET', '/v1/tables/customers/records?filter[birthday][eq]=yesterday', { token });
    expect(value.json.code).toBe('invalid_filter');
    expect((await call(api, 'GET', '/v1/tables/customers/records?cursor=abc', { token })).json.code).toBe(
      'invalid_cursor',
    );
  });

  it('filters with every kind of operator', async () => {
    await seedCustomers();
    const names = async (query: string) => {
      const answer = await call(api, 'GET', `/v1/tables/customers/records?${query}`, { token });
      expect(answer.status, JSON.stringify(answer.json)).toBe(200);
      return (answer.json.data as { name: string }[]).map((row) => row.name);
    };
    expect(await names('filter[status]=blocked')).toEqual(['Omar Farouk']);
    expect(await names('filter[status][neq]=blocked')).toEqual(['Amira Hassan', 'Salma Adel', 'Youssef 50%_off']);
    expect(await names('filter[name][contains]=SALMA')).toEqual(['Salma Adel']);
    expect(await names('filter[name][starts_with]=om')).toEqual(['Omar Farouk']);
    expect(await names('filter[name][ends_with]=adel')).toEqual(['Salma Adel']);
    // Wildcards are searched literally.
    expect(await names('filter[name][contains]=50%25_')).toEqual(['Youssef 50%_off']);
    expect(await names('filter[name][contains]=%25')).toEqual(['Youssef 50%_off']);
    expect(await names('filter[email][empty]=1')).toEqual(['Salma Adel']);
    expect(await names('filter[email][not_empty]=1')).toHaveLength(3);
    expect(await names('filter[tags][contains]=wholesale')).toEqual(['Omar Farouk', 'Youssef 50%_off']);
    expect(await names('filter[tags][empty]=1')).toEqual(['Salma Adel']);
    expect(await names('filter[birthday][eq]=1990-04-12')).toEqual(['Amira Hassan']);
    expect(await names('filter[birthday][between]=1980-01-01,1989-12-31')).toEqual(['Omar Farouk']);
    expect(await names('filter[birthday][gt]=1985-11-02')).toEqual(['Amira Hassan']);
    expect(await names('filter[birthday][lte]=1985-11-02')).toEqual(['Omar Farouk']);
    expect(await names('filter[status][in]=blocked,active&filter[name][contains]=a')).toHaveLength(3);
    expect(await names('filter[vip]=false')).toHaveLength(4);
    expect(await names('filter[country_id][in]=2')).toEqual([]);
    expect(await names('filter[created_at][gte]=2000-01-01T00:00:00Z')).toHaveLength(4);
  });

  it('searches the searchable fields, counts and picks fields', async () => {
    await seedCustomers();
    const answer = await call(api, 'GET', '/v1/tables/customers/records?search=EXAMPLE.com&count=true&fields=name', {
      token,
    });
    expect(answer.json.total).toBe(3);
    expect(Object.keys((answer.json.data as object[])[0] as object).sort()).toEqual(['_version', 'id', 'name']);
    const keys = await call(api, 'GET', '/v1/tables/customers/records?fields=', { token });
    expect(Object.keys((keys.json.data as object[])[0] as object).sort()).toEqual(['_version', 'id']);
    const unknown = await call(api, 'GET', '/v1/tables/customers/records?fields=secret', { token });
    expect(unknown.status).toBe(400);
  });

  it('caps the page size', async () => {
    const answer = await call(api, 'GET', '/v1/tables/countries/records?limit=100000', { token });
    expect(answer.status).toBe(200);
    expect((await call(api, 'GET', '/v1/tables/countries/records?limit=0', { token })).status).toBe(400);
  });
});

describe('read', () => {
  it('reads one record with its ETag', async () => {
    await seedCustomers();
    const answer = await call(api, 'GET', '/v1/tables/customers/records/2', { token });
    expect(answer.status).toBe(200);
    const record = answer.json.data as Record<string, unknown>;
    expect(record.name).toBe('Omar Farouk');
    expect(answer.headers.ETag).toBe(`"${record._version}"`);
  });

  it('answers 404 for missing records and keys of the wrong shape', async () => {
    expect((await call(api, 'GET', '/v1/tables/customers/records/999', { token })).status).toBe(404);
    expect((await call(api, 'GET', '/v1/tables/customers/records/abc', { token })).status).toBe(404);
    expect((await call(api, 'GET', '/v1/tables/products/records/not-a-uuid', { token })).status).toBe(404);
  });
});

describe('create', () => {
  it('creates a record, filling what the server owns', async () => {
    const answer = await create('customers', { name: 'Nour', email: 'nour@example.com', tags: ['vip'] });
    expect(answer.status).toBe(201);
    const record = answer.json.data as Record<string, unknown>;
    expect(record).toMatchObject({ id: 1, name: 'Nour', status: 'active', vip: false, balance: '0.00' });
    expect(answer.headers.Location).toBe('http://localhost:3000/tarandaly/v1/tables/customers/records/1');
    expect(answer.headers.ETag).toBe(`"${record._version}"`);
    expect(record.created_at).not.toBeNull();
  });

  it('creates records with UUID keys and runs the creating hook', async () => {
    const product = await create('products', {
      sku: 'TEA-01',
      name: 'Green tea',
      price: '12.5',
      attributes: { origin: 'China', organic: true },
    });
    expect(product.status).toBe(201);
    expect((product.json.data as { id: string }).id).toMatch(/^[0-9a-f-]{36}$/i);
    expect(product.json.data).toMatchObject({
      price: '12.50',
      active: true,
      attributes: { origin: 'China', organic: true },
    });

    await create('customers', { name: 'Nour' });
    const invoice = await create('invoices', { customer_id: 1, issued_on: '2026-12-01', total: 100 });
    expect(invoice.status).toBe(201);
    expect(invoice.json.data).toMatchObject({ number: 'INV-00001', status: 'draft', total: '100.00', paid_at: null });
  });

  it('accepts only published, writable fields', async () => {
    const answer = await create('customers', { name: 'X', team: 'b', balance: 5, id: 7, _version: 'x' });
    expect(answer.status).toBe(422);
    expect(answer.json.code).toBe('validation_failed');
    expect(answer.json.errors).toEqual({
      team: ['This field does not exist.'],
      balance: ['This field is read-only.'],
      id: ['This value is set by the server.'],
      _version: ['This value is set by the server.'],
    });
  });

  it('validates every value for its kind and limits', async () => {
    const answer = await create('customers', {
      email: 'not-an-email',
      status: 'gone',
      tags: ['vip', 'nope'],
      birthday: '2026-02-30',
      notes: 'x'.repeat(5001),
      country_id: 99,
      vip: 'yes',
      opens_at: '25:00',
    });
    expect(answer.status).toBe(422);
    expect(answer.json.errors).toEqual({
      name: ['The name field is required.'],
      email: ['The e-mail field must be a valid email address.'],
      status: ['The selected status is invalid.'],
      tags: ['The selected tags is invalid.'],
      birthday: ['The birthday field must be a date such as 2026-12-31.'],
      notes: ['The notes field must not be longer than 5000 characters.'],
      country_id: ['The selected country does not exist.'],
      vip: ['The vip field must be true or false.'],
      opens_at: ['The opens at field must be a time such as 09:30.'],
    });
    expect(answer.json.detail).toBe('The name field is required.');

    const product = await create('products', { sku: 'A', name: 'B', price: '1.234', color: 'red', website: 'ftp://x' });
    expect(product.json.errors).toEqual({
      price: ['The price field must have at most 2 decimal places.'],
      color: ['The color field must be a color such as #1e90ff.'],
      website: ['The website field must be a valid http or https address.'],
    });
    expect((await create('products', { sku: 'A', name: 'B', price: -1 })).json.errors).toEqual({
      price: ['The price field must be at least 0.'],
    });
  });

  it('refuses duplicates of unique fields and runs the rules of the resource', async () => {
    await create('customers', { name: 'Nour', email: 'nour@example.com' });
    const duplicate = await create('customers', { name: 'Nour 2', email: 'nour@example.com' });
    expect(duplicate.json.errors).toEqual({ email: ['The e-mail has already been taken.'] });

    const invoice = await create('invoices', {
      customer_id: 1,
      issued_on: '2026-12-10',
      due_on: '2026-12-01',
      total: 1,
    });
    expect(invoice.json.errors).toEqual({ due_on: ['The due date cannot be before the issue date.'] });
  });

  it('uses messages given in the options', async () => {
    const translated = await setup({ messages: { required: 'حقل {attribute} مطلوب.' } });
    try {
      const answer = await call(translated.api, 'POST', '/v1/tables/customers/records', {
        token: translated.token,
        body: { data: {} },
      });
      expect(answer.json.errors).toEqual({ name: ['حقل name مطلوب.'] });
    } finally {
      await translated.knex.destroy();
    }
  });

  it('refuses bodies that are not JSON objects', async () => {
    const text = await call(api, 'POST', '/v1/tables/customers/records', {
      token,
      body: 'name=x',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
    });
    expect(text.json.code).toBe('invalid_request');
    const list = await call(api, 'POST', '/v1/tables/customers/records', { token, body: [1, 2] });
    expect(list.json.code).toBe('invalid_request');
    const noData = await call(api, 'POST', '/v1/tables/customers/records', { token, body: { name: 'x' } });
    expect(noData.json.detail).toBe('Put the values in a "data" object.');
  });

  it('answers a repeated creation with the same Idempotency-Key once', async () => {
    const headers = { 'idempotency-key': 'offline-create-1' };
    const first = await create('customers', { name: 'Once' }, headers);
    expect(first.status).toBe(201);
    const again = await create('customers', { name: 'Once' }, headers);
    expect(again.status).toBe(201);
    expect(again.headers['Idempotent-Replayed']).toBe('true');
    expect(again.json.data).toEqual(first.json.data);
    expect(again.headers.Location).toBe(first.headers.Location);
    expect(Number((await knex('customers').count({ n: '*' }).first())?.n)).toBe(1);

    const reused = await create('customers', { name: 'Other' }, headers);
    expect(reused.status).toBe(422);
    expect(reused.json.code).toBe('idempotency_key_reused');

    const invalid = await create('customers', { name: 'Bad key' }, { 'idempotency-key': 'spaces are not allowed' });
    expect(invalid.status).toBe(400);
  });

  it('does not keep the answer of a refused creation', async () => {
    const headers = { 'idempotency-key': 'refused-1' };
    expect((await create('customers', {}, headers)).status).toBe(422);
    // The client fixes the values and sends them again with the same key.
    expect((await create('customers', { name: 'Fixed' }, headers)).status).toBe(201);
    const replayed = await create('customers', { name: 'Fixed' }, headers);
    expect(replayed.headers['Idempotent-Replayed']).toBe('true');
  });
});

describe('update and delete', () => {
  it('changes only the given fields and gives a new version', async () => {
    const created = (await create('customers', { name: 'Nour', email: 'nour@example.com' })).json.data as Record<
      string,
      unknown
    >;
    const answer = await call(api, 'PATCH', '/v1/tables/customers/records/1', {
      token,
      body: { data: { status: 'blocked', tags: ['vip'] } },
      headers: { 'if-match': `"${created._version}"` },
    });
    expect(answer.status).toBe(200);
    expect(answer.json.data).toMatchObject({
      name: 'Nour',
      email: 'nour@example.com',
      status: 'blocked',
      tags: ['vip'],
    });
    expect((answer.json.data as { _version: string })._version).not.toBe(created._version);
  });

  it('refuses a change made on an old version with the current record', async () => {
    await create('customers', { name: 'Nour' });
    await call(api, 'PATCH', '/v1/tables/customers/records/1', { token, body: { data: { name: 'Nour A.' } } });
    const stale = await call(api, 'PATCH', '/v1/tables/customers/records/1', {
      token,
      body: { data: { name: 'Nour B.' } },
      headers: { 'if-match': '"0123456789abcdef0123"' },
    });
    expect(stale.status).toBe(412);
    expect(stale.json.code).toBe('version_mismatch');
    expect(stale.json.current).toMatchObject({ id: 1, name: 'Nour A.' });
    expect(stale.headers.ETag).toBe(`"${(stale.json.current as { _version: string })._version}"`);
  });

  it('keeps the version when nothing changes', async () => {
    const created = (await create('customers', { name: 'Same' })).json.data as { _version: string };
    const answer = await call(api, 'PATCH', '/v1/tables/customers/records/1', {
      token,
      body: { data: { name: 'Same' } },
    });
    expect((answer.json.data as { _version: string })._version).toBe(created._version);
  });

  it('runs the updating hook and refuses emptying a required field', async () => {
    await create('customers', { name: 'Nour' });
    await create('invoices', { customer_id: 1, issued_on: '2026-12-01', total: 10 });
    const paid = await call(api, 'PATCH', '/v1/tables/invoices/records/1', {
      token,
      body: { data: { status: 'paid' } },
    });
    expect(paid.json.data).toMatchObject({ status: 'paid', paid_at: '2026-12-01T10:00:00Z' });
    if (knex.client.config.client === 'better-sqlite3') {
      // A Date set by a hook is stored as the API stores times, not as milliseconds.
      expect((await knex('invoices').where('id', 1).first()).paid_at).toBe('2026-12-01 10:00:00');
    }
    const emptied = await call(api, 'PATCH', '/v1/tables/invoices/records/1', {
      token,
      body: { data: { total: null } },
    });
    expect(emptied.json.errors).toEqual({ total: ['The total field is required.'] });
  });

  it('can require If-Match', async () => {
    const strict = await setup({ requireIfMatch: true });
    try {
      await call(strict.api, 'POST', '/v1/tables/customers/records', {
        token: strict.token,
        body: { data: { name: 'A' } },
      });
      const answer = await call(strict.api, 'DELETE', '/v1/tables/customers/records/1', { token: strict.token });
      expect(answer.status).toBe(428);
      expect(answer.json.code).toBe('precondition_required');
    } finally {
      await strict.knex.destroy();
    }
  });

  it('deletes records, unless the rules of the resource refuse it', async () => {
    await create('customers', { name: 'Nour' });
    await create('customers', { name: 'Kept' });
    await create('invoices', { customer_id: 2, issued_on: '2026-12-01', total: 10 });

    const deleted = await call(api, 'DELETE', '/v1/tables/customers/records/1', { token });
    expect(deleted.status).toBe(204);
    expect((await call(api, 'GET', '/v1/tables/customers/records/1', { token })).status).toBe(404);
    expect((await call(api, 'DELETE', '/v1/tables/customers/records/1', { token })).status).toBe(404);

    const refused = await call(api, 'DELETE', '/v1/tables/customers/records/2', { token });
    expect(refused.status).toBe(409);
    expect(refused.json).toMatchObject({ code: 'conflict', detail: 'A customer with invoices cannot be deleted.' });

    // The policy allows deleting draft invoices only.
    await call(api, 'PATCH', '/v1/tables/invoices/records/1', { token, body: { data: { status: 'sent' } } });
    expect((await call(api, 'DELETE', '/v1/tables/invoices/records/1', { token })).status).toBe(403);
  });

  it('refuses writes to tables that do not allow them', async () => {
    const answer = await call(api, 'POST', '/v1/tables/countries/records', { token, body: { data: { name: 'X' } } });
    expect(answer.status).toBe(403);
  });
});

describe('tenants', () => {
  it('limits a token bound to a tenant to its records', async () => {
    const teamA = (await api.tokens.create('Team A', ['*'], { tenant: 'a' })).plain;
    const teamB = (await api.tokens.create('Team B', ['*'], { tenant: 'b' })).plain;
    await call(api, 'POST', '/v1/tables/customers/records', { token: teamA, body: { data: { name: 'Of A' } } });
    await call(api, 'POST', '/v1/tables/customers/records', { token: teamB, body: { data: { name: 'Of B' } } });
    const seenByA = await call(api, 'GET', '/v1/tables/customers/records', { token: teamA });
    expect((seenByA.json.data as { name: string }[]).map((row) => row.name)).toEqual(['Of A']);
    expect((await call(api, 'GET', '/v1/tables/customers/records/2', { token: teamA })).status).toBe(404);
    expect((await knex('customers').where('id', 2).first())?.team).toBe('b');

    // A relation may only point to records the token can see.
    const invoice = await call(api, 'POST', '/v1/tables/invoices/records', {
      token: teamA,
      body: { data: { customer_id: 2, issued_on: '2026-12-01', total: 1 } },
    });
    expect(invoice.json.errors).toEqual({ customer_id: ['The selected customer does not exist.'] });
  });
});
