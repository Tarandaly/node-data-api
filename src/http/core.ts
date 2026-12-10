import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import type { Knex } from 'knex';
import type { TokenStore } from '../auth/tokens.js';
import { type Batch, recordData } from '../batch.js';
import { ChangeFeed } from '../changes/feed.js';
import { Context, type RequestInfo, type TokenInfo } from '../context.js';
import { ProblemError, toProblem } from '../problem.js';
import { checkIdempotencyKey, type Outcome } from '../records/idempotency.js';
import { parseIfMatch, quote } from '../records/if-match.js';
import { ListQuery } from '../records/list-query.js';
import type { Locate, Operations } from '../records/operations.js';
import type { Serializer } from '../records/serializer.js';
import type { Registry } from '../registry.js';
import { PROTOCOL, PROTOCOL_VERSION, type SchemaBuilder, SOFTWARE } from '../schema.js';
import type { RateLimitStore } from './rate-limit.js';

/** A request as the adapters give it to the API. */
export interface ApiRequest {
  method: string;
  /** The path below the API's base, such as `/v1/tables/customers/records`. */
  path: string;
  query: URLSearchParams;
  /** Header names in lower case. */
  headers: Record<string, string | string[] | undefined>;
  /** The client's address (after trusted proxies). */
  ip: string;
  /** The request came over HTTPS (directly or through a trusted proxy). */
  secure: boolean;
  /** The host the client asked for (`Host`, maybe with a port). */
  host: string;
  /** The absolute address of the API's base, such as `https://example.com/tarandaly`. */
  base: string;
  /** Reads the body: null when there is none. Throws `BodyTooLargeError` over the limit. */
  readBody?: () => Promise<Buffer | null>;
  /** A body a framework already parsed as JSON (used when `readBody` is absent). */
  parsedBody?: unknown;
}

/** An answer of the API, for the adapters to send. */
export interface ApiResponse {
  status: number;
  headers: Record<string, string>;
  body: Buffer | null;
}

export class BodyTooLargeError extends Error {
  constructor() {
    super('The request body is too large.');
  }
}

interface Reply {
  status: number;
  headers: Record<string, string>;
  json?: unknown;
}

type Route =
  | { name: 'discovery' }
  | { name: 'schema' }
  | { name: 'changes' }
  | { name: 'batch' }
  | { name: 'records'; table: string }
  | { name: 'record'; table: string; id: string };

const COMPRESS_FROM_BYTES = 1024;

export interface CoreDependencies {
  knex: Knex;
  registry: Registry;
  tokens: TokenStore;
  operations: Operations;
  serializer: Serializer;
  feed: ChangeFeed;
  schema: SchemaBuilder;
  batch: Batch;
  rateLimitStore: RateLimitStore;
  resolveUser?: (userId: string, token: TokenInfo) => unknown;
  report: (error: unknown, request?: RequestInfo) => void;
  softwareVersion: string;
}

/** `Accept-Encoding` lists gzip (or `*`) with a weight above zero. */
export function acceptsGzip(header: string): boolean {
  for (const entry of header.toLowerCase().split(',')) {
    const [coding = '', ...params] = entry.split(';').map((part) => part.trim());
    if (coding !== 'gzip' && coding !== 'x-gzip' && coding !== '*') {
      continue;
    }
    let weight = 1;
    for (const param of params) {
      if (param.startsWith('q=')) {
        weight = Number(param.slice(2)) || 0;
      }
    }
    if (weight > 0) {
      return true;
    }
  }
  return false;
}

/** The host name of a `Host` header, without its port and brackets. */
export function hostName(host: string): string {
  const value = host.trim().toLowerCase();
  if (value.startsWith('[')) {
    return value.slice(1, value.indexOf(']') === -1 ? undefined : value.indexOf(']'));
  }
  const colons = value.split(':').length - 1;
  return colons === 1 ? (value.split(':')[0] as string) : value;
}

/** From the computer itself (a loopback address) to a loopback name (section 3). */
export function isLoopback(ip: string, host: string): boolean {
  const address = ip.toLowerCase();
  const loopbackIp = address === '::1' || address.startsWith('127.') || address.startsWith('::ffff:127.');
  const name = hostName(host);
  const loopbackHost =
    name === 'localhost' ||
    name.endsWith('.localhost') ||
    name === '::1' ||
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(name);
  return loopbackIp && loopbackHost;
}

function header(request: ApiRequest, name: string): string | undefined {
  const value = request.headers[name];
  return Array.isArray(value) ? value.join(', ') : value;
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): Reply {
  return { status, headers, json: body };
}

/** The framework-free core of the API: one request in, one answer out. */
export class Core {
  constructor(private readonly deps: CoreDependencies) {}

  get #settings() {
    return this.deps.registry.settings;
  }

  async handle(request: ApiRequest): Promise<ApiResponse> {
    let reply: Reply;
    let info: RequestInfo | undefined;
    const rateHeaders: Record<string, string> = {};
    try {
      reply = await this.#dispatch(request, rateHeaders, (requestInfo) => {
        info = requestInfo;
      });
    } catch (error) {
      const problem =
        error instanceof BodyTooLargeError ? new ProblemError(413, 'payload_too_large') : toProblem(error);
      if (problem.status >= 500) {
        this.deps.report(error, info);
      }
      reply = { status: problem.status, headers: { ...problem.headers }, json: problem };
    }
    return this.#finish(request, reply, rateHeaders);
  }

  /** The answer of a problem found outside the API (by a framework adapter). */
  problemResponse(request: ApiRequest, problem: ProblemError): ApiResponse {
    return this.#finish(request, { status: problem.status, headers: { ...problem.headers }, json: problem }, {});
  }

  #finish(request: ApiRequest, reply: Reply, rateHeaders: Record<string, string>): ApiResponse {
    const headers: Record<string, string> = { ...rateHeaders, ...reply.headers };
    headers['Cache-Control'] = 'no-store, private';
    headers['X-Content-Type-Options'] = 'nosniff';
    headers.Vary = 'Authorization, Accept-Encoding';
    let body: Buffer | null = null;
    if (reply.json !== undefined && reply.status !== 204 && reply.status !== 304) {
      const problem = reply.json instanceof ProblemError;
      body = Buffer.from(
        JSON.stringify(problem ? (reply.json as ProblemError).toJSON() : reply.json, (_key, value) =>
          typeof value === 'bigint' ? value.toString() : value,
        ),
      );
      headers['Content-Type'] = problem ? 'application/problem+json' : 'application/json';
      if (
        this.#settings.compress &&
        body.length >= COMPRESS_FROM_BYTES &&
        acceptsGzip(header(request, 'accept-encoding') ?? '')
      ) {
        body = gzipSync(body, { level: 6 });
        headers['Content-Encoding'] = 'gzip';
      }
      headers['Content-Length'] = String(body.length);
    }
    if (request.method.toUpperCase() === 'HEAD') {
      body = null;
    }
    return { status: reply.status, headers, body };
  }

  // --- Routing ---------------------------------------------------------------

  #route(path: string): { route: Route; methods: string[] } {
    let segments: string[];
    try {
      segments = path
        .split('/')
        .filter((segment) => segment !== '')
        .map((segment) => decodeURIComponent(segment));
    } catch {
      throw ProblemError.notFound();
    }
    if (segments[0] !== 'v1') {
      throw ProblemError.notFound();
    }
    const [, first, table, records, id, ...more] = segments;
    if (first === undefined) {
      return { route: { name: 'discovery' }, methods: ['GET'] };
    }
    if (table === undefined && (first === 'schema' || first === 'changes')) {
      return { route: { name: first }, methods: ['GET'] };
    }
    if (table === undefined && first === 'batch') {
      return { route: { name: 'batch' }, methods: ['POST'] };
    }
    if (first === 'tables' && table !== undefined && records === 'records' && more.length === 0) {
      return id === undefined
        ? { route: { name: 'records', table }, methods: ['GET', 'POST'] }
        : { route: { name: 'record', table, id }, methods: ['GET', 'PATCH', 'DELETE'] };
    }
    throw ProblemError.notFound();
  }

  async #dispatch(
    request: ApiRequest,
    rateHeaders: Record<string, string>,
    onInfo: (info: RequestInfo) => void,
  ): Promise<Reply> {
    if (this.#settings.requireHttps && !request.secure && !isLoopback(request.ip, request.host)) {
      throw ProblemError.make(403, 'https_required', 'Use an https:// address to reach this API.');
    }
    const { route, methods } = this.#route(request.path);
    const method = request.method.toUpperCase();
    const allowed = methods.includes('GET') ? [...methods, 'HEAD'] : methods;
    if (!allowed.includes(method)) {
      throw ProblemError.make(405, 'method_not_allowed', undefined, {}, { Allow: allowed.join(', ') });
    }
    const verb = method === 'HEAD' ? 'GET' : method;
    const info: RequestInfo = {
      method,
      path: request.path,
      headers: Object.fromEntries(
        Object.entries(request.headers)
          .filter(([name]) => name !== 'authorization' && name !== 'cookie')
          .map(([name, value]) => [name, Array.isArray(value) ? value.join(', ') : (value ?? '')]),
      ),
      ip: request.ip,
    };
    onInfo(info);
    const context = await this.#authenticate(request, info, rateHeaders);

    switch (route.name) {
      case 'discovery':
        return json(200, this.#discovery(context));
      case 'schema':
        return this.#schema(request, context);
      case 'changes':
        return this.#changes(request, context);
      case 'batch':
        return json(200, await this.deps.batch.run(context, await this.#body(request), this.#locate(request)));
      case 'records':
        return verb === 'GET' ? this.#list(request, context, route.table) : this.#create(request, context, route.table);
      case 'record':
        if (verb === 'GET') {
          return this.#read(context, route.table, route.id);
        }
        return verb === 'PATCH'
          ? this.#update(request, context, route.table, route.id)
          : this.#outcome(
              await this.deps.operations.delete(
                context,
                route.table,
                route.id,
                parseIfMatch(header(request, 'if-match')),
              ),
            );
    }
  }

  // --- Authentication and rate limits ------------------------------------------

  async #authenticate(request: ApiRequest, info: RequestInfo, rateHeaders: Record<string, string>): Promise<Context> {
    const plain = bearer(header(request, 'authorization') ?? '');
    const token = plain === null ? null : await this.deps.tokens.find(plain);
    const limits = this.#settings.rateLimit;
    if (token === null) {
      if (limits !== null) {
        const address = createHash('sha1').update(request.ip).digest('hex');
        await this.#limit(`address:${address}`, limits.unauthenticatedPerMinute);
      }
      throw ProblemError.unauthenticated();
    }
    if (limits !== null && limits.perMinute > 0) {
      const remaining = await this.#limit(`token:${token.id}`, limits.perMinute);
      rateHeaders['X-RateLimit-Limit'] = String(limits.perMinute);
      rateHeaders['X-RateLimit-Remaining'] = String(remaining);
    }
    let user: unknown = null;
    if (token.userId !== null && this.deps.resolveUser !== undefined) {
      user = (await this.deps.resolveUser(token.userId, token)) ?? null;
      if (user === null) {
        // The user the token acts as no longer exists.
        throw ProblemError.unauthenticated();
      }
    }
    await this.deps.tokens.touch(token);
    return new Context(token, user, info, this.deps.knex);
  }

  /** Counts a request against `key`; refuses it with 429 over `perMinute` (0 means no limit). */
  async #limit(key: string, perMinute: number): Promise<number> {
    if (perMinute <= 0) {
      return Number.MAX_SAFE_INTEGER;
    }
    const hit = await this.deps.rateLimitStore.hit(`tarandaly-data-api:${key}`, 60_000);
    if (hit.count > perMinute) {
      const retry = Math.max(1, Math.ceil(hit.resetMs / 1000));
      throw ProblemError.make(
        429,
        'rate_limited',
        `Too many requests. Wait ${retry} seconds.`,
        {},
        { 'Retry-After': String(retry), 'X-RateLimit-Limit': String(perMinute), 'X-RateLimit-Remaining': '0' },
      );
    }
    return Math.max(0, perMinute - hit.count);
  }

  // --- Endpoints ---------------------------------------------------------------

  #discovery(context: Context): Record<string, unknown> {
    const settings = this.#settings;
    const expires = context.token.expiresAt;
    const batchMax = this.deps.batch.maxOperations;
    return {
      protocol: PROTOCOL,
      version: PROTOCOL_VERSION,
      server: {
        name: [...settings.name].slice(0, 120).join(''),
        software: SOFTWARE,
        software_version: this.deps.softwareVersion,
        time: `${new Date().toISOString().slice(0, 19)}Z`,
      },
      token: {
        name: context.token.name,
        abilities: [...context.abilities.list],
        expires_at: expires === null ? null : `${expires.toISOString().slice(0, 19)}Z`,
      },
      capabilities: {
        records: {
          max_limit: settings.pagination.max,
          default_limit: Math.min(settings.pagination.default, settings.pagination.max),
          search: true,
          count: true,
          idempotency: true,
          if_match_required: settings.requireIfMatch,
        },
        batch: batchMax === null ? null : { max_operations: batchMax, atomic: true },
        changes: {
          max_limit: settings.changes.maxLimit,
          retention_days: settings.changes.retentionDays,
          not_modified: true,
        },
        schema: { not_modified: true },
      },
      limits: {
        max_request_bytes: settings.maxRequestBytes,
        rate_limit:
          settings.rateLimit !== null && settings.rateLimit.perMinute > 0
            ? { requests: settings.rateLimit.perMinute, per_seconds: 60 }
            : null,
      },
    };
  }

  async #schema(request: ApiRequest, context: Context): Promise<Reply> {
    const schema = await this.deps.schema.build(context);
    const etag = quote(schema.version);
    const seen = parseIfMatch(header(request, 'if-none-match'));
    if (seen?.includes(schema.version)) {
      return { status: 304, headers: { ETag: etag } };
    }
    return json(200, schema, { ETag: etag });
  }

  async #changes(request: ApiRequest, context: Context): Promise<Reply> {
    const readable = (await this.deps.registry.readable(context)).map((resource) => resource.table);
    const tables = parseTables(request.query.get('tables'), readable);
    const limit = this.#changesLimit(request.query.get('limit'));
    const include = request.query.get('include') ?? 'records';
    if (include !== 'records' && include !== 'none') {
      throw ProblemError.invalid('invalid_request', 'The include parameter is records or none.');
    }
    const since = ChangeFeed.parseCursor(request.query.get('since'));
    if (since === null) {
      const position = String(await this.deps.feed.horizon());
      return json(200, { changes: [], next_cursor: position, has_more: false }, { ETag: quote(position) });
    }
    const page = await this.deps.feed.read(context, since, tables, limit, include === 'records');
    const etag = quote(page.next_cursor);
    if (page.changes.length === 0 && !page.has_more) {
      const seen = parseIfMatch(header(request, 'if-none-match'));
      if (seen?.includes(page.next_cursor)) {
        return { status: 304, headers: { ETag: etag } };
      }
    }
    return json(200, page, { ETag: etag });
  }

  #changesLimit(param: string | null): number {
    const max = this.#settings.changes.maxLimit;
    if (param === null || param === '') {
      return max;
    }
    if (!/^\+?\d{1,9}$/.test(param) || Number(param) < 1) {
      throw ProblemError.invalid('invalid_request', 'The limit must be a positive whole number.');
    }
    return Math.min(Number(param), max);
  }

  async #list(request: ApiRequest, context: Context, table: string): Promise<Reply> {
    const resource = await this.deps.operations.resource(table, context, 'read');
    const list = new ListQuery(resource, request.query, this.deps.registry);
    const page = await list.run(resource.query(this.deps.knex, context));
    const data: Record<string, unknown>[] = [];
    for (const row of page.rows) {
      if (await resource.authorize('read', row, context)) {
        data.push(this.deps.serializer.record(resource, row, list.only));
      }
    }
    const body: Record<string, unknown> = { data, next_cursor: page.nextCursor, has_more: page.hasMore };
    if (page.total !== null) {
      body.total = page.total;
    }
    return json(200, body);
  }

  async #read(context: Context, table: string, id: string): Promise<Reply> {
    const resource = await this.deps.operations.resource(table, context, 'read');
    const row = await this.deps.operations.find(resource, id, context);
    const record = this.deps.serializer.record(resource, row);
    return json(200, { data: record }, { ETag: quote(String(record._version)) });
  }

  async #create(request: ApiRequest, context: Context, table: string): Promise<Reply> {
    const body = await this.#body(request);
    const data = recordData(body.data, this.#settings.messages.byName);
    const key = header(request, 'idempotency-key');
    return this.#outcome(
      await this.deps.operations.create(context, table, data, {
        idempotencyKey: key === undefined ? null : checkIdempotencyKey(key),
        locate: this.#locate(request),
      }),
    );
  }

  async #update(request: ApiRequest, context: Context, table: string, id: string): Promise<Reply> {
    const body = await this.#body(request);
    const data = recordData(body.data, this.#settings.messages.byName);
    return this.#outcome(
      await this.deps.operations.update(context, table, id, data, parseIfMatch(header(request, 'if-match'))),
    );
  }

  #outcome(outcome: Outcome): Reply {
    const headers = { ...outcome.headers };
    if (outcome.replayed) {
      headers['Idempotent-Replayed'] = 'true';
    }
    return outcome.data === null
      ? { status: outcome.status, headers }
      : { status: outcome.status, headers, json: { data: outcome.data } };
  }

  #locate(request: ApiRequest): Locate {
    const base = request.base.replace(/\/+$/, '');
    return (table, key) => `${base}/v1/tables/${encodeURIComponent(table)}/records/${encodeURIComponent(String(key))}`;
  }

  /** The body, which must be a JSON object, read raw so that nothing alters the values. */
  async #body(request: ApiRequest): Promise<Record<string, unknown>> {
    const type = (header(request, 'content-type') ?? '').toLowerCase();
    if (!type.startsWith('application/json') && !/^application\/[a-z0-9.+-]+\+json/.test(type)) {
      throw ProblemError.invalid('invalid_request', 'Send the body as JSON with Content-Type: application/json.');
    }
    let body: unknown;
    if (request.readBody !== undefined) {
      const raw = await request.readBody();
      if (raw !== null && raw.length > this.#settings.maxRequestBytes) {
        throw new BodyTooLargeError();
      }
      try {
        body = JSON.parse(raw === null ? '' : raw.toString('utf8'));
      } catch {
        body = undefined;
      }
    } else {
      body = request.parsedBody;
    }
    if (Array.isArray(body) && body.length === 0) {
      return {};
    }
    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
      throw ProblemError.invalid('invalid_request', 'The body is not a JSON object.');
    }
    return body as Record<string, unknown>;
  }
}

function bearer(value: string): string | null {
  const match = /^Bearer[ \t]+([A-Za-z0-9._~+/=-]{1,200})[ \t]*$/i.exec(value);
  return match === null ? null : (match[1] as string);
}

function parseTables(param: string | null, readable: string[]): string[] {
  if (param === null || param === '') {
    return readable;
  }
  if (param.length > 4096) {
    throw ProblemError.invalid('invalid_request', 'Write the tables as a comma-separated list.');
  }
  const tables: string[] = [];
  for (const raw of param.split(',')) {
    const name = raw.trim();
    if (name === '') {
      continue;
    }
    if (!readable.includes(name)) {
      // Unknown and unreadable tables look the same.
      throw ProblemError.invalid('invalid_request', `Unknown table [${name.slice(0, 64)}].`);
    }
    tables.push(name);
  }
  return [...new Set(tables)];
}
