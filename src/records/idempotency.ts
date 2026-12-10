import { createHash } from 'node:crypto';
import type { Knex } from 'knex';
import type { Context } from '../context.js';
import { isUniqueViolation, nowMs, toNumber } from '../db.js';
import { ProblemError } from '../problem.js';
import type { WireRecord } from './serializer.js';

export const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9._~:+/=-]{1,128}$/;

/** The result of a write: what a single request answers, and what a batch reports for it. */
export interface Outcome {
  status: number;
  data: WireRecord | null;
  headers: Record<string, string>;
  /** The answer was kept for an idempotency key and is sent again. */
  replayed: boolean;
}

/** The same key was stored meanwhile by a concurrent request. */
class KeyTaken extends Error {}

export function checkIdempotencyKey(key: unknown): string {
  if (typeof key !== 'string' || !IDEMPOTENCY_KEY_PATTERN.test(key)) {
    throw ProblemError.invalid(
      'invalid_request',
      'The idempotency key must have 1 to 128 letters, digits or ._~:+/=- characters.',
    );
  }
  return key;
}

/** Sorts object members recursively, so that the same values in another order match. */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonical);
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      out[key] = canonical((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
}

/** Fingerprint of a creation: the same key with another fingerprint is refused. */
export function fingerprint(table: string, data: unknown): string {
  return createHash('sha256')
    .update(JSON.stringify([table, canonical(data)]))
    .digest('hex');
}

/**
 * Keeps the answer of each creation sent with an `Idempotency-Key`, per token, so that a client
 * repeating a request whose answer it did not receive gets the same answer instead of a second
 * record. The answer is stored in the same transaction as the record, which makes creations
 * exactly-once.
 */
export class IdempotencyGuard {
  constructor(
    private readonly knex: Knex,
    private readonly table: string,
    private readonly ttlHours: number,
  ) {}

  get #ttlMs(): number {
    return Math.max(1, this.ttlHours) * 3_600_000;
  }

  /** The kept answer for the key, if any. */
  async find(
    context: Context,
    key: string,
    hash: string,
    db: Knex | Knex.Transaction = this.knex,
  ): Promise<Outcome | null> {
    const row = await db(this.table).where('token_id', context.token.id).where('idempotency_key', key).first();
    if (row === undefined) {
      return null;
    }
    if (toNumber(row.created_at) < nowMs() - this.#ttlMs) {
      await db(this.table).where('id', row.id).delete();
      return null;
    }
    if (String(row.request_hash) !== hash) {
      throw ProblemError.make(422, 'idempotency_key_reused', 'This idempotency key was used for another request.');
    }
    try {
      const stored = JSON.parse(String(row.response)) as Partial<Outcome>;
      const headers: Record<string, string> = {};
      for (const [name, value] of Object.entries(stored.headers ?? {})) {
        if (typeof value === 'string') {
          headers[name] = value;
        }
      }
      return {
        status: toNumber(stored.status ?? 200),
        data: stored.data !== null && typeof stored.data === 'object' ? (stored.data as WireRecord) : null,
        headers,
        replayed: true,
      };
    } catch {
      return null;
    }
  }

  /** Keeps the answer, in the transaction of the creation. */
  async store(trx: Knex.Transaction, context: Context, key: string, hash: string, outcome: Outcome): Promise<void> {
    try {
      await trx(this.table).insert({
        token_id: context.token.id,
        idempotency_key: key,
        request_hash: hash,
        status: outcome.status,
        response: JSON.stringify({ status: outcome.status, data: outcome.data, headers: outcome.headers }),
        created_at: nowMs(),
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new KeyTaken();
      }
      throw error;
    }
  }

  /**
   * Runs a creation once per key: returns the kept answer of an earlier run, or runs `create`, which
   * must store the answer with `store` in its transaction.
   */
  async once(
    context: Context,
    key: string,
    hash: string,
    db: Knex | Knex.Transaction,
    create: () => Promise<Outcome>,
  ): Promise<Outcome> {
    const kept = await this.find(context, key, hash, db);
    if (kept !== null) {
      return kept;
    }
    try {
      return await create();
    } catch (error) {
      if (!(error instanceof KeyTaken)) {
        throw error;
      }
      // A concurrent request with the same key won: answer what it answered.
      const winner = await this.find(context, key, hash, db);
      if (winner === null) {
        throw ProblemError.make(
          409,
          'request_in_progress',
          'The same request is still running. Repeat it in a moment.',
        );
      }
      return winner;
    }
  }

  /** Removes the answers older than the configured time. */
  async prune(): Promise<number> {
    return toNumber(
      await this.knex(this.table)
        .where('created_at', '<', nowMs() - this.#ttlMs)
        .delete(),
    );
  }
}
