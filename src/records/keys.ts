import type { KeyType } from '../resource.js';

const UUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/** Keys in addresses (`/records/{id}`) are URL-safe. */
const ADDRESS = /^[A-Za-z0-9._~:@-]{1,255}$/;

const INT64_MIN = -(2n ** 63n);
const INT64_MAX = 2n ** 63n - 1n;

/**
 * Checks a key sent by a client against the key type of its table before the key reaches a
 * query. A key of the wrong shape matches nothing on SQLite and MySQL, but PostgreSQL refuses the
 * whole query: the request must get a problem (404, 422) instead of a server error.
 */
export function keyFits(type: KeyType, key: unknown): boolean {
  switch (type) {
    case 'integer':
      if (typeof key === 'number') {
        return Number.isSafeInteger(key);
      }
      if (typeof key === 'string' && /^-?\d{1,19}$/.test(key)) {
        const value = BigInt(key);
        return value >= INT64_MIN && value <= INT64_MAX;
      }
      return false;
    case 'uuid':
      return typeof key === 'string' && UUID.test(key);
    default:
      return typeof key === 'string' && key !== '' && Buffer.byteLength(key) <= 255;
  }
}

/** The key, taken from an address, can name a record of this type. */
export function addressKeyFits(type: KeyType, key: string): boolean {
  return keyFits(type, key) && (type !== 'string' || ADDRESS.test(key));
}

/** A key as the API sends it: a number for integer keys (text past 2^53), text otherwise. */
export function wireKey(type: KeyType, raw: unknown): string | number {
  if (type === 'integer') {
    if (typeof raw === 'number') {
      return raw;
    }
    const text = String(raw);
    if (/^-?\d+$/.test(text)) {
      const value = Number(text);
      return Number.isSafeInteger(value) ? value : text;
    }
    return text;
  }
  return String(raw);
}
