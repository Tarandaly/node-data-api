import type { Knex } from 'knex';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Abilities, type DataApi, defineResource, draftResource, field, hashToken, runCli } from '../src/index.js';
import { keyFits } from '../src/records/keys.js';
import { parseInstant, toWire } from '../src/records/values.js';
import { setup } from './support.js';

let knex: Knex;
let api: DataApi;

beforeAll(async () => {
  ({ knex, api } = await setup());
});

afterAll(async () => {
  await knex?.destroy();
});

async function cli(...argv: string[]): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(api, argv, { log: (m) => out.push(m), error: (m) => err.push(m) });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

describe('tokens', () => {
  it('stores only a hash of each token', async () => {
    const { token, plain } = await api.tokens.create('Office PC', ['customers', 'invoices:write']);
    expect(plain).toMatch(/^tdk_[A-Za-z0-9]{48}$/);
    expect(token.abilities).toEqual(['customers:*', 'invoices:write']);
    const row = await knex(api.settings.tables.tokens).where('id', token.id).first();
    expect(row.token_hash).toBe(hashToken(plain));
    expect(JSON.stringify(row)).not.toContain(plain);
  });

  it('refuses invalid abilities and names', async () => {
    await expect(api.tokens.create('X', ['customers:drop'])).rejects.toThrow('Invalid ability');
    await expect(api.tokens.create('X', [])).rejects.toThrow('at least one ability');
    await expect(api.tokens.create('  ', ['*'])).rejects.toThrow('needs a name');
  });

  it('checks abilities', () => {
    const abilities = new Abilities(['customers:read', 'invoices:write', '*:delete']);
    expect(abilities.allows('customers', 'read')).toBe(true);
    expect(abilities.allows('customers', 'create')).toBe(false);
    expect(abilities.allows('invoices', 'update')).toBe(true);
    expect(abilities.allows('invoices', 'read')).toBe(false);
    expect(abilities.allows('products', 'delete')).toBe(true);
    expect(new Abilities(['*']).allows('anything', 'delete')).toBe(true);
  });
});

describe('command line', () => {
  it('creates, lists and revokes tokens', async () => {
    const created = await cli('token', 'Front', 'desk', '--abilities', 'customers:read', '--days', '30');
    expect(created.code).toBe(0);
    expect(created.out).toContain('"Front desk" (customers:read)');
    const plain = /\b(tdk_[A-Za-z0-9]{48})\b/.exec(created.out)?.[1];
    expect(plain).toBeDefined();
    const id = /#(\d+)/.exec(created.out)?.[1] as string;

    expect((await cli('tokens')).out).toContain('Front desk');
    expect((await cli('revoke', id)).code).toBe(0);
    expect((await cli('tokens')).out).not.toContain('Front desk');
    expect((await cli('tokens', '--all')).out).toMatch(/Front desk.*revoked/);
    expect((await cli('revoke', '9999')).code).toBe(1);
  });

  it('migrates, prunes, checks and explains itself', async () => {
    expect((await cli('migrate')).out).toBe('The tables already exist.');
    expect((await cli('prune')).out).toMatch(/^Removed \d+ changes and \d+ idempotency answers\.$/);
    expect((await cli('check')).out).toContain('country_id: relation  (-> countries)');
    expect((await cli('--help')).out).toContain('Usage: tarandaly-data-api');
    expect((await cli('nonsense')).code).toBe(1);
  });

  it('drafts a resource from a database table', async () => {
    const draft = await draftResource(knex, 'customers');
    expect(draft).toContain('export const customers = defineResource({');
    expect(draft).toContain("field.text('name').required().max(120)");
    expect(draft).toContain("field.belongsTo('country_id', 'countries'");
    expect(draft).toContain("field.dateTime('created_at').readOnly().role('created_at')");
    expect(draft).toContain('timestamps: true,');
    expect((await cli('resource', 'products', '--table', 'items')).out).toContain("dbTable: 'products'");
  });
});

describe('definitions', () => {
  it('refuses definitions that cannot work', () => {
    expect(() => field.text('bad name')).toThrow('Invalid field name');
    expect(() => defineResource({ table: 'Bad', fields: [] })).toThrow('table name');
    expect(() => defineResource({ table: 'a', fields: [field.select('s', [])] })).toThrow('needs options');
    expect(() => field.text('t').filterable(['between'])).toThrow('do not apply');
    expect(() => field.select('s', [{ value: 'a', color: 'beige' as 'red' }])).toThrow('Unknown option color');
  });
});

describe('values', () => {
  it('reads values from every database form', () => {
    expect(toWire(field.boolean('b'), 1)).toBe(true);
    expect(toWire(field.boolean('b'), 'f')).toBe(false);
    expect(toWire(field.integer('i'), '9007199254740991')).toBe(9007199254740991);
    expect(toWire(field.decimal('d', 2), 12.5)).toBe('12.50');
    expect(toWire(field.decimal('d', 2), '7.1')).toBe('7.10');
    expect(toWire(field.date('d'), new Date(Date.UTC(2026, 11, 31)))).toBe('2026-12-31');
    expect(toWire(field.date('d'), new Date(2026, 11, 31))).toBe('2026-12-31');
    expect(toWire(field.dateTime('t'), '2026-12-06 10:15:00')).toBe('2026-12-06T10:15:00Z');
    expect(toWire(field.dateTime('t'), 1_765_016_100_000)).toBe('2025-12-06T10:15:00Z');
    expect(toWire(field.time('t'), '09:30')).toBe('09:30:00');
    expect(toWire(field.multiSelect('m', ['a']), '["a"]')).toEqual(['a']);
    expect(toWire(field.multiSelect('m', ['a']), null)).toEqual([]);
    expect(toWire(field.json('j'), '{"a":1}')).toEqual({ a: 1 });
    expect(parseInstant('2026-12-06T12:15:00+02:00')?.toISOString()).toBe('2026-12-06T10:15:00.000Z');
  });

  it('checks keys before they reach a query', () => {
    expect(keyFits('integer', '9223372036854775807')).toBe(true);
    expect(keyFits('integer', '9223372036854775808')).toBe(false);
    expect(keyFits('uuid', '0f8fad5b-d9cb-469f-a165-70867728950e')).toBe(true);
    expect(keyFits('uuid', '1')).toBe(false);
    expect(keyFits('string', '')).toBe(false);
  });
});
