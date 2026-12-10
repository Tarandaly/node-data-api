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

const batch = (body: unknown) => call(api, 'POST', '/v1/batch', { token, body });
const count = async (table: string) => Number((await knex(table).count({ n: '*' }).first())?.n);

describe('batch', () => {
  it('runs operations in order, atomically', async () => {
    const answer = await batch({
      atomic: true,
      operations: [
        { op: 'create', table: 'customers', ref: 'c1', idempotency_key: 'batch-c1', data: { name: 'Nour' } },
        { op: 'create', table: 'invoices', ref: 'i1', data: { customer_id: 1, issued_on: '2026-12-01', total: 5 } },
        { op: 'update', table: 'customers', ref: 'u1', id: 1, data: { status: 'blocked' } },
      ],
    });
    expect(answer.status).toBe(200);
    expect(answer.json.committed).toBe(true);
    const results = answer.json.results as Record<string, unknown>[];
    expect(results.map((result) => [result.ref, result.status])).toEqual([
      ['c1', 201],
      ['i1', 201],
      ['u1', 200],
    ]);
    expect(results[1]?.data).toMatchObject({ number: 'INV-00001', customer_id: 1 });
    const changes = await call(api, 'GET', '/v1/changes?since=0', { token });
    expect((changes.json.changes as { table: string }[]).map((change) => change.table)).toEqual([
      'invoices',
      'customers',
    ]);
  });

  it('undoes every operation when one fails', async () => {
    const answer = await batch({
      atomic: true,
      operations: [
        { op: 'create', table: 'customers', ref: 'a', data: { name: 'Kept?' } },
        { op: 'create', table: 'customers', ref: 'b', data: { email: 'bad' } },
        { op: 'delete', table: 'customers', ref: 'c', id: 1 },
      ],
    });
    expect(answer.json.committed).toBe(false);
    const results = answer.json.results as Record<string, unknown>[];
    expect(results.map((result) => result.status)).toEqual([424, 422, 424]);
    expect(results[0]?.problem).toMatchObject({
      code: 'failed_dependency',
      detail: 'Not applied because operation 2 failed.',
    });
    expect(results[1]?.problem).toMatchObject({ code: 'validation_failed' });
    expect(await count('customers')).toBe(0);
    expect(await count(api.settings.tables.changes)).toBe(0);
  });

  it('runs operations one by one when not atomic', async () => {
    const answer = await batch({
      operations: [
        { op: 'create', table: 'customers', data: { name: 'One' } },
        { op: 'update', table: 'customers', id: 99, data: { name: 'Missing' } },
        { op: 'create', table: 'customers', data: [] },
        { op: 'create', table: 'customers', data: ['by position'] },
      ],
    });
    expect(answer.json.committed).toBe(true);
    expect((answer.json.results as { status: number }[]).map((result) => result.status)).toEqual([201, 404, 422, 422]);
    expect(await count('customers')).toBe(1);
  });

  it('replays creations sent again with their idempotency keys', async () => {
    const body = {
      atomic: true,
      operations: [{ op: 'create', table: 'customers', idempotency_key: 'k-1', data: { name: 'Once' } }],
    };
    await batch(body);
    const again = await batch(body);
    expect((again.json.results as { status: number }[])[0]?.status).toBe(201);
    expect(await count('customers')).toBe(1);
  });

  it('checks versions of updates and deletions', async () => {
    await batch({ operations: [{ op: 'create', table: 'customers', data: { name: 'Versioned' } }] });
    const answer = await batch({
      operations: [{ op: 'delete', table: 'customers', id: 1, version: 'old-version' }],
    });
    const result = (answer.json.results as Record<string, unknown>[])[0];
    expect(result?.status).toBe(412);
    expect(result?.problem).toMatchObject({ code: 'version_mismatch', current: { id: 1, name: 'Versioned' } });
  });

  it('refuses invalid batches as a whole', async () => {
    expect((await batch({ operations: [] })).json.code).toBe('invalid_request');
    expect((await batch({ atomic: 'yes', operations: [{}] })).json.code).toBe('invalid_request');
    const unknown = await batch({ operations: [{ op: 'upsert', table: 'customers' }] });
    expect(unknown.json.detail).toBe('Operation 1: op must be create, update or delete.');
    const tooMany = await batch({
      operations: Array.from({ length: 101 }, () => ({ op: 'delete', table: 'customers', id: 1 })),
    });
    expect(tooMany.status).toBe(413);
  });

  it('can be turned off', async () => {
    const off = await setup({ batch: false });
    try {
      const discovery = await call(off.api, 'GET', '/v1', { token: off.token });
      expect((discovery.json.capabilities as { batch: unknown }).batch).toBeNull();
      const answer = await call(off.api, 'POST', '/v1/batch', { token: off.token, body: { operations: [] } });
      expect(answer.status).toBe(404);
    } finally {
      await off.knex.destroy();
    }
  });
});
