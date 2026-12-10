import type { Dialect } from '../db.js';
import type { Field } from '../field.js';

/**
 * Converts values between the database and the wire format of each field kind (section 7 of the
 * specification): dates as `YYYY-MM-DD`, instants in UTC, decimals as text...
 */

const pad = (n: number, width = 2) => String(n).padStart(width, '0');

/** A date and time without an offset (`2026-12-06 10:15:00`): taken as UTC. */
const NAIVE_DATE_TIME = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?$/;

/** An instant as the API sends it: `2026-12-06T10:15:00Z`. */
export function formatInstant(date: Date): string {
  return `${date.toISOString().slice(0, 19)}Z`;
}

/** Reads an instant from what a database or a client gives; null when it is not one. */
export function parseInstant(raw: unknown): Date | null {
  if (raw instanceof Date) {
    return Number.isNaN(raw.getTime()) ? null : raw;
  }
  if (typeof raw === 'number' || typeof raw === 'bigint') {
    const date = new Date(Number(raw));
    return Number.isNaN(date.getTime()) ? null : date;
  }
  if (typeof raw !== 'string') {
    return null;
  }
  const text = raw.trim();
  const naive = NAIVE_DATE_TIME.exec(text);
  if (naive !== null) {
    const [, y, mo, d, h, mi, s = '0', fraction = '0'] = naive;
    const ms = Number(fraction.padEnd(3, '0').slice(0, 3));
    const date = new Date(Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s), ms));
    return Number.isNaN(date.getTime()) ? null : date;
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) {
    return new Date(`${text}T00:00:00Z`);
  }
  // RFC 3339 with an offset (`Z`, `+02:00`, `+0200`).
  if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:?\d{2})$/i.test(text)) {
    const normalized = text.replace(' ', 'T').replace(/([+-]\d{2})(\d{2})$/, '$1:$2');
    const date = new Date(normalized);
    return Number.isNaN(date.getTime()) ? null : date;
  }
  return null;
}

/** A calendar day (`YYYY-MM-DD`) from what a database gives. */
function day(raw: unknown): string | null {
  if (raw instanceof Date) {
    if (Number.isNaN(raw.getTime())) {
      return null;
    }
    // SQL Server gives DATE values at UTC midnight; PostgreSQL and MySQL at local midnight.
    if (raw.getTime() % 86_400_000 === 0) {
      return raw.toISOString().slice(0, 10);
    }
    return `${pad(raw.getFullYear(), 4)}-${pad(raw.getMonth() + 1)}-${pad(raw.getDate())}`;
  }
  if (typeof raw === 'number') {
    return new Date(raw).toISOString().slice(0, 10);
  }
  const text = String(raw);
  return /^\d{4}-\d{2}-\d{2}/.test(text) ? text.slice(0, 10) : null;
}

/** A time of day (`HH:MM:SS`). */
export function timeOfDay(raw: unknown): string | null {
  if (raw instanceof Date) {
    // SQL Server gives TIME values as dates on 1970-01-01 (UTC).
    return `${pad(raw.getUTCHours())}:${pad(raw.getUTCMinutes())}:${pad(raw.getUTCSeconds())}`;
  }
  const match = /^(\d{2}):(\d{2})(?::(\d{2}))?/.exec(String(raw));
  return match === null ? null : `${match[1]}:${match[2]}:${match[3] ?? '00'}`;
}

function decimal(raw: unknown, scale: number | undefined): string | null {
  const text =
    typeof raw === 'string' ? raw.trim() : typeof raw === 'number' || typeof raw === 'bigint' ? String(raw) : '';
  if (text === '' || !Number.isFinite(Number(text))) {
    return null;
  }
  if (scale === undefined) {
    return text;
  }
  const match = /^(-?\d+)(?:\.(\d*))?$/.exec(text);
  if (match !== null) {
    const [, whole = '0', decimals = ''] = match;
    if (decimals.length <= scale) {
      return scale === 0 ? whole : `${whole}.${decimals.padEnd(scale, '0')}`;
    }
  }
  return Number(text).toFixed(scale);
}

function list(raw: unknown): string[] {
  let value: unknown = raw;
  if (typeof raw === 'string') {
    try {
      value = JSON.parse(raw);
    } catch {
      value = raw === '' ? [] : raw.split(',');
    }
  }
  if (!Array.isArray(value)) {
    return [];
  }
  return value
    .filter((item) => typeof item === 'string' || typeof item === 'number' || typeof item === 'boolean')
    .map(String);
}

function json(raw: unknown): unknown {
  if (Buffer.isBuffer(raw)) {
    return json(raw.toString('utf8'));
  }
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw);
    } catch {
      return raw;
    }
  }
  return raw;
}

function text(raw: unknown): string | null {
  if (typeof raw === 'string') {
    return raw;
  }
  if (typeof raw === 'number' || typeof raw === 'boolean' || typeof raw === 'bigint') {
    return String(raw);
  }
  if (Buffer.isBuffer(raw)) {
    return raw.toString('utf8');
  }
  if (raw instanceof Date) {
    return formatInstant(raw);
  }
  return JSON.stringify(raw) ?? null;
}

function bool(raw: unknown): boolean {
  if (typeof raw === 'string') {
    return ['1', 't', 'true', 'y', 'yes', 'on'].includes(raw.trim().toLowerCase());
  }
  if (Buffer.isBuffer(raw)) {
    return raw.some((byte) => byte !== 0);
  }
  return Boolean(raw);
}

function relationKey(raw: unknown, integerKeys: boolean): string | number | null {
  if (typeof raw === 'number') {
    return raw;
  }
  const value = String(raw);
  if (value === '') {
    return null;
  }
  if (integerKeys && /^-?\d+$/.test(value)) {
    const number = Number(value);
    return Number.isSafeInteger(number) ? number : value;
  }
  return value;
}

/** The value of a column as the API sends it. */
export function toWire(field: Field, raw: unknown, integerKeys = true): unknown {
  if (raw === null || raw === undefined) {
    return field.kind === 'multi_select' ? [] : null;
  }
  switch (field.kind) {
    case 'text':
    case 'long_text':
    case 'email':
    case 'url':
    case 'phone':
    case 'color':
    case 'select':
      return text(raw);
    case 'integer': {
      const number = typeof raw === 'bigint' ? Number(raw) : Number(raw);
      return Number.isFinite(number) && raw !== '' ? Math.trunc(number) : null;
    }
    case 'decimal':
      return decimal(raw, field.scaleDigits);
    case 'boolean':
      return bool(raw);
    case 'date':
      return day(raw);
    case 'date_time': {
      const date = parseInstant(raw);
      return date === null ? null : formatInstant(date);
    }
    case 'time':
      return timeOfDay(raw);
    case 'multi_select':
      return list(raw);
    case 'json':
      return json(raw);
    case 'relation':
      return relationKey(raw, integerKeys);
  }
}

/** An instant as the database stores it (SQLite: UTC text, as its CURRENT_TIMESTAMP). */
export function instantToDb(date: Date, dialect: Dialect): Date | string {
  if (dialect === 'sqlite') {
    return `${date.toISOString().slice(0, 10)} ${date.toISOString().slice(11, 19)}`;
  }
  return date;
}

/**
 * Dates that hooks put in a row (`row.paid_at = new Date()`), as the database stores them. Only
 * SQLite needs it: it has no date type, and Knex would bind a Date there as a number of
 * milliseconds, which sorts and compares apart from the texts the API writes.
 */
export function hookDatesToDb(row: Record<string, unknown>, fields: readonly Field[], dialect: Dialect): void {
  if (dialect !== 'sqlite') {
    return;
  }
  for (const [column, value] of Object.entries(row)) {
    if (value instanceof Date && !Number.isNaN(value.getTime())) {
      const kind = fields.find((field) => field.columnName === column)?.kind;
      row[column] = kind === 'date' ? value.toISOString().slice(0, 10) : instantToDb(value, dialect);
    }
  }
}

/** A validated wire value as the database stores it. */
export function toDb(field: Field, value: unknown, dialect: Dialect): unknown {
  if (value === null || value === undefined) {
    return null;
  }
  switch (field.kind) {
    case 'integer':
      return typeof value === 'string' ? Number(value) : value;
    case 'decimal':
      return typeof value === 'string' ? value.trim() : String(value);
    case 'boolean':
      return value === true || value === 1 || value === '1' || value === 'true';
    case 'date':
      return String(value).slice(0, 10);
    case 'date_time': {
      const date = parseInstant(value);
      return date === null ? null : instantToDb(date, dialect);
    }
    case 'time':
      return timeOfDay(value);
    case 'multi_select':
    case 'json':
      return JSON.stringify(value);
    case 'relation':
      return value;
    default:
      return typeof value === 'string' ? value : String(value);
  }
}
