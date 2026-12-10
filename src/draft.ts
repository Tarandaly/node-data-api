import type { Knex } from 'knex';
import { TABLE_NAME_PATTERN } from './resource.js';

interface ColumnInfo {
  type: string;
  maxLength: number | string | null;
  nullable: boolean;
  defaultValue: unknown;
}

/** A table name from a key column's name (`country_id` -> `countries`). */
function plural(word: string): string {
  if (/[^aeiou]y$/.test(word)) {
    return `${word.slice(0, -1)}ies`;
  }
  return /(s|x|z|ch|sh)$/.test(word) ? `${word}es` : `${word}s`;
}

/** The builder call of a column, guessed from its type and name. */
function builder(name: string, column: ColumnInfo): { call: string; kind: string } {
  const type = column.type.toLowerCase();
  const max = Number(column.maxLength);
  const quoted = `'${name}'`;
  if (name.endsWith('_id')) {
    const target = plural(name.slice(0, -3));
    return {
      call: `field.belongsTo(${quoted}, '${target}' /* the related table's name in the API */)`,
      kind: 'relation',
    };
  }
  if (/^(tinyint\(1\)|bool|boolean|bit)$/.test(type) || (type === 'tinyint' && max === 1)) {
    return { call: `field.boolean(${quoted})`, kind: 'boolean' };
  }
  if (/int|serial/.test(type)) {
    return { call: `field.integer(${quoted})`, kind: 'integer' };
  }
  if (/decimal|numeric|money/.test(type)) {
    return { call: `field.decimal(${quoted}, 2)`, kind: 'decimal' };
  }
  if (/real|double|float/.test(type)) {
    return { call: `field.decimal(${quoted}, 4)`, kind: 'decimal' };
  }
  if (/^date$/.test(type)) {
    return { call: `field.date(${quoted})`, kind: 'date' };
  }
  if (/datetime|timestamp/.test(type)) {
    return { call: `field.dateTime(${quoted})`, kind: 'date_time' };
  }
  if (/^time/.test(type)) {
    return { call: `field.time(${quoted})`, kind: 'time' };
  }
  if (/json/.test(type)) {
    return { call: `field.json(${quoted})`, kind: 'json' };
  }
  if (/text|clob/.test(type) && !(max > 0 && max <= 255)) {
    return { call: `field.longText(${quoted})`, kind: 'long_text' };
  }
  if (/mail/.test(name)) {
    return { call: `field.email(${quoted})`, kind: 'email' };
  }
  if (/url|website|link/.test(name)) {
    return { call: `field.url(${quoted})`, kind: 'url' };
  }
  if (/phone|mobile|fax/.test(name)) {
    return { call: `field.phone(${quoted})`, kind: 'phone' };
  }
  if (/colou?r/.test(name)) {
    return { call: `field.color(${quoted})`, kind: 'color' };
  }
  return { call: `field.text(${quoted})`, kind: 'text' };
}

function camel(name: string): string {
  return name.replace(/_([a-z0-9])/g, (_match, letter: string) => letter.toUpperCase());
}

/**
 * Drafts a resource definition from a table of the database, to copy into your code and adjust:
 * which fields to publish (an allowlist), their labels, rules and options.
 */
export async function draftResource(knex: Knex, dbTable: string, apiTable?: string): Promise<string> {
  if (!(await knex.schema.hasTable(dbTable))) {
    throw new Error(`The database has no table "${dbTable}".`);
  }
  const columns = (await knex(dbTable).columnInfo()) as unknown as Record<string, ColumnInfo>;
  const table = apiTable ?? dbTable.toLowerCase().replace(/[^a-z0-9_]/g, '_');
  if (!TABLE_NAME_PATTERN.test(table)) {
    throw new Error(`"${table}" cannot be a table name in the API: give one with --table.`);
  }
  const key = Object.hasOwn(columns, 'id') ? 'id' : (Object.keys(columns)[0] ?? 'id');
  const keyInfo = columns[key];
  const keyType =
    keyInfo !== undefined && /int|serial/.test(keyInfo.type.toLowerCase())
      ? 'integer'
      : /uuid|uniqueidentifier|char\(36\)/.test(keyInfo?.type.toLowerCase() ?? '')
        ? 'uuid'
        : 'string';
  const lines: string[] = [];
  let title: string | null = null;
  const timestamps: string[] = [];
  for (const [name, column] of Object.entries(columns)) {
    if (name === key || name === 'deleted_at' || /password|secret|token|remember/.test(name)) {
      continue;
    }
    const { call, kind } = builder(name, column);
    const modifiers: string[] = [];
    if (name === 'created_at' || name === 'updated_at') {
      modifiers.push('readOnly()', `role('${name}')`, 'sortable()');
      timestamps.push(name);
    } else {
      if (!column.nullable && (column.defaultValue === null || column.defaultValue === undefined)) {
        modifiers.push('required()');
      }
      const max = Number(column.maxLength);
      if ((kind === 'text' || kind === 'email' || kind === 'phone' || kind === 'url') && max > 0) {
        modifiers.push(`max(${max})`);
      }
      if (kind === 'text' || kind === 'email') {
        modifiers.push('searchable()');
      }
      if (kind !== 'json' && kind !== 'long_text') {
        modifiers.push('sortable()', 'filterable()');
      }
    }
    if (title === null && kind === 'text' && /name|title|label|code/.test(name)) {
      title = name;
    }
    lines.push(`    ${call}${modifiers.map((modifier) => `.${modifier}`).join('')},`);
  }
  const options = [
    `  table: '${table}',`,
    table !== dbTable ? `  dbTable: '${dbTable}',` : null,
    key !== 'id' ? `  key: '${key}',` : null,
    keyType !== 'integer' ? `  keyType: '${keyType}',` : null,
    title !== null ? `  title: '${title}',` : null,
    timestamps.length > 0 ? '  timestamps: true,' : null,
    Object.hasOwn(columns, 'deleted_at') ? '  softDeletes: true,' : null,
  ].filter((line) => line !== null);
  return [
    "import { defineResource, field } from '@tarandaly/data-api';",
    '',
    '// Drafted from the database: publish only what Tarandaly users should see, then check labels,',
    '// rules, options and relations.',
    `export const ${camel(table)} = defineResource({`,
    ...options,
    '  fields: [',
    ...lines,
    '  ],',
    '});',
    '',
  ].join('\n');
}
