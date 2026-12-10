#!/usr/bin/env node
/**
 * `tarandaly-data-api`: create the tables, manage tokens, prune the feed and draft resources.
 *
 * It loads `tarandaly.config.js` (or `.mjs`, `.ts`, `.mts`) from the current folder, which exports
 * your API as its default export:
 *
 *     // tarandaly.config.js
 *     export { api as default } from './src/tarandaly.js';
 *
 * Or call `runCli(api)` from a script of your own.
 */
import { existsSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import type { DataApi } from './api.js';
import { draftResource } from './draft.js';

const CONFIG_FILES = ['tarandaly.config.js', 'tarandaly.config.mjs', 'tarandaly.config.ts', 'tarandaly.config.mts'];

const HELP = `Usage: tarandaly-data-api <command> [options]

Commands:
  migrate                         Create the package's tables (tokens, changes, idempotency keys)
  token <name>                    Create a token and show it once
      --abilities <list>          Comma-separated, such as customers:read,orders:write (default: *)
      --tenant <id>               Bind the token to a tenant
      --user <id>                 The user of your application the token acts as
      --days <n>                  Expire the token after n days
  tokens [--all]                  List the tokens (--all includes revoked and expired ones)
  revoke <id>                     Revoke a token at once
  prune                           Remove old changes and idempotency answers
  check                           Show the published tables and fields
  resource <db-table>             Print a resource definition drafted from a database table
      --table <name>              The table's name in the API (default: the database table)

Options:
  --config <file>                 The file that exports your API (default: tarandaly.config.js)
  -h, --help                      Show this help
`;

interface Output {
  log(message: string): void;
  error(message: string): void;
}

function date(value: Date | null): string {
  return value === null ? '-' : `${value.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

/**
 * Runs a command of the CLI with your API. Returns the exit code.
 *
 *     // scripts/tarandaly.ts
 *     import { runCli } from '@tarandaly/data-api';
 *     import { api } from '../src/tarandaly.js';
 *     process.exitCode = await runCli(api);
 */
export async function runCli(
  api: DataApi,
  argv: readonly string[] = process.argv.slice(2),
  output: Output = { log: (m) => console.log(m), error: (m) => console.error(m) },
): Promise<number> {
  const { values, positionals } = parseArgs({
    args: [...argv],
    allowPositionals: true,
    options: {
      abilities: { type: 'string' },
      tenant: { type: 'string' },
      user: { type: 'string' },
      days: { type: 'string' },
      all: { type: 'boolean' },
      table: { type: 'string' },
      config: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  const [command, ...rest] = positionals;
  if (values.help || command === undefined || command === 'help') {
    output.log(HELP);
    return command === undefined && !values.help ? 1 : 0;
  }

  switch (command) {
    case 'migrate': {
      const created = await api.migrate();
      output.log(created.length === 0 ? 'The tables already exist.' : `Created: ${created.join(', ')}.`);
      return 0;
    }
    case 'token': {
      const name = rest.join(' ').trim();
      if (name === '') {
        output.error('Give the token a name, such as the computer it is for: tarandaly-data-api token "Office PC"');
        return 1;
      }
      const days = values.days === undefined ? null : Number(values.days);
      if (days !== null && (!Number.isInteger(days) || days < 1)) {
        output.error('--days must be a positive whole number.');
        return 1;
      }
      const abilities = (values.abilities ?? '*').split(',').map((ability) => ability.trim());
      const { token, plain } = await api.tokens.create(name, abilities, {
        tenant: values.tenant ?? null,
        userId: values.user ?? null,
        expiresAt: days === null ? null : new Date(Date.now() + days * 86_400_000),
      });
      output.log(`Token #${token.id} "${token.name}" (${token.abilities.join(', ')})`);
      output.log('');
      output.log(`  ${plain}`);
      output.log('');
      output.log('Copy it now: it is shown only once. In Tarandaly, open Connections, press Connect a');
      output.log('database and choose Web app. Paste the address of your API (where it is mounted, such as');
      output.log('https://your-app.example/tarandaly) and this token, press Test connection, then save.');
      output.log('Bring each table in with Import a table...');
      return 0;
    }
    case 'tokens': {
      const tokens = await api.tokens.list({ all: values.all === true });
      if (tokens.length === 0) {
        output.log('No tokens.');
        return 0;
      }
      for (const token of tokens) {
        const state =
          token.revokedAt !== null
            ? 'revoked'
            : token.expiresAt !== null && token.expiresAt < new Date()
              ? 'expired'
              : 'active';
        output.log(
          `#${token.id}  ${token.name}  [${token.abilities.join(', ')}]  ${state}` +
            `  last used: ${date(token.lastUsedAt)}  expires: ${date(token.expiresAt)}` +
            (token.tenant !== null ? `  tenant: ${token.tenant}` : '') +
            (token.userId !== null ? `  user: ${token.userId}` : ''),
        );
      }
      return 0;
    }
    case 'revoke': {
      const id = Number(rest[0]);
      if (!Number.isSafeInteger(id) || id < 1) {
        output.error('Give the number of the token to revoke (see: tarandaly-data-api tokens).');
        return 1;
      }
      if (!(await api.tokens.revoke(id))) {
        output.error(`There is no token #${id}.`);
        return 1;
      }
      output.log(`Token #${id} is revoked.`);
      return 0;
    }
    case 'prune': {
      const removed = await api.prune();
      output.log(`Removed ${removed.changes} changes and ${removed.idempotencyKeys} idempotency answers.`);
      return 0;
    }
    case 'check': {
      for (const resource of api.resources) {
        output.log(
          `${resource.table}  (${resource.dbTable}, key ${resource.keyName}: ${resource.keyType}, ${resource.actions.join('/')})`,
        );
        for (const field of resource.fields) {
          const flags = [
            field.isRequired ? 'required' : null,
            field.isReadOnly ? 'read-only' : null,
            field.isUnique ? 'unique' : null,
            field.kind === 'relation' ? `-> ${field.relatedTable}` : null,
          ].filter((flag) => flag !== null);
          output.log(`  ${field.name}: ${field.kind}${flags.length > 0 ? `  (${flags.join(', ')})` : ''}`);
        }
      }
      return 0;
    }
    case 'resource': {
      const dbTable = rest[0];
      if (dbTable === undefined) {
        output.error('Give the database table: tarandaly-data-api resource customers');
        return 1;
      }
      output.log(await draftResource(api.registry.knex, dbTable, values.table ?? undefined));
      return 0;
    }
    default:
      output.error(`Unknown command "${command}".\n`);
      output.log(HELP);
      return 1;
  }
}

async function loadApi(configOption: string | undefined): Promise<DataApi> {
  const candidates = configOption !== undefined ? [configOption] : CONFIG_FILES;
  const file = candidates.map((name) => resolve(process.cwd(), name)).find((path) => existsSync(path));
  if (file === undefined) {
    throw new Error(
      configOption !== undefined
        ? `The config file ${configOption} does not exist.`
        : 'No tarandaly.config.js here. Create one that exports your API: export { api as default } from "./src/tarandaly.js";',
    );
  }
  const module = (await import(pathToFileURL(file).href)) as { default?: unknown; api?: unknown };
  const api = module.default ?? module.api;
  if (api === null || typeof api !== 'object' || typeof (api as DataApi).migrate !== 'function') {
    throw new Error(`${file} must export your API (the result of createDataApi) as its default export.`);
  }
  return api as DataApi;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const configIndex = argv.findIndex((arg) => arg === '--config' || arg.startsWith('--config='));
  const configOption =
    configIndex === -1
      ? undefined
      : argv[configIndex]?.includes('=')
        ? argv[configIndex]?.split('=', 2)[1]
        : argv[configIndex + 1];
  if (argv.length === 0 || argv.includes('--help') || argv.includes('-h') || argv[0] === 'help') {
    console.log(HELP);
    return;
  }
  const api = await loadApi(configOption);
  try {
    process.exitCode = await runCli(api, argv);
  } finally {
    await api.registry.knex.destroy();
  }
}

/** Run as a program (directly, or through the `tarandaly-data-api` link npm makes). */
function invoked(): boolean {
  const script = process.argv[1];
  if (script === undefined) {
    return false;
  }
  try {
    return import.meta.url === pathToFileURL(realpathSync(script)).href;
  } catch {
    return false;
  }
}

if (invoked()) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
