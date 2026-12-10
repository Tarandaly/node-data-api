import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Knex } from 'knex';
import type { TokenInfo } from '../context.js';
import { msToDate, nowMs, toNumber } from '../db.js';
import { Abilities } from './abilities.js';

export const TOKEN_PREFIX = 'tdk_';

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

export interface CreateTokenOptions {
  /** Bind the token to one tenant of your application. */
  tenant?: string | number | null;
  /** The user of your application the token acts as (see the `resolveUser` option). */
  userId?: string | number | null;
  /** When the token stops working. */
  expiresAt?: Date | null;
}

export interface CreatedToken {
  token: TokenInfo;
  /** The secret to give to the Tarandaly user. It is shown once: only its hash is stored. */
  plain: string;
}

/** `tdk_` followed by 48 random letters and digits (about 285 bits). */
function generate(): string {
  let out = TOKEN_PREFIX;
  while (out.length < TOKEN_PREFIX.length + 48) {
    for (const byte of randomBytes(64)) {
      // 248 = 4 * 62: bytes above it are skipped, so that every character is equally likely.
      if (byte < 248 && out.length < TOKEN_PREFIX.length + 48) {
        out += ALPHABET[byte % 62];
      }
    }
  }
  return out;
}

export function hashToken(plain: string): string {
  return createHash('sha256').update(plain).digest('hex');
}

/**
 * Creates, finds, lists and revokes tokens. Only the SHA-256 hash of each token is stored, so a
 * copy of the database does not reveal tokens.
 */
export class TokenStore {
  constructor(
    private readonly knex: Knex,
    private readonly table: string,
  ) {}

  async create(name: string, abilities: readonly string[], options: CreateTokenOptions = {}): Promise<CreatedToken> {
    const cleanName = name.trim().slice(0, 120);
    if (cleanName === '') {
      throw new TypeError('A token needs a name, such as the computer it is for.');
    }
    const plain = generate();
    const now = nowMs();
    const row = {
      name: cleanName,
      token_hash: hashToken(plain),
      abilities: JSON.stringify(Abilities.normalize(abilities)),
      tenant: options.tenant === null || options.tenant === undefined ? null : String(options.tenant),
      user_id: options.userId === null || options.userId === undefined ? null : String(options.userId),
      expires_at: options.expiresAt ? options.expiresAt.getTime() : null,
      last_used_at: null,
      revoked_at: null,
      created_at: now,
      updated_at: now,
    };
    await this.knex(this.table).insert(row);
    const stored = await this.knex(this.table).where('token_hash', row.token_hash).first();
    return { token: toInfo(stored), plain };
  }

  /** The usable token of a bearer secret, or null (unknown, expired or revoked). */
  async find(plain: string): Promise<TokenInfo | null> {
    if (!plain.startsWith(TOKEN_PREFIX) || plain.length > 200) {
      return null;
    }
    const hash = hashToken(plain);
    const row = await this.knex(this.table).where('token_hash', hash).first();
    if (row === undefined || !sameText(String(row.token_hash), hash)) {
      return null;
    }
    const token = toInfo(row);
    return isUsable(token) ? token : null;
  }

  async list(options: { all?: boolean } = {}): Promise<TokenInfo[]> {
    const query = this.knex(this.table).orderBy('id');
    if (!options.all) {
      query.whereNull('revoked_at');
    }
    const rows = await query;
    return rows.map(toInfo).filter((token) => options.all || isUsable(token));
  }

  /** Revokes a token at once. Returns false when there is no such token. */
  async revoke(id: number): Promise<boolean> {
    const now = nowMs();
    const count = await this.knex(this.table)
      .where('id', id)
      .whereNull('revoked_at')
      .update({ revoked_at: now, updated_at: now });
    if (toNumber(count) > 0) {
      return true;
    }
    return (await this.knex(this.table).where('id', id).first()) !== undefined;
  }

  /** Remembers when the token was last used (at most once a minute, to spare the database). */
  async touch(token: TokenInfo): Promise<void> {
    const now = nowMs();
    if (token.lastUsedAt === null || token.lastUsedAt.getTime() < now - 60_000) {
      await this.knex(this.table).where('id', token.id).update({ last_used_at: now });
    }
  }
}

function sameText(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

export function isUsable(token: TokenInfo): boolean {
  return token.revokedAt === null && (token.expiresAt === null || token.expiresAt.getTime() > Date.now());
}

function toInfo(row: Record<string, unknown>): TokenInfo {
  let abilities: unknown = [];
  try {
    abilities = JSON.parse(String(row.abilities ?? '[]'));
  } catch {
    abilities = [];
  }
  return {
    id: toNumber(row.id),
    name: String(row.name ?? ''),
    abilities: Array.isArray(abilities) ? abilities.filter((a): a is string => typeof a === 'string') : [],
    tenant: row.tenant === null || row.tenant === undefined ? null : String(row.tenant),
    userId: row.user_id === null || row.user_id === undefined ? null : String(row.user_id),
    expiresAt: msToDate(row.expires_at),
    lastUsedAt: msToDate(row.last_used_at),
    revokedAt: msToDate(row.revoked_at),
    createdAt: msToDate(row.created_at),
  };
}
