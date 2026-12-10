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

const feed = (query = '', as = token, headers: Record<string, string> = {}) =>
  call(api, 'GET', `/v1/changes${query}`, { token: as, headers });

const create = (table: string, data: Record<string, unknown>, as = token) =>
  call(api, 'POST', `/v1/tables/${table}/records`, { token: as, body: { data } });

describe('change feed', () => {
  it('starts at the current position without changes', async () => {
    await create('customers', { name: 'Before' });
    const start = await feed();
    expect(start.status).toBe(200);
    expect(start.json).toEqual({ changes: [], next_cursor: '1', has_more: false });
    expect(start.headers.ETag).toBe('"1"');
  });

  it('sends upserts with the current record and deletions as tombstones', async () => {
    const start = (await feed()).json.next_cursor as string;
    await create('customers', { name: 'Nour' });
    await create('customers', { name: 'Gone' });
    await call(api, 'PATCH', '/v1/tables/customers/records/1', { token, body: { data: { name: 'Nour A.' } } });
    await call(api, 'DELETE', '/v1/tables/customers/records/2', { token });

    const page = await feed(`?since=${start}`);
    expect(page.status).toBe(200);
    const changes = page.json.changes as Record<string, unknown>[];
    // Two changes of record 1 collapse into the latest.
    expect(changes.map((change) => [change.table, change.op, change.id])).toEqual([
      ['customers', 'upsert', 1],
      ['customers', 'delete', 2],
    ]);
    expect(changes[0]).toMatchObject({ data: { id: 1, name: 'Nour A.' } });
    expect(changes[0]?.version).toBe((changes[0]!.data as { _version: string })._version);
    expect(changes[0]?.at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(changes[1]).not.toHaveProperty('data');
    expect(page.json).toMatchObject({ next_cursor: '4', has_more: false });

    const none = await feed(`?since=${start}&include=none`);
    expect((none.json.changes as object[])[0]).not.toHaveProperty('data');
  });

  it('pages, filters tables and answers 304 when nothing changed', async () => {
    await create('customers', { name: 'A' });
    await create('customers', { name: 'B' });
    await create('products', { sku: 'P1', name: 'Tea', price: 1 });
    const first = await feed('?since=0&limit=2');
    expect(first.json).toMatchObject({ next_cursor: '2', has_more: true });
    const second = await feed('?since=2&limit=2');
    expect((second.json.changes as { table: string }[]).map((change) => change.table)).toEqual(['products']);

    const onlyProducts = await feed('?since=0&tables=products');
    expect((onlyProducts.json.changes as object[]).length).toBe(1);
    expect((await feed('?since=0&tables=secrets')).status).toBe(400);

    const end = await feed('?since=3');
    expect(end.json.changes).toEqual([]);
    const notModified = await feed('?since=3', token, { 'if-none-match': end.headers.ETag as string });
    expect(notModified.status).toBe(304);
  });

  it('refuses invalid and expired cursors', async () => {
    expect((await feed('?since=abc')).json.code).toBe('invalid_cursor');
    // A position past anything the feed had: the database was reset.
    expect((await feed('?since=50')).status).toBe(410);

    await create('customers', { name: 'Old' });
    await create('customers', { name: 'Older' });
    await create('customers', { name: 'Recent' });
    await knex(api.settings.tables.changes)
      .whereIn('id', [1, 2])
      .update({ created_at: Date.now() - 40 * 86_400_000 });
    expect((await api.prune()).changes).toBe(2);
    const expired = await feed('?since=0');
    expect(expired.status).toBe(410);
    expect(expired.json.code).toBe('cursor_expired');
    const kept = await feed('?since=2');
    expect((kept.json.changes as { id: number }[]).map((change) => change.id)).toEqual([3]);
  });

  it('shows each token only its tenant, and records that moved away as deletions', async () => {
    const teamA = (await api.tokens.create('Team A', ['*'], { tenant: 'a' })).plain;
    const teamB = (await api.tokens.create('Team B', ['*'], { tenant: 'b' })).plain;
    await create('customers', { name: 'Of A' }, teamA);
    await create('customers', { name: 'Of B' }, teamB);
    const seenByA = await feed('?since=0', teamA);
    expect((seenByA.json.changes as { id: number }[]).map((change) => change.id)).toEqual([1]);

    // The application moves the record to team B and records the change itself.
    await knex.transaction(async (trx) => {
      await trx('customers').where('id', 1).update({ team: 'b' });
      await api.recordChange('customers', 1, 'upsert', { trx, tenant: 'a' });
      await api.recordChange('customers', 1, 'upsert', { trx, tenant: 'b' });
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    const afterMove = await feed('?since=2', teamA);
    expect(afterMove.json.changes).toEqual([expect.objectContaining({ op: 'delete', id: 1 })]);
    const seenByB = await feed('?since=2', teamB);
    expect(seenByB.json.changes).toEqual([expect.objectContaining({ op: 'upsert', id: 1 })]);
  });

  it('records changes made by the application only when they commit', async () => {
    const start = (await feed()).json.next_cursor as string;
    await expect(
      knex.transaction(async (trx) => {
        await trx('countries').insert({ name: 'Rolled back', code: 'RB' });
        await api.recordChange('countries', 3, 'upsert', { trx });
        throw new Error('rollback');
      }),
    ).rejects.toThrow('rollback');
    await api.recordChange('countries', 1);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const page = await feed(`?since=${start}`);
    expect((page.json.changes as { id: number }[]).map((change) => change.id)).toEqual([1]);
    await expect(api.recordChange('nothing', 1)).rejects.toThrow('not published');
  });

  it('does not hand out a position past a young gap', async () => {
    const waiting = await setup({ changes: { gapSeconds: 5 } });
    try {
      const table = waiting.api.settings.tables.changes;
      const now = Date.now();
      const row = (key: string) => ({ table_name: 'countries', record_key: key, op: 'upsert', created_at: now });
      await waiting.knex(table).insert(row('1'));
      await waiting.knex(table).insert(row('2'));
      await waiting.knex(table).insert(row('3'));
      await waiting
        .knex(table)
        .where('id', 1)
        .update({ created_at: now - 60_000 });
      // Id 2 is still being written by another request (it is not visible yet); id 3 committed first.
      await waiting.knex(table).where('id', 2).delete();
      const start = await call(waiting.api, 'GET', '/v1/changes', { token: waiting.token });
      expect(start.json.next_cursor).toBe('1');
      await waiting
        .knex(table)
        .where('id', 3)
        .update({ created_at: now - 60_000 });
      const later = await call(waiting.api, 'GET', '/v1/changes', { token: waiting.token });
      expect(later.json.next_cursor).toBe('3');
    } finally {
      await waiting.knex.destroy();
    }
  });
});
