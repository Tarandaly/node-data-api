/**
 * The kinds of values of the Tarandaly Data API (section 7 of the specification) and the filter
 * operators that make sense for each.
 */

export type FieldKind =
  | 'text'
  | 'long_text'
  | 'integer'
  | 'decimal'
  | 'boolean'
  | 'date'
  | 'date_time'
  | 'time'
  | 'select'
  | 'multi_select'
  | 'email'
  | 'url'
  | 'phone'
  | 'color'
  | 'json'
  | 'relation';

export type FilterOperator =
  | 'eq'
  | 'neq'
  | 'lt'
  | 'lte'
  | 'gt'
  | 'gte'
  | 'contains'
  | 'starts_with'
  | 'ends_with'
  | 'in'
  | 'not_in'
  | 'between'
  | 'empty'
  | 'not_empty';

const TEXT: FilterOperator[] = [
  'eq',
  'neq',
  'contains',
  'starts_with',
  'ends_with',
  'in',
  'not_in',
  'empty',
  'not_empty',
];
const ORDERED: FilterOperator[] = [
  'eq',
  'neq',
  'lt',
  'lte',
  'gt',
  'gte',
  'between',
  'in',
  'not_in',
  'empty',
  'not_empty',
];
const CHOICE: FilterOperator[] = ['eq', 'neq', 'in', 'not_in', 'empty', 'not_empty'];

/** Filter operators a field of the kind offers when it is filterable. */
export function operatorsOf(kind: FieldKind): FilterOperator[] {
  switch (kind) {
    case 'text':
    case 'long_text':
    case 'email':
    case 'url':
    case 'phone':
      return [...TEXT];
    case 'integer':
    case 'decimal':
    case 'date':
    case 'date_time':
    case 'time':
      return [...ORDERED];
    case 'boolean':
      return ['eq', 'neq', 'empty', 'not_empty'];
    case 'select':
    case 'color':
    case 'relation':
      return [...CHOICE];
    case 'multi_select':
      return ['contains', 'empty', 'not_empty'];
    case 'json':
      return ['empty', 'not_empty'];
  }
}

/** Kinds whose values are compared as text (search, `contains`...). */
export function isTextual(kind: FieldKind): boolean {
  return kind === 'text' || kind === 'long_text' || kind === 'email' || kind === 'url' || kind === 'phone';
}
