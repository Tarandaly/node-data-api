import type { IncomingMessage, ServerResponse } from 'node:http';
import type { TLSSocket } from 'node:tls';
import { type ApiRequest, type ApiResponse, BodyTooLargeError } from './core.js';

/**
 * Which proxies may tell the client's address and protocol (`X-Forwarded-For`,
 * `X-Forwarded-Proto`, `X-Forwarded-Host`): `true` for any, a list of addresses, or a function.
 * Only for `nodeHandler()` and `fetch()`; Express and Fastify use their own `trust proxy` settings.
 */
export type TrustProxy = boolean | readonly string[] | ((address: string) => boolean);

export type Handle = (request: ApiRequest) => Promise<ApiResponse>;

/** `::ffff:127.0.0.1` and `127.0.0.1` are the same address. */
function plainAddress(address: string | undefined): string {
  return (address ?? '').trim();
}

export function trustFunction(trust: TrustProxy | undefined): (address: string) => boolean {
  if (trust === true) {
    return () => true;
  }
  if (trust === undefined || trust === false) {
    return () => false;
  }
  if (typeof trust === 'function') {
    return trust;
  }
  const list = new Set(trust.map((address) => address.toLowerCase()));
  return (address) => {
    const value = address.toLowerCase();
    return list.has(value) || list.has(value.replace(/^::ffff:/, ''));
  };
}

function first(value: string | string[] | undefined | null): string | undefined {
  const text = Array.isArray(value) ? value[0] : value;
  const item = text?.split(',')[0]?.trim();
  return item === '' ? undefined : item;
}

/** The client as seen through trusted proxies. */
export function throughProxies(
  direct: { ip: string; secure: boolean; host: string },
  headers: Record<string, string | string[] | undefined>,
  trusted: (address: string) => boolean,
): { ip: string; secure: boolean; host: string; protocol: 'http' | 'https' } {
  if (!trusted(direct.ip)) {
    return { ...direct, protocol: direct.secure ? 'https' : 'http' };
  }
  const forwardedFor = headers['x-forwarded-for'];
  const chain = (Array.isArray(forwardedFor) ? forwardedFor.join(',') : (forwardedFor ?? ''))
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item !== '');
  let ip = direct.ip;
  for (let i = chain.length - 1; i >= 0; i--) {
    ip = chain[i] as string;
    if (!trusted(ip)) {
      break;
    }
  }
  const proto = first(headers['x-forwarded-proto'])?.toLowerCase();
  const secure = proto === undefined ? direct.secure : proto === 'https';
  const host = first(headers['x-forwarded-host']) ?? direct.host;
  return { ip, secure, host, protocol: secure ? 'https' : 'http' };
}

/** Reads a Node.js request body up to `limit` bytes. */
export function readNodeBody(request: IncomingMessage, limit: number): Promise<Buffer | null> {
  const declared = Number(request.headers['content-length'] ?? Number.NaN);
  if (Number.isFinite(declared) && declared > limit) {
    return Promise.reject(new BodyTooLargeError());
  }
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let failed = false;
    request.on('data', (chunk: Buffer) => {
      if (failed) {
        return;
      }
      size += chunk.length;
      if (size > limit) {
        failed = true;
        chunks.length = 0;
        reject(new BodyTooLargeError());
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => {
      if (!failed) {
        resolve(size === 0 ? null : Buffer.concat(chunks, size));
      }
    });
    request.on('error', (error) => {
      if (!failed) {
        failed = true;
        reject(error);
      }
    });
  });
}

/** Reads a Fetch API body up to `limit` bytes. */
export async function readStreamBody(request: Request, limit: number): Promise<Buffer | null> {
  const declared = Number(request.headers.get('content-length') ?? Number.NaN);
  if (Number.isFinite(declared) && declared > limit) {
    throw new BodyTooLargeError();
  }
  if (request.body === null) {
    return null;
  }
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel().catch(() => undefined);
      throw new BodyTooLargeError();
    }
    chunks.push(value);
  }
  return size === 0 ? null : Buffer.concat(chunks, size);
}

export function writeNodeResponse(response: ServerResponse, answer: ApiResponse): void {
  response.statusCode = answer.status;
  for (const [name, value] of Object.entries(answer.headers)) {
    response.setHeader(name, value);
  }
  response.end(answer.body ?? undefined);
}

/** A body a Node.js framework already read (`express.json()`, `express.raw()`...), if any. */
function consumedBody(request: IncomingMessage): { consumed: boolean; body: unknown } {
  const withBody = request as IncomingMessage & { body?: unknown; _body?: boolean };
  const consumed = withBody._body === true || request.readableEnded;
  return { consumed, body: withBody.body };
}

/** Builds the API request of a Node.js request. */
export function nodeRequest(
  request: IncomingMessage,
  options: {
    url: string;
    ip: string;
    secure: boolean;
    host: string;
    base: string;
    limit: number;
  },
): ApiRequest {
  const [path = '/', query = ''] = options.url.split('?', 2) as [string, string?];
  const api: ApiRequest = {
    method: request.method ?? 'GET',
    path,
    query: new URLSearchParams(query),
    headers: request.headers,
    ip: options.ip,
    secure: options.secure,
    host: options.host,
    base: options.base,
  };
  const { consumed, body } = consumedBody(request);
  if (consumed) {
    if (Buffer.isBuffer(body)) {
      api.readBody = async () => body;
    } else if (typeof body === 'string') {
      api.readBody = async () => Buffer.from(body);
    } else {
      api.parsedBody = body;
    }
  } else {
    api.readBody = () => readNodeBody(request, options.limit);
  }
  return api;
}

export function directNodeClient(request: IncomingMessage): { ip: string; secure: boolean; host: string } {
  return {
    ip: plainAddress(request.socket.remoteAddress),
    secure: (request.socket as TLSSocket).encrypted === true,
    host: request.headers.host ?? '',
  };
}

/** Joins a prefix (`/tarandaly`) and checks that a path is below it; returns the rest. */
export function belowPrefix(prefix: string, pathname: string): string | null {
  if (prefix === '') {
    return pathname === '' ? '/' : pathname;
  }
  if (pathname === prefix) {
    return '/';
  }
  return pathname.startsWith(`${prefix}/`) ? pathname.slice(prefix.length) : null;
}

export function normalizePrefix(prefix: string): string {
  const trimmed = prefix.trim().replace(/\/+$/, '');
  if (trimmed === '') {
    return '';
  }
  return trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
}
