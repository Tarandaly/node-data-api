import type { Knex } from 'knex';
import type { Context } from '../context.js';
import type { Field, Row } from '../field.js';
import { formatMessage } from '../messages.js';
import { ProblemError, type ValidationErrors } from '../problem.js';
import type { Registry } from '../registry.js';
import type { Resource } from '../resource.js';
import { keyFits } from './keys.js';
import { parseInstant, toDb } from './values.js';

const SAFE_INTEGER = Number.MAX_SAFE_INTEGER;

const COLOR = /^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/;
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DATE_TIME = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:?\d{2})?$/i;
const TIME = /^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/;
const DECIMAL = /^[+-]?(\d+(\.\d*)?|\.\d+)$/;
// The address syntax of the HTML standard (input type=email).
const EMAIL =
  /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/;

/** Default longest texts, by kind. */
const DEFAULT_MAX_LENGTH: Partial<Record<Field['kind'], number>> = {
  text: 255,
  phone: 50,
  long_text: 65535,
  email: 255,
  url: 2048,
};

/** A failed check of one value. */
class Refused {
  constructor(readonly message: string) {}
}

function isValidDay(text: string): boolean {
  const match = DATE.exec(text);
  if (match === null) {
    return false;
  }
  const [y, m, d] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
}

function characters(text: string): number {
  let count = 0;
  for (const _ of text) {
    count++;
  }
  return count;
}

/** Digits after the decimal point of a valid decimal. */
function decimals(value: string | number): number {
  let text = typeof value === 'number' ? String(value) : value;
  if (/e/i.test(text)) {
    text = Number(text).toFixed(20).replace(/0+$/, '');
  }
  const dot = text.indexOf('.');
  return dot === -1 ? 0 : text.length - dot - 1;
}

/**
 * Validates written values: only published, writable fields are accepted (the allowlist), each
 * value is checked for its kind and limits, then the field's own checks and the resource's rules
 * run.
 */
export class Validator {
  constructor(private readonly registry: Registry) {}

  /**
   * @returns the validated values of writable fields only, by field name, in the form of the wire
   *   (numbers, booleans, `YYYY-MM-DD` texts...).
   */
  async validate(
    resource: Resource,
    data: Record<string, unknown>,
    context: Context,
    row: Row | null,
    db: Knex | Knex.Transaction,
  ): Promise<Record<string, unknown>> {
    const messages = this.registry.settings.messages;
    const creating = row === null;
    const errors: ValidationErrors = {};
    const add = (name: string, message: string) => {
      const list = errors[name] ?? [];
      if (!list.includes(message)) {
        list.push(message);
      }
      errors[name] = list;
    };

    for (const name of Object.keys(data)) {
      if (name === resource.keyName || name === '_version') {
        add(name, messages.serverOwned);
        continue;
      }
      const field = resource.field(name);
      if (field === undefined) {
        add(name, messages.unknownField);
      } else if (!(await this.registry.writable(field, context))) {
        add(name, messages.readOnly);
      }
    }
    if (Object.keys(errors).length > 0) {
      throw ProblemError.validation(errors);
    }

    const values: Record<string, unknown> = {};
    for (const field of resource.fields) {
      if (!(await this.registry.writable(field, context))) {
        continue;
      }
      const given = Object.hasOwn(data, field.name);
      if (!given) {
        if (creating && field.isRequired && !field.hasDefault) {
          add(field.name, this.#message(field, messages.required));
        }
        continue;
      }
      try {
        values[field.name] = await this.#check(resource, field, data[field.name], context, row, db);
      } catch (error) {
        if (error instanceof Refused) {
          add(field.name, error.message);
          continue;
        }
        throw error;
      }
    }
    if (Object.keys(errors).length > 0) {
      throw ProblemError.validation(errors);
    }

    // The field's own checks, once every value has the right kind.
    for (const field of resource.fields) {
      if (!Object.hasOwn(values, field.name)) {
        continue;
      }
      for (const check of field.checks) {
        const result = await check(values[field.name], { context, row, creating, values });
        for (const message of [result].flat()) {
          if (typeof message === 'string' && message !== '') {
            add(field.name, message);
          }
        }
        if (errors[field.name] !== undefined) {
          break;
        }
      }
    }
    if (Object.keys(errors).length > 0) {
      throw ProblemError.validation(errors);
    }

    // The resource's rules about several fields.
    const extra = await resource.hooks.validate?.({ context, values, row, db });
    if (extra) {
      for (const [name, list] of Object.entries(extra)) {
        for (const message of [list].flat()) {
          if (typeof message === 'string' && message !== '') {
            add(name, message);
          }
        }
      }
    }
    if (Object.keys(errors).length > 0) {
      throw ProblemError.validation(errors);
    }
    return values;
  }

  #message(field: Field, template: string, values: Record<string, string | number> = {}): string {
    return formatMessage(template, { attribute: field.labelText.toLowerCase(), ...values });
  }

  /** Checks one given value; returns it in the form of the wire, or throws Refused. */
  async #check(
    resource: Resource,
    field: Field,
    raw: unknown,
    context: Context,
    row: Row | null,
    db: Knex | Knex.Transaction,
  ): Promise<unknown> {
    const messages = this.registry.settings.messages;
    const refuse = (template: string, values: Record<string, string | number> = {}) =>
      new Refused(this.#message(field, template, values));

    let value = raw;
    const textual =
      field.kind === 'text' ||
      field.kind === 'long_text' ||
      field.kind === 'email' ||
      field.kind === 'url' ||
      field.kind === 'phone';
    // An empty text means "no value" for kinds that are not texts.
    if (value === '' && !textual && field.kind !== 'json') {
      value = null;
    }
    const empty =
      value === null ||
      (typeof value === 'string' && value.trim() === '') ||
      (Array.isArray(value) && value.length === 0);
    if (field.isRequired && empty) {
      throw refuse(messages.required);
    }
    if (value === null) {
      if (field.kind === 'multi_select' && field.isNullable) {
        return [];
      }
      if (field.isNullable) {
        return null;
      }
      throw refuse(messages.notNull);
    }

    let out: unknown;
    switch (field.kind) {
      case 'text':
      case 'long_text':
      case 'phone':
      case 'email':
      case 'url': {
        if (typeof value !== 'string') {
          throw refuse(messages.text);
        }
        const max = field.maxLength ?? DEFAULT_MAX_LENGTH[field.kind] ?? 255;
        if (characters(value) > max) {
          throw refuse(messages.maxLength, { max });
        }
        if (field.kind === 'email' && !EMAIL.test(value)) {
          throw refuse(messages.email);
        }
        if (field.kind === 'url' && !isWebAddress(value)) {
          throw refuse(messages.url);
        }
        out = value;
        break;
      }
      case 'color':
        if (typeof value !== 'string' || !COLOR.test(value)) {
          throw refuse(messages.color);
        }
        out = value;
        break;
      case 'integer': {
        const number = integer(value);
        if (number === null) {
          throw refuse(messages.integer);
        }
        const min = field.minValue ?? -SAFE_INTEGER;
        const max = field.maxValue ?? SAFE_INTEGER;
        if (number < min) {
          throw refuse(messages.min, { min });
        }
        if (number > max) {
          throw refuse(messages.max, { max });
        }
        out = number;
        break;
      }
      case 'decimal': {
        const text =
          typeof value === 'number' && Number.isFinite(value)
            ? String(value)
            : typeof value === 'string' && DECIMAL.test(value.trim())
              ? value.trim().replace(/^\+/, '')
              : null;
        if (text === null) {
          throw refuse(messages.number);
        }
        const scale = field.scaleDigits;
        if (scale !== undefined && decimals(text) > scale) {
          throw refuse(messages.scale, { scale });
        }
        const number = Number(text);
        if (field.minValue !== undefined && number < field.minValue) {
          throw refuse(messages.min, { min: field.minValue });
        }
        if (field.maxValue !== undefined && number > field.maxValue) {
          throw refuse(messages.max, { max: field.maxValue });
        }
        out = /e/i.test(text) ? Number(text).toFixed(Math.min(20, decimals(text))) : text;
        break;
      }
      case 'boolean':
        if (value === true || value === 1 || value === '1') {
          out = true;
        } else if (value === false || value === 0 || value === '0') {
          out = false;
        } else {
          throw refuse(messages.boolean);
        }
        break;
      case 'date':
        if (typeof value !== 'string' || !isValidDay(value)) {
          throw refuse(messages.date);
        }
        out = value;
        break;
      case 'date_time':
        if (
          typeof value !== 'string' ||
          !DATE_TIME.test(value) ||
          !isValidDay(value.slice(0, 10)) ||
          parseInstant(value) === null
        ) {
          throw refuse(messages.dateTime);
        }
        out = value;
        break;
      case 'time':
        if (typeof value !== 'string' || !TIME.test(value)) {
          throw refuse(messages.time);
        }
        out = value.length === 5 ? `${value}:00` : value;
        break;
      case 'select':
        if (typeof value !== 'string' || !field.optionValues.includes(value)) {
          throw refuse(messages.option);
        }
        out = value;
        break;
      case 'multi_select': {
        if (!Array.isArray(value)) {
          throw refuse(messages.options);
        }
        const max = Math.max(1, field.optionList.length);
        if (value.length > max) {
          throw refuse(messages.tooManyOptions, { max });
        }
        const allowed = field.optionValues;
        if (value.some((item) => typeof item !== 'string' || !allowed.includes(item))) {
          throw refuse(messages.option);
        }
        out = [...value];
        break;
      }
      case 'json':
        out = value;
        break;
      case 'relation':
        out = await this.#relation(field, value, context, db, refuse);
        break;
    }

    if (field.isUnique && field.isColumn && out !== null) {
      const query = db(resource.dbTable).where(field.columnName, toDb(field, out, this.registry.dialect) as Knex.Value);
      if (row !== null) {
        query.whereNot(resource.keyName, row[resource.keyName] as Knex.Value);
      }
      if ((await query.first(resource.keyName)) !== undefined) {
        throw refuse(messages.unique);
      }
    }
    return out;
  }

  /** The related record must exist and be visible with the token (its scope applies). */
  async #relation(
    field: Field,
    value: unknown,
    context: Context,
    db: Knex | Knex.Transaction,
    refuse: (template: string) => Refused,
  ): Promise<unknown> {
    const messages = this.registry.settings.messages;
    const related = this.registry.related(field);
    if (related === undefined) {
      throw refuse(messages.readOnly);
    }
    let key: unknown = value;
    if (related.keyType === 'integer') {
      key = integer(value);
      if (key === null) {
        throw refuse(messages.integer);
      }
    } else if (typeof value !== 'string') {
      throw refuse(messages.text);
    }
    // A key of the wrong shape never reaches the query (PostgreSQL refuses to compare a number or
    // UUID column with other text).
    if (!keyFits(related.keyType, key)) {
      throw refuse(messages.relation);
    }
    const record = await related
      .query(db, context)
      .where(related.qualify(related.keyName), key as Knex.Value)
      .first();
    if (record === undefined || !(await related.authorize('read', record, context))) {
      throw refuse(messages.relation);
    }
    return key;
  }
}

/** A whole number within the safe range, from a number or a text of digits; null otherwise. */
function integer(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) ? value : null;
  }
  if (typeof value === 'string' && /^-?\d{1,16}$/.test(value.trim())) {
    const number = Number(value.trim());
    return Number.isSafeInteger(number) ? number : null;
  }
  return null;
}

function isWebAddress(value: string): boolean {
  if (/\s/.test(value)) {
    return false;
  }
  try {
    const url = new URL(value);
    return (url.protocol === 'http:' || url.protocol === 'https:') && url.hostname !== '';
  } catch {
    return false;
  }
}
