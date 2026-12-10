import type { Context } from './context.js';
import { type FieldKind, type FilterOperator, operatorsOf } from './kinds.js';

/** A record as the database gives it: column name -> value. */
export type Row = Record<string, unknown>;

export const FIELD_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

/** The colors an option may have (the palette of the Tarandaly desktop app). */
export const OPTION_COLORS = [
  'gray',
  'red',
  'orange',
  'amber',
  'yellow',
  'lime',
  'green',
  'emerald',
  'teal',
  'cyan',
  'sky',
  'blue',
  'indigo',
  'violet',
  'purple',
  'fuchsia',
  'pink',
  'rose',
] as const;

export type OptionColor = (typeof OPTION_COLORS)[number];

export interface FieldOption {
  value: string;
  label: string;
  color?: OptionColor;
}

/** Options as a developer writes them: `{ value: 'Label' }` or a list of `{ value, label?, color? }`. */
export type OptionsInput =
  | Record<string, string>
  | ReadonlyArray<string | { value: string; label?: string; color?: OptionColor }>;

/** What a field's own check receives besides the value. */
export interface FieldCheckInfo {
  context: Context;
  /** The record being changed (null while creating). */
  row: Row | null;
  creating: boolean;
  /** Every value sent with the request (already checked for their kinds). */
  values: Record<string, unknown>;
}

/** A field's own check: return a message (or several) to refuse the value. */
export type FieldCheck = (
  value: unknown,
  info: FieldCheckInfo,
) => string | string[] | null | undefined | void | Promise<string | string[] | null | undefined | void>;

/** The table a relation points to: its name in the API, or the resource itself. */
export type RelationTarget = string | { readonly table: string } | (() => { readonly table: string });

/**
 * A published field of a resource. Only the fields a resource lists are published, and only the
 * ones that are not read-only can be written: the list is the allowlist of the API.
 *
 *     field.text('name').required().max(120).searchable().sortable(),
 *     field.select('status', { active: 'Active', blocked: 'Blocked' }),
 *     field.belongsTo('country_id', 'countries'),
 */
export class Field {
  #column: string;
  #label: string | undefined;
  #description: string | undefined;
  #required = false;
  #nullable: boolean | undefined;
  #readOnly = false;
  #unique = false;
  #hasDefault = false;
  #default: unknown;
  #maxLength: number | undefined;
  #min: number | undefined;
  #max: number | undefined;
  #scale: number | undefined;
  #format: 'plain' | 'markdown' = 'plain';
  #options: FieldOption[] = [];
  #target: RelationTarget | undefined;
  #role: 'created_at' | 'updated_at' | undefined;
  #sortable = false;
  #searchable = false;
  #filterable: FilterOperator[] | undefined;
  #checks: FieldCheck[] = [];
  #readUsing: ((row: Row) => unknown) | undefined;

  constructor(
    readonly name: string,
    readonly kind: FieldKind,
  ) {
    if (!FIELD_NAME_PATTERN.test(name)) {
      throw new TypeError(`Invalid field name "${name}": use letters, digits and underscores, starting with a letter.`);
    }
    this.#column = name;
  }

  // --- Definition ----------------------------------------------------------

  /** The database column the field reads and writes (default: its name). */
  column(column: string): this {
    this.#column = column;
    return this;
  }

  label(label: string): this {
    this.#label = label;
    return this;
  }

  description(description: string): this {
    this.#description = description;
    return this;
  }

  /** A value is needed to create a record, and the field cannot be emptied. */
  required(required = true): this {
    this.#required = required;
    return this;
  }

  /** Whether `null` is accepted (default: when the field is not required). */
  nullable(nullable = true): this {
    this.#nullable = nullable;
    return this;
  }

  /** Published but never written through the API (numbers the server gives, totals, times). */
  readOnly(readOnly = true): this {
    this.#readOnly = readOnly;
    return this;
  }

  /** No two records may have the same value (checked on the table before saving). */
  unique(unique = true): this {
    this.#unique = unique;
    return this;
  }

  /** The value a new record gets when none is given. */
  default(value: unknown): this {
    this.#hasDefault = true;
    this.#default = value;
    return this;
  }

  /** The largest number, or the longest text (in characters). */
  max(max: number): this {
    if (this.kind === 'integer' || this.kind === 'decimal') {
      this.#max = max;
    } else {
      this.#maxLength = Math.trunc(max);
    }
    return this;
  }

  /** The smallest number. */
  min(min: number): this {
    this.#min = min;
    return this;
  }

  /** Digits after the decimal point (decimals only). */
  scale(scale: number): this {
    this.#scale = Math.max(0, Math.min(12, Math.trunc(scale)));
    return this;
  }

  /** `plain` or `markdown` (long texts only). */
  format(format: 'plain' | 'markdown'): this {
    if (format !== 'plain' && format !== 'markdown') {
      throw new TypeError(`Unknown text format "${String(format)}": use plain or markdown.`);
    }
    this.#format = format;
    return this;
  }

  options(options: OptionsInput): this {
    const entries: FieldOption[] = [];
    const add = (value: string, label: string, color?: string) => {
      if (value === '' || [...value].length > 255) {
        throw new TypeError(`Option values of field "${this.name}" must have 1 to 255 characters.`);
      }
      const entry: FieldOption = { value, label };
      if (color !== undefined) {
        if (!(OPTION_COLORS as readonly string[]).includes(color)) {
          throw new TypeError(
            `Unknown option color "${color}" in field "${this.name}": use one of ${OPTION_COLORS.join(', ')}.`,
          );
        }
        entry.color = color as OptionColor;
      }
      entries.push(entry);
    };
    if (Array.isArray(options)) {
      for (const option of options as ReadonlyArray<string | { value: string; label?: string; color?: string }>) {
        if (typeof option === 'string') {
          add(option, option);
        } else {
          add(String(option.value), option.label ?? String(option.value), option.color);
        }
      }
    } else {
      for (const [value, label] of Object.entries(options as Record<string, string>)) {
        add(value, String(label));
      }
    }
    this.#options = entries;
    return this;
  }

  /** The field holds the creation (`created_at`) or last change (`updated_at`) time. */
  role(role: 'created_at' | 'updated_at'): this {
    if (role !== 'created_at' && role !== 'updated_at') {
      throw new TypeError(`Unknown field role "${String(role)}": use created_at or updated_at.`);
    }
    this.#role = role;
    return this;
  }

  sortable(sortable = true): this {
    this.#sortable = sortable;
    return this;
  }

  searchable(searchable = true): this {
    this.#searchable = searchable;
    return this;
  }

  /** Lists may filter on the field: with every operator of its kind, or with the given ones. */
  filterable(operators: boolean | FilterOperator[] = true): this {
    if (operators === false) {
      this.#filterable = undefined;
    } else if (operators === true) {
      this.#filterable = operatorsOf(this.kind);
    } else {
      const allowed = operatorsOf(this.kind);
      const unknown = operators.filter((op) => !allowed.includes(op));
      if (unknown.length > 0) {
        throw new TypeError(`Operators [${unknown.join(', ')}] do not apply to ${this.kind} field "${this.name}".`);
      }
      this.#filterable = [...new Set(operators)];
    }
    return this;
  }

  /**
   * A check of your own, run after the built-in ones (kind, limits, options, related record):
   * return a message to refuse the value.
   *
   *     field.text('code').check((value) => String(value).startsWith('C-') ? null : 'Codes start with C-.')
   */
  check(check: FieldCheck): this {
    this.#checks.push(check);
    return this;
  }

  /** A computed, read-only value (not a column: it cannot be sorted, filtered or searched). */
  readUsing(read: (row: Row) => unknown): this {
    this.#readUsing = read;
    this.#readOnly = true;
    return this;
  }

  // --- Reading the definition ------------------------------------------------

  get columnName(): string {
    return this.#column;
  }

  get labelText(): string {
    if (this.#label !== undefined) {
      return this.#label;
    }
    const words = this.name.replace(/_id$/, '').replace(/_/g, ' ');
    return words.charAt(0).toUpperCase() + words.slice(1);
  }

  get descriptionText(): string | undefined {
    return this.#description;
  }

  get isRequired(): boolean {
    return this.#required;
  }

  get isNullable(): boolean {
    return this.#nullable ?? !this.#required;
  }

  get isReadOnly(): boolean {
    return this.#readOnly;
  }

  get isUnique(): boolean {
    return this.#unique;
  }

  get hasDefault(): boolean {
    return this.#hasDefault;
  }

  get defaultValue(): unknown {
    return this.#default;
  }

  get maxLength(): number | undefined {
    return this.#maxLength;
  }

  get minValue(): number | undefined {
    return this.#min;
  }

  get maxValue(): number | undefined {
    return this.#max;
  }

  get scaleDigits(): number | undefined {
    return this.#scale;
  }

  get textFormat(): 'plain' | 'markdown' {
    return this.#format;
  }

  get optionList(): readonly FieldOption[] {
    return this.#options;
  }

  get optionValues(): string[] {
    return this.#options.map((option) => option.value);
  }

  /** The table a relation points to, by its name in the API. */
  get relatedTable(): string | undefined {
    const target = this.#target;
    if (target === undefined) {
      return undefined;
    }
    if (typeof target === 'string') {
      return target;
    }
    return typeof target === 'function' ? target().table : target.table;
  }

  get roleName(): 'created_at' | 'updated_at' | undefined {
    return this.#role;
  }

  /** The value is a column of the table (not computed). */
  get isColumn(): boolean {
    return this.#readUsing === undefined;
  }

  get isSortable(): boolean {
    return this.#sortable && this.isColumn;
  }

  get isSearchable(): boolean {
    return this.#searchable && this.isColumn;
  }

  get filterOperators(): FilterOperator[] {
    return this.isColumn ? [...(this.#filterable ?? [])] : [];
  }

  get checks(): readonly FieldCheck[] {
    return this.#checks;
  }

  /** The value of the field in a row (a column, or the computed value). */
  read(row: Row): unknown {
    return this.#readUsing !== undefined ? this.#readUsing(row) : row[this.#column];
  }

  /** @internal Sets the table a relation points to. */
  pointTo(target: RelationTarget): this {
    this.#target = target;
    return this;
  }
}

/** Builders of published fields, one per kind. */
export const field = {
  text: (name: string) => new Field(name, 'text'),
  longText: (name: string) => new Field(name, 'long_text'),
  integer: (name: string) => new Field(name, 'integer'),
  decimal: (name: string, scale = 2) => new Field(name, 'decimal').scale(scale),
  boolean: (name: string) => new Field(name, 'boolean'),
  date: (name: string) => new Field(name, 'date'),
  dateTime: (name: string) => new Field(name, 'date_time'),
  time: (name: string) => new Field(name, 'time'),
  select: (name: string, options: OptionsInput) => new Field(name, 'select').options(options),
  multiSelect: (name: string, options: OptionsInput) => new Field(name, 'multi_select').options(options),
  email: (name: string) => new Field(name, 'email'),
  url: (name: string) => new Field(name, 'url'),
  phone: (name: string) => new Field(name, 'phone'),
  color: (name: string) => new Field(name, 'color'),
  json: (name: string) => new Field(name, 'json'),
  /**
   * A many-to-one relation: the field holds the key of a record of another published table,
   * given by its name in the API (`'countries'`) or by its resource.
   */
  belongsTo: (name: string, target: RelationTarget) => new Field(name, 'relation').pointTo(target),
  /** A field of any kind. */
  make: (name: string, kind: FieldKind) => new Field(name, kind),
};
