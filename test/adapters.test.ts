import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import Fastify from 'fastify';
import type { Knex } from 'knex';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DataApi } from '../src/index.js';
import { setup } from './support.js';

let knex: Knex;
let api: DataApi;
let token: string;
const servers: Server[] = [];

beforeAll(async () => {
  ({ knex, api, token } = await setup({ maxRequestBytes: 2048 }));
});

afterAll(async () => {
  for (const server of servers) {
    server.close();
  }
  await knex.destroy();
});

async function listen(server: Server): Promise<string> {
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://localhost:${(server.address() as AddressInfo).port}`;
}

const auth = () => ({ authorization: `Bearer ${token}` });

async function exercise(base: string): Promise<void> {
  const discovery = await fetch(`${base}/v1`, { headers: auth() });
  expect(discovery.status).toBe(200);
  expect(((await discovery.json()) as { protocol: string }).protocol).toBe('tarandaly-data-api');

  const created = await fetch(`${base}/v1/tables/customers/records`, {
    method: 'POST',
    headers: { ...auth(), 'content-type': 'application/json' },
    body: JSON.stringify({ data: { name: `Via ${base}` } }),
  });
  expect(created.status).toBe(201);
  const location = created.headers.get('location') as string;
  expect(location.startsWith(`${base}/v1/tables/customers/records/`)).toBe(true);

  const read = await fetch(location, { headers: auth() });
  expect(read.status).toBe(200);
  expect(read.headers.get('etag')).toMatch(/^"[0-9a-f]{20}"$/);

  const filtered = await fetch(
    `${base}/v1/tables/customers/records?${new URLSearchParams({ 'filter[name][contains]': 'via' })}`,
    { headers: auth() },
  );
  expect(((await filtered.json()) as { data: unknown[] }).data.length).toBeGreaterThan(0);

  const tooLarge = await fetch(`${base}/v1/tables/customers/records`, {
    method: 'POST',
    headers: { ...auth(), 'content-type': 'application/json' },
    body: JSON.stringify({ data: { notes: 'x'.repeat(5000) } }),
  });
  expect(tooLarge.status).toBe(413);
  expect(((await tooLarge.json()) as { code: string }).code).toBe('payload_too_large');

  const missing = await fetch(`${base}/v1/nothing`, { headers: auth() });
  expect(missing.status).toBe(404);
  expect(missing.headers.get('content-type')).toBe('application/problem+json');

  const schema = await fetch(`${base}/v1/schema`, { headers: { ...auth(), 'accept-encoding': 'gzip' } });
  expect(schema.headers.get('content-encoding')).toBe('gzip');
  expect(((await schema.json()) as { tables: unknown[] }).tables.length).toBe(4);

  const head = await fetch(`${base}/v1/schema`, { method: 'HEAD', headers: auth() });
  expect(head.status).toBe(200);
}

describe('adapters', () => {
  it('serves the API from Express', async () => {
    const app = express();
    app.use('/tarandaly', api.express());
    app.get('/', (_request, response) => {
      response.send('shop');
    });
    const base = await listen(createServer(app));
    await exercise(`${base}/tarandaly`);
    expect(await (await fetch(base)).text()).toBe('shop');
  });

  it('uses a body Express already parsed', async () => {
    const app = express();
    app.use(express.json());
    app.use('/api/tarandaly', api.express());
    const base = await listen(createServer(app));
    const created = await fetch(`${base}/api/tarandaly/v1/tables/customers/records`, {
      method: 'POST',
      headers: { ...auth(), 'content-type': 'application/json' },
      body: JSON.stringify({ data: { name: 'Parsed by Express' } }),
    });
    expect(created.status).toBe(201);
  });

  it('serves the API from a node:http server', async () => {
    const handler = api.nodeHandler();
    const base = await listen(
      createServer((request, response) =>
        handler(request, response, () => {
          response.end('not the API');
        }),
      ),
    );
    await exercise(`${base}/tarandaly`);
    expect(await (await fetch(`${base}/other`)).text()).toBe('not the API');
  });

  it('serves the API from Fastify', async () => {
    const app = Fastify();
    await app.register(api.fastify(), { prefix: '/tarandaly' });
    app.get('/', async () => 'shop');
    await app.listen({ port: 0, host: '127.0.0.1' });
    try {
      const base = `http://localhost:${(app.server.address() as AddressInfo).port}`;
      await exercise(`${base}/tarandaly`);
      expect(await (await fetch(base)).text()).toBe('shop');
    } finally {
      await app.close();
    }
  });

  it('serves the API from a Fetch handler', async () => {
    const respond = (request: Request) => api.fetch(request, { ip: '127.0.0.1' });
    const answer = await respond(new Request('http://localhost/tarandaly/v1', { headers: auth() }));
    expect(answer.status).toBe(200);
    const created = await respond(
      new Request('http://localhost/tarandaly/v1/tables/customers/records', {
        method: 'POST',
        headers: { ...auth(), 'content-type': 'application/json' },
        body: JSON.stringify({ data: { name: 'Via fetch' } }),
      }),
    );
    expect(created.status).toBe(201);
    const outside = await respond(new Request('http://localhost/elsewhere', { headers: auth() }));
    expect(outside.status).toBe(404);
    // Without the client's address, plain HTTP is not trusted as local.
    const unknown = await api.fetch(new Request('http://localhost/tarandaly/v1', { headers: auth() }));
    expect(unknown.status).toBe(403);
  });

  it('trusts forwarded headers only from trusted proxies', async () => {
    const proxied = await setup({ trustProxy: ['127.0.0.1'] });
    try {
      const request = (headers: Record<string, string>) =>
        proxied.api.fetch(
          new Request('http://localhost/tarandaly/v1', {
            headers: { authorization: `Bearer ${proxied.token}`, ...headers },
          }),
          { ip: '127.0.0.1' },
        );
      // A client far away, through the proxy, over plain HTTP: refused.
      expect((await request({ 'x-forwarded-for': '203.0.113.9', 'x-forwarded-proto': 'http' })).status).toBe(403);
      // The proxy ended TLS.
      const secure = await request({
        'x-forwarded-for': '203.0.113.9',
        'x-forwarded-proto': 'https',
        'x-forwarded-host': 'shop.example.com',
      });
      expect(secure.status).toBe(200);
      const untrusted = await proxied.api.fetch(
        new Request('http://shop.example.com/tarandaly/v1', {
          headers: { authorization: `Bearer ${proxied.token}`, 'x-forwarded-proto': 'https' },
        }),
        { ip: '198.51.100.7' },
      );
      expect(untrusted.status).toBe(403);
    } finally {
      await proxied.knex.destroy();
    }
  });
});
