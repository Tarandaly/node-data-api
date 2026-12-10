import type { IncomingMessage, ServerResponse } from 'node:http';
import { createRequire } from 'node:module';
import type { Knex } from 'knex';
import { type CreatedToken, type CreateTokenOptions, TokenStore } from './auth/tokens.js';
import { Batch } from './batch.js';
import { ChangeFeed, type ChangeOp } from './changes/feed.js';
import type { RequestInfo, TokenInfo } from './context.js';
import type { Row } from './field.js';
import {
  belowPrefix,
  directNodeClient,
  nodeRequest,
  normalizePrefix,
  readStreamBody,
  type TrustProxy,
  throughProxies,
  trustFunction,
  writeNodeResponse,
} from './http/adapters.js';
import { type ApiRequest, type ApiResponse, Core } from './http/core.js';
import { MemoryRateLimitStore, type RateLimitStore } from './http/rate-limit.js';
import { DEFAULT_MESSAGES, type Messages } from './messages.js';
import { ProblemError } from './problem.js';
import { IdempotencyGuard } from './records/idempotency.js';
import { keyFits, wireKey } from './records/keys.js';
import { Operations } from './records/operations.js';
import { Serializer } from './records/serializer.js';
import { Validator } from './records/validator.js';
import { Registry, type Settings } from './registry.js';
import type { Resource } from './resource.js';
import { SchemaBuilder } from './schema.js';
import { createTables, DEFAULT_TABLES, type TableNames } from './tables.js';

export interface DataApiOptions {
  /** Your application's Knex instance. The package's own tables live in the same database. */
  knex: Knex;
  /** The published tables. */
  resources: Resource[];
  /** The name Tarandaly shows for this server (default: `Node.js`). */
  name?: string;
  /**
   * Where `nodeHandler()` and `fetch()` answer (default: `/tarandaly`, so users paste
   * `https://your-app/tarandaly`). Express and Fastify use the path you mount the API on.
   */
  prefix?: string;
  /** Refuse plain HTTP except from the computer itself to `localhost` (default: true). */
  requireHttps?: boolean;
  /** Trusted proxies, for `nodeHandler()` and `fetch()` (see `TrustProxy`). */
  trustProxy?: TrustProxy;
  /** Records per page: `default` (100) and `max` (500). */
  pagination?: { default?: number; max?: number };
  /** `/v1/batch`: `maxOperations` (100, at most 1000), or `false` to turn it off. */
  batch?: { maxOperations?: number } | false;
  /** Largest request body (default: 1 MiB). */
  maxRequestBytes?: number;
  /** Gzip answers of 1 KiB or more when the client accepts it (default: true). */
  compress?: boolean;
  /** Refuse updates and deletions without `If-Match` (default: false). */
  requireIfMatch?: boolean;
  /**
   * Requests per minute per token (120) and per address without a valid token (30), and where
   * they are counted (default: memory of this process). `false` turns the limits off.
   */
  rateLimit?: { perMinute?: number; unauthenticatedPerMinute?: number; store?: RateLimitStore } | false;
  /** The change feed: days kept (30), page size (1000) and the wait for late commits (5 s). */
  changes?: { retentionDays?: number; maxLimit?: number; gapSeconds?: number };
  /** Hours the answers of creations sent with an `Idempotency-Key` are kept (24). */
  idempotency?: { ttlHours?: number };
  /** Remove old changes and idempotency answers now and then while serving (default: true). */
  autoPrune?: boolean;
  /** Other names for the package's tables. */
  tables?: Partial<TableNames>;
  /** Validation messages, for example in your users' language. */
  messages?: Partial<Messages>;
  /**
   * The user a token acts as (created with `userId`), given to your hooks as `context.user`.
   * Return null when the user no longer exists: the token is then refused.
   */
  resolveUser?: (userId: string, token: TokenInfo) => unknown;
  /** Called with unexpected errors (answered as `500 server_error`). Default: `console.error`. */
  onError?: (error: unknown, request?: RequestInfo) => void;
}

export interface RecordChangeOptions {
  /** The tenant of the record (or give `row`, and the resource's `tenant` is used). */
  tenant?: string | number | null;
  /** The record, to find its tenant. */
  row?: Row;
  /**
   * The transaction that made the change: the change is written once it commits (and never if it
   * rolls back). Give the outermost transaction.
   */
  trx?: Knex.Transaction;
}

/** A minimal view of a Fastify instance, so that Fastify is not needed to install this package. */
interface FastifyLike {
  prefix: string;
  removeAllContentTypeParsers(): void;
  addContentTypeParser(
    type: string,
    options: { parseAs: 'buffer'; bodyLimit: number },
    parser: (request: unknown, body: Buffer, done: (error: Error | null, body?: unknown) => void) => void,
  ): void;
  setErrorHandler(handler: (error: unknown, request: FastifyRequestLike, reply: FastifyReplyLike) => unknown): void;
  setNotFoundHandler(handler: (request: FastifyRequestLike, reply: FastifyReplyLike) => unknown): void;
  route(options: {
    method: string[];
    url: string;
    exposeHeadRoute?: boolean;
    handler: (request: FastifyRequestLike, reply: FastifyReplyLike) => unknown;
  }): void;
}

interface FastifyRequestLike {
  method: string;
  url: string;
  ip: string;
  protocol: 'http' | 'https';
  host: string;
  headers: Record<string, string | string[] | undefined>;
  body?: unknown;
}

interface FastifyReplyLike {
  code(status: number): FastifyReplyLike;
  headers(headers: Record<string, string>): FastifyReplyLike;
  send(payload?: unknown): unknown;
}

/** An Express request, as far as the adapter needs it. */
interface ExpressRequestLike extends IncomingMessage {
  ip?: string;
  protocol?: string;
  secure?: boolean;
  host?: string;
  baseUrl?: string;
}

const PRUNE_EVERY_MS = 6 * 3_600_000;

function softwareVersion(): string {
  try {
    const require = createRequire(import.meta.url);
    const pkg = require('../package.json') as { version?: string };
    return pkg.version ?? '0.0.0';
  } catch {
    return '0.0.0';
  }
}

function bounded(value: number | undefined, fallback: number, min: number, max: number): number {
  const number = value === undefined || !Number.isFinite(value) ? fallback : Math.trunc(value);
  return Math.min(Math.max(number, min), max);
}

function settingsOf(options: DataApiOptions): Settings {
  const maxLimit = bounded(options.pagination?.max, 500, 1, 10_000);
  const rateLimit =
    options.rateLimit === false
      ? null
      : {
          perMinute: bounded(options.rateLimit?.perMinute, 120, 0, 1_000_000),
          unauthenticatedPerMinute: bounded(options.rateLimit?.unauthenticatedPerMinute, 30, 0, 1_000_000),
        };
  return {
    name: options.name ?? 'Node.js',
    requireHttps: options.requireHttps ?? true,
    trustProxy: trustFunction(options.trustProxy),
    pagination: { default: bounded(options.pagination?.default, 100, 1, maxLimit), max: maxLimit },
    batchMaxOperations: options.batch === false ? null : bounded(options.batch?.maxOperations, 100, 1, 1000),
    maxRequestBytes: bounded(options.maxRequestBytes, 1024 * 1024, 1024, 64 * 1024 * 1024),
    compress: options.compress ?? true,
    requireIfMatch: options.requireIfMatch ?? false,
    rateLimit,
    changes: {
      retentionDays: bounded(options.changes?.retentionDays, 30, 1, 3650),
      maxLimit: bounded(options.changes?.maxLimit, 1000, 1, 10_000),
      gapSeconds: bounded(options.changes?.gapSeconds, 5, 0, 3600),
    },
    idempotencyTtlHours: bounded(options.idempotency?.ttlHours, 24, 1, 24 * 365),
    autoPrune: options.autoPrune ?? true,
    tables: { ...DEFAULT_TABLES, ...options.tables },
    messages: { ...DEFAULT_MESSAGES, ...options.messages },
  };
}

/**
 * The Tarandaly Data API of your application. Create it once, with `createDataApi()`, and mount it
 * with the adapter of your framework.
 */
export class DataApi {
  readonly registry: Registry;
  readonly settings: Settings;
  readonly prefix: string;
  readonly #knex: Knex;
  readonly #tokens: TokenStore;
  readonly #feed: ChangeFeed;
  readonly #idempotency: IdempotencyGuard;
  readonly #core: Core;
  readonly #report: (error: unknown, request?: RequestInfo) => void;
  #lastPrune = 0;
  #pruning: Promise<unknown> | null = null;

  constructor(options: DataApiOptions) {
    if (options.knex === undefined || typeof options.knex !== 'function') {
      throw new TypeError('createDataApi() needs your Knex instance as `knex`.');
    }
    this.#knex = options.knex;
    this.settings = settingsOf(options);
    this.prefix = normalizePrefix(options.prefix ?? '/tarandaly');
    this.registry = new Registry(options.knex, options.resources, this.settings);
    this.#report =
      options.onError ??
      ((error) => {
        console.error('[tarandaly-data-api]', error);
      });
    const serializer = new Serializer(this.registry);
    this.#tokens = new TokenStore(options.knex, this.settings.tables.tokens);
    this.#feed = new ChangeFeed(options.knex, this.registry, serializer);
    this.#idempotency = new IdempotencyGuard(
      options.knex,
      this.settings.tables.idempotency,
      this.settings.idempotencyTtlHours,
    );
    const operations = new Operations(
      options.knex,
      this.registry,
      serializer,
      new Validator(this.registry),
      this.#idempotency,
      this.#feed,
    );
    const batch = new Batch(operations, this.registry, (error) => this.#report(error));
    this.#core = new Core({
      knex: options.knex,
      registry: this.registry,
      tokens: this.#tokens,
      operations,
      serializer,
      feed: this.#feed,
      schema: new SchemaBuilder(this.registry),
      batch,
      rateLimitStore:
        options.rateLimit === false
          ? new MemoryRateLimitStore()
          : (options.rateLimit?.store ?? new MemoryRateLimitStore()),
      ...(options.resolveUser !== undefined ? { resolveUser: options.resolveUser } : {}),
      report: this.#report,
      softwareVersion: softwareVersion(),
    });
  }

  /** The published resources. */
  get resources(): Resource[] {
    return [...this.registry.resources.values()];
  }

  /** Creates the package's tables when they do not exist yet. Returns the names it created. */
  migrate(): Promise<string[]> {
    return createTables(this.#knex, this.settings.tables);
  }

  /** Tokens: create one per computer or integration, list them, revoke them. */
  get tokens(): {
    create(name: string, abilities: readonly string[], options?: CreateTokenOptions): Promise<CreatedToken>;
    list(options?: { all?: boolean }): Promise<TokenInfo[]>;
    revoke(id: number): Promise<boolean>;
  } {
    const store = this.#tokens;
    return {
      create: (name, abilities, options) => store.create(name, abilities, options),
      list: (options) => store.list(options),
      revoke: (id) => store.revoke(id),
    };
  }

  /**
   * Records a change your own code made to a published table (the API records its own writes), so
   * that Tarandaly sees it on its next sync.
   *
   *     await knex.transaction(async (trx) => {
   *       const [row] = await trx('customers').insert(values).returning('*');
   *       await api.recordChange('customers', row.id, 'upsert', { trx, row });
   *     });
   */
  async recordChange(
    table: string,
    key: string | number,
    op: ChangeOp = 'upsert',
    options: RecordChangeOptions = {},
  ): Promise<void> {
    const resource = this.registry.resource(table);
    if (resource === undefined) {
      throw new TypeError(`The table "${table}" is not published.`);
    }
    if (op !== 'upsert' && op !== 'delete') {
      throw new TypeError(`Unknown change "${String(op)}": use upsert or delete.`);
    }
    const normalized = resource.keyType === 'integer' ? wireKey('integer', key) : String(key);
    if (!keyFits(resource.keyType, normalized)) {
      throw new TypeError(`"${String(key)}" is not a key of the table "${table}".`);
    }
    const tenant =
      options.tenant !== undefined
        ? options.tenant === null
          ? null
          : String(options.tenant)
        : options.row !== undefined
          ? resource.tenantOf(options.row)
          : null;
    const change = { table, key: String(normalized), op, tenant };
    const trx = options.trx;
    if (trx === undefined) {
      await this.#feed.write([change]);
      return;
    }
    // Written after the commit; never when the transaction rolls back.
    trx.executionPromise.then(
      () => this.#feed.write([change]).catch((error: unknown) => this.#report(error)),
      () => undefined,
    );
  }

  /** Removes changes older than the retention and expired idempotency answers. */
  async prune(): Promise<{ changes: number; idempotencyKeys: number }> {
    const changes = await this.#feed.prune(this.settings.changes.retentionDays);
    const idempotencyKeys = await this.#idempotency.prune();
    this.#lastPrune = Date.now();
    return { changes, idempotencyKeys };
  }

  /** Answers one request (the adapters call it). */
  async handle(request: ApiRequest): Promise<ApiResponse> {
    const response = await this.#core.handle(request);
    this.#maybePrune();
    return response;
  }

  #maybePrune(): void {
    if (!this.settings.autoPrune || this.#pruning !== null || Date.now() - this.#lastPrune < PRUNE_EVERY_MS) {
      return;
    }
    this.#lastPrune = Date.now();
    this.#pruning = this.prune()
      .catch((error: unknown) => this.#report(error))
      .finally(() => {
        this.#pruning = null;
      });
  }

  // --- Adapters ----------------------------------------------------------------

  /**
   * Express middleware (Express 4 and 5). Mount it where users should paste the address, before
   * body parsers if you can:
   *
   *     app.use('/tarandaly', api.express());
   *
   * Behind a proxy, set Express's `trust proxy` setting.
   */
  express(): (request: IncomingMessage, response: ServerResponse, next: (error?: unknown) => void) => void {
    return (request, response, next) => {
      const req = request as ExpressRequestLike;
      const protocol = req.protocol ?? ((req.socket as { encrypted?: boolean }).encrypted ? 'https' : 'http');
      const host = req.host ?? request.headers.host ?? '';
      const api = nodeRequest(request, {
        url: request.url ?? '/',
        ip: req.ip ?? request.socket.remoteAddress ?? '',
        secure: req.secure ?? protocol === 'https',
        host,
        base: `${protocol}://${host}${req.baseUrl ?? ''}`,
        limit: this.settings.maxRequestBytes,
      });
      this.handle(api)
        .then((answer) => writeNodeResponse(response, answer))
        .catch(next);
    };
  }

  /**
   * A handler for `node:http` / `node:https` servers. Requests outside the prefix go to `next`
   * when given, or get a 404.
   *
   *     http.createServer(api.nodeHandler()).listen(3000);
   */
  nodeHandler(): (request: IncomingMessage, response: ServerResponse, next?: (error?: unknown) => void) => void {
    return (request, response, next) => {
      const url = request.url ?? '/';
      const [pathname = '/', query] = url.split('?', 2) as [string, string?];
      const path = belowPrefix(this.prefix, pathname);
      if (path === null && next !== undefined) {
        next();
        return;
      }
      const client = throughProxies(directNodeClient(request), request.headers, this.settings.trustProxy);
      const api = nodeRequest(request, {
        url: path === null ? '/' : `${path}${query === undefined ? '' : `?${query}`}`,
        ip: client.ip,
        secure: client.secure,
        host: client.host,
        base: `${client.protocol}://${client.host}${this.prefix}`,
        limit: this.settings.maxRequestBytes,
      });
      if (path === null) {
        api.path = '/not-found';
      }
      this.handle(api)
        .then((answer) => writeNodeResponse(response, answer))
        .catch((error: unknown) => {
          this.#report(error);
          if (!response.headersSent) {
            response.statusCode = 500;
          }
          response.end();
        });
    };
  }

  /**
   * A Fastify plugin (Fastify 4 and 5). It reads bodies itself, in its own scope:
   *
   *     await app.register(api.fastify(), { prefix: '/tarandaly' });
   *
   * Behind a proxy, set Fastify's `trustProxy` option.
   */
  fastify(): (instance: FastifyLike, options: unknown) => Promise<void> {
    return async (instance) => {
      const prefix = instance.prefix ?? '';
      instance.removeAllContentTypeParsers();
      instance.addContentTypeParser(
        '*',
        { parseAs: 'buffer', bodyLimit: this.settings.maxRequestBytes },
        (_request, body, done) => done(null, body),
      );
      const send = (reply: FastifyReplyLike, answer: ApiResponse) =>
        reply
          .code(answer.status)
          .headers(answer.headers)
          .send(answer.body ?? '');
      const toApi = (request: FastifyRequestLike, path?: string): ApiRequest => {
        const [pathname = '/', query = ''] = request.url.split('?', 2) as [string, string?];
        const body = request.body;
        return {
          method: request.method,
          path: path ?? (pathname.startsWith(prefix) ? pathname.slice(prefix.length) : pathname),
          query: new URLSearchParams(query),
          headers: request.headers,
          ip: request.ip,
          secure: request.protocol === 'https',
          host: request.host,
          base: `${request.protocol}://${request.host}${prefix}`,
          readBody: async () => (Buffer.isBuffer(body) ? body : null),
        };
      };
      instance.setErrorHandler(async (error, request, reply) => {
        const code = (error as { code?: string; statusCode?: number }).code;
        const status = (error as { statusCode?: number }).statusCode ?? 500;
        const problem =
          code === 'FST_ERR_CTP_BODY_TOO_LARGE' || status === 413
            ? new ProblemError(413, 'payload_too_large')
            : status >= 400 && status < 500
              ? new ProblemError(400, 'invalid_request')
              : new ProblemError(500, 'server_error');
        if (problem.status >= 500) {
          this.#report(error);
        }
        return send(reply, this.#core.problemResponse(toApi(request), problem));
      });
      instance.setNotFoundHandler(async (request, reply) =>
        send(reply, await this.handle(toApi(request, '/not-found'))),
      );
      instance.route({
        method: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
        url: '/*',
        exposeHeadRoute: false,
        handler: async (request, reply) => send(reply, await this.handle(toApi(request))),
      });
    };
  }

  /**
   * A Fetch API handler (Hono, Next.js route handlers, Bun, Deno...). Give the client's address
   * when your framework knows it: without it, plain HTTP is refused even on `localhost`.
   *
   *     app.all('/tarandaly/*', (c) => api.fetch(c.req.raw, { ip: getConnInfo(c).remote.address }));
   */
  async fetch(request: Request, info: { ip?: string } = {}): Promise<Response> {
    const url = new URL(request.url);
    const headers: Record<string, string> = {};
    request.headers.forEach((value, name) => {
      headers[name] = value;
    });
    const client = throughProxies(
      { ip: info.ip ?? '', secure: url.protocol === 'https:', host: url.host },
      headers,
      this.settings.trustProxy,
    );
    const path = belowPrefix(this.prefix, url.pathname);
    const answer = await this.handle({
      method: request.method,
      path: path ?? '/not-found',
      query: url.searchParams,
      headers,
      ip: client.ip,
      secure: client.secure,
      host: client.host,
      base: `${client.protocol}://${client.host}${this.prefix}`,
      readBody: () => readStreamBody(request, this.settings.maxRequestBytes),
    });
    return new Response(answer.body === null ? null : new Uint8Array(answer.body), {
      status: answer.status,
      headers: answer.headers,
    });
  }
}

/**
 * Creates the Tarandaly Data API of your application.
 *
 *     const api = createDataApi({ knex, name: 'My shop', resources: [customers, products] });
 *     await api.migrate();
 *     app.use('/tarandaly', api.express());
 */
export function createDataApi(options: DataApiOptions): DataApi {
  return new DataApi(options);
}
