/**
 * Validation messages, shown to people next to the fields in Tarandaly. Override them (all or
 * some) with the `messages` option, for example to write them in your users' language:
 *
 *     createDataApi({ ..., messages: { required: 'حقل {attribute} مطلوب.' } })
 *
 * Placeholders: `{attribute}` (the field's label in lower case), `{max}`, `{min}`, `{scale}`.
 */
export interface Messages {
  required: string;
  notNull: string;
  text: string;
  maxLength: string;
  integer: string;
  number: string;
  scale: string;
  min: string;
  max: string;
  boolean: string;
  date: string;
  dateTime: string;
  time: string;
  email: string;
  url: string;
  color: string;
  option: string;
  options: string;
  tooManyOptions: string;
  unique: string;
  relation: string;
  unknownField: string;
  readOnly: string;
  serverOwned: string;
  byName: string;
  constraint: string;
  deleteConstraint: string;
}

export const DEFAULT_MESSAGES: Messages = {
  required: 'The {attribute} field is required.',
  notNull: 'The {attribute} field cannot be empty.',
  text: 'The {attribute} field must be text.',
  maxLength: 'The {attribute} field must not be longer than {max} characters.',
  integer: 'The {attribute} field must be a whole number.',
  number: 'The {attribute} field must be a number.',
  scale: 'The {attribute} field must have at most {scale} decimal places.',
  min: 'The {attribute} field must be at least {min}.',
  max: 'The {attribute} field must not be greater than {max}.',
  boolean: 'The {attribute} field must be true or false.',
  date: 'The {attribute} field must be a date such as 2026-12-31.',
  dateTime: 'The {attribute} field must be a date and time such as 2026-12-31T09:30:00Z.',
  time: 'The {attribute} field must be a time such as 09:30.',
  email: 'The {attribute} field must be a valid email address.',
  url: 'The {attribute} field must be a valid http or https address.',
  color: 'The {attribute} field must be a color such as #1e90ff.',
  option: 'The selected {attribute} is invalid.',
  options: 'The {attribute} field must be a list of the allowed values.',
  tooManyOptions: 'The {attribute} field must not have more than {max} values.',
  unique: 'The {attribute} has already been taken.',
  relation: 'The selected {attribute} does not exist.',
  unknownField: 'This field does not exist.',
  readOnly: 'This field is read-only.',
  serverOwned: 'This value is set by the server.',
  byName: 'Values must be given by field name.',
  constraint: 'The values break a rule of the database (a duplicate or a missing related record).',
  deleteConstraint: 'This record cannot be deleted because other records use it.',
};

/** Fills the placeholders of a message. */
export function formatMessage(template: string, values: Record<string, string | number>): string {
  return template.replace(/\{(\w+)\}/g, (match, name: string) =>
    Object.hasOwn(values, name) ? String(values[name]) : match,
  );
}
