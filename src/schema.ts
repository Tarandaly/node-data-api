import { createHash } from 'node:crypto';
import type { Context } from './context.js';
import type { Field } from './field.js';
import type { Registry } from './registry.js';
import type { Resource } from './resource.js';

export const PROTOCOL = 'tarandaly-data-api';
export const PROTOCOL_VERSION = '1.0';
export const SOFTWARE = '@tarandaly/data-api';

/** The field as the schema describes it. */
export function fieldSchema(field: Field, relatedTable: string | null): Record<string, unknown> {
  const schema: Record<string, unknown> = {
    name: field.name,
    label: field.labelText,
    kind: field.kind,
    required: field.isRequired,
    nullable: field.isNullable,
    read_only: field.isReadOnly,
  };
  if (field.descriptionText !== undefined) {
    schema.description = field.descriptionText;
  }
  if (field.isUnique) {
    schema.unique = true;
  }
  if (field.hasDefault) {
    schema.default = field.defaultValue ?? null;
  }
  if (field.maxLength !== undefined) {
    schema.max_length = field.maxLength;
  }
  if (field.minValue !== undefined) {
    schema.min = field.minValue;
  }
  if (field.maxValue !== undefined) {
    schema.max = field.maxValue;
  }
  if (field.kind === 'decimal' && field.scaleDigits !== undefined) {
    schema.scale = field.scaleDigits;
  }
  if (field.kind === 'long_text') {
    schema.format = field.textFormat;
  }
  if (field.kind === 'select' || field.kind === 'multi_select') {
    schema.options = field.optionList.map((option) => ({ ...option }));
  }
  if (field.kind === 'relation' && relatedTable !== null) {
    schema.relation = { table: relatedTable, type: 'belongs_to' };
  }
  if (field.roleName !== undefined) {
    schema.role = field.roleName;
  }
  schema.sortable = field.isSortable;
  schema.searchable = field.isSearchable;
  schema.filterable = field.filterOperators;
  return schema;
}

/** Builds the schema a context sees: only the tables it can read, with its abilities. */
export class SchemaBuilder {
  constructor(private readonly registry: Registry) {}

  async build(context: Context): Promise<{ version: string; tables: Record<string, unknown>[] }> {
    const tables: Record<string, unknown>[] = [];
    for (const resource of await this.registry.readable(context)) {
      tables.push(await this.#table(resource, context));
    }
    const version = createHash('sha256').update(JSON.stringify(tables)).digest('hex').slice(0, 20);
    return { version, tables };
  }

  async #table(resource: Resource, context: Context): Promise<Record<string, unknown>> {
    const fields: Record<string, unknown>[] = [];
    let search = false;
    for (const field of resource.fields) {
      fields.push(await this.#field(field, context));
      search ||= field.isSearchable;
    }
    const table: Record<string, unknown> = { name: resource.table, label: resource.label };
    if (resource.description !== undefined) {
      table.description = resource.description;
    }
    table.key = { name: resource.keyName, type: resource.keyType };
    if (resource.title !== undefined) {
      table.title = resource.title;
    }
    table.search = search;
    table.abilities = { ...(await this.registry.abilities(resource, context)) };
    table.fields = fields;
    return table;
  }

  async #field(field: Field, context: Context): Promise<Record<string, unknown>> {
    if (field.kind !== 'relation') {
      return fieldSchema(field, null);
    }
    const related = this.registry.related(field);
    if (related !== undefined && (await this.registry.abilities(related, context)).read) {
      return fieldSchema(field, related.table);
    }
    // The token cannot read the related table: the field shows the key only, read-only, and does
    // not name the table.
    const schema = fieldSchema(field, null);
    schema.kind = related?.keyType === 'integer' ? 'integer' : 'text';
    schema.read_only = true;
    return schema;
  }
}
