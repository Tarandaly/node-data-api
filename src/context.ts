import type { Knex } from 'knex';
import { Abilities, type Action } from './auth/abilities.js';

/** A token as the API sees it (its secret is never kept: only a hash of it is stored). */
export interface TokenInfo {
  id: number;
  name: string;
  abilities: string[];
  /** The tenant the token is bound to, if any. */
  tenant: string | null;
  /** The user of your application the token acts as, if any. */
  userId: string | null;
  expiresAt: Date | null;
  lastUsedAt: Date | null;
  revokedAt: Date | null;
  createdAt: Date | null;
}

/** The request being answered, as hooks may need it (logging, auditing...). */
export interface RequestInfo {
  method: string;
  /** The path under the API's base, such as `/v1/tables/customers/records`. */
  path: string;
  headers: Readonly<Record<string, string>>;
  ip: string;
}

/**
 * Who is calling: the token, the user it acts as (as your `resolveUser` option returns it) and
 * the request. Every hook of a resource receives it.
 */
export class Context {
  readonly abilities: Abilities;
  #db: Knex | Knex.Transaction | null = null;

  constructor(
    readonly token: TokenInfo,
    /** The user the token acts as (what `resolveUser` returned), or null. */
    readonly user: unknown = null,
    readonly request: RequestInfo | null = null,
    private readonly root: Knex | null = null,
  ) {
    this.abilities = new Abilities(token.abilities);
  }

  /**
   * The database to query from hooks such as `authorize`: the transaction of the write being made,
   * or else your Knex instance. (On SQLite, Knex has one connection: a query outside the running
   * transaction would wait for it.)
   */
  get db(): Knex | Knex.Transaction {
    const db = this.#db ?? this.root;
    if (db === null) {
      throw new Error('This context has no database.');
    }
    return db;
  }

  /** @internal Makes `db` the given transaction until the returned function is called. */
  useDb(db: Knex | Knex.Transaction): () => void {
    const previous = this.#db;
    this.#db = db;
    return () => {
      this.#db = previous;
    };
  }

  /** The tenant the token is bound to, if any. */
  get tenant(): string | null {
    return this.token.tenant;
  }

  /** The token's abilities allow `action` on `table` (the resource's own rules are checked separately). */
  can(table: string, action: Action): boolean {
    return this.abilities.allows(table, action);
  }
}
