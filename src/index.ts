/**
 * Tarandaly Data API for Node.js: publish tables of your application to the Tarandaly desktop app.
 *
 * @see https://github.com/Tarandaly/data-api-spec for the protocol.
 */

export { createDataApi, DataApi, type DataApiOptions, type RecordChangeOptions } from './api.js';
export { Abilities, type Action } from './auth/abilities.js';
export { type CreatedToken, type CreateTokenOptions, hashToken, TOKEN_PREFIX } from './auth/tokens.js';
export type { ChangeOp } from './changes/feed.js';
export { runCli } from './cli.js';
export { Context, type RequestInfo, type TokenInfo } from './context.js';
export { draftResource } from './draft.js';
export {
  Field,
  type FieldCheck,
  type FieldCheckInfo,
  type FieldOption,
  field,
  OPTION_COLORS,
  type OptionColor,
  type OptionsInput,
  type RelationTarget,
  type Row,
} from './field.js';
export type { TrustProxy } from './http/adapters.js';
export type { ApiRequest, ApiResponse } from './http/core.js';
export { MemoryRateLimitStore, type RateLimitHit, type RateLimitStore } from './http/rate-limit.js';
export { type FieldKind, type FilterOperator, operatorsOf } from './kinds.js';
export { DEFAULT_MESSAGES, type Messages } from './messages.js';
export {
  PROBLEM_TYPE_BASE,
  type ProblemCode,
  type ProblemDetails,
  ProblemError,
  type ValidationErrors,
} from './problem.js';
export {
  type CreatingArgs,
  type DeletingArgs,
  defineResource,
  type HookArgs,
  type KeyType,
  Resource,
  type ResourceDefinition,
  type UpdatingArgs,
  type ValidateArgs,
} from './resource.js';
export { PROTOCOL, PROTOCOL_VERSION } from './schema.js';
export { createTables, DEFAULT_TABLES, dropTables, type TableNames } from './tables.js';
