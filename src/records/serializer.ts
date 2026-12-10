import { createHash } from 'node:crypto';
import type { Row } from '../field.js';
import type { Registry } from '../registry.js';
import type { Resource } from '../resource.js';
import { wireKey } from './keys.js';
import { toWire } from './values.js';

/** A record as the API sends it: the key, `_version` and the published fields. */
export type WireRecord = Record<string, unknown>;

/**
 * Builds the records the API sends. `_version` is a hash of the key and every published value, so
 * it changes whenever a value a client can see changes, whoever changed it (also outside the API):
 * a strong validator.
 */
export class Serializer {
  constructor(private readonly registry: Registry) {}

  record(resource: Resource, row: Row, only: readonly string[] | null = null): WireRecord {
    const key = this.key(resource, row);
    const values = this.values(resource, row);
    const out: WireRecord = { [resource.keyName]: key, _version: hash(key, values) };
    for (const [name, value] of Object.entries(values)) {
      if (only === null || only.includes(name)) {
        out[name] = value;
      }
    }
    return out;
  }

  key(resource: Resource, row: Row): string | number {
    return wireKey(resource.keyType, row[resource.keyName]);
  }

  version(resource: Resource, row: Row): string {
    return hash(this.key(resource, row), this.values(resource, row));
  }

  /** Every published value, by field name. */
  values(resource: Resource, row: Row): Record<string, unknown> {
    const values: Record<string, unknown> = {};
    for (const field of resource.fields) {
      const integerKeys =
        field.kind !== 'relation' || (this.registry.related(field)?.keyType ?? 'integer') === 'integer';
      values[field.name] = toWire(field, field.read(row), integerKeys);
    }
    return values;
  }
}

function hash(key: string | number, values: Record<string, unknown>): string {
  return createHash('sha256')
    .update(JSON.stringify([key, values]))
    .digest('hex')
    .slice(0, 20);
}
