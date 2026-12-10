/**
 * RFC 9457 problems with the machine-readable `code` of the Tarandaly Data API (section 12 of the
 * specification). Hooks throw a `ProblemError` to refuse something with a message people can read:
 *
 *     throw ProblemError.conflict('A customer with invoices cannot be deleted.');
 */

export const PROBLEM_TYPE_BASE = 'https://github.com/Tarandaly/data-api-spec/blob/main/problems.md#';

export type ProblemCode =
  | 'invalid_request'
  | 'invalid_filter'
  | 'invalid_sort'
  | 'invalid_cursor'
  | 'unauthenticated'
  | 'forbidden'
  | 'https_required'
  | 'not_found'
  | 'method_not_allowed'
  | 'conflict'
  | 'idempotency_key_reused'
  | 'request_in_progress'
  | 'version_mismatch'
  | 'cursor_expired'
  | 'payload_too_large'
  | 'validation_failed'
  | 'failed_dependency'
  | 'precondition_required'
  | 'rate_limited'
  | 'server_error'
  | 'unavailable';

const TITLES: Record<ProblemCode, string> = {
  invalid_request: 'The request is invalid',
  invalid_filter: 'The filter is invalid',
  invalid_sort: 'The sort is invalid',
  invalid_cursor: 'The cursor is invalid',
  unauthenticated: 'A valid token is required',
  forbidden: 'This is not allowed',
  https_required: 'HTTPS is required',
  not_found: 'Not found',
  method_not_allowed: 'Method not allowed',
  conflict: 'The change conflicts with the current data',
  idempotency_key_reused: 'The idempotency key was used for another request',
  request_in_progress: 'The same request is still running',
  version_mismatch: 'The record changed',
  cursor_expired: 'The cursor expired',
  payload_too_large: 'The request is too large',
  validation_failed: 'Some values were refused',
  failed_dependency: 'Not applied because another operation failed',
  precondition_required: 'If-Match is required',
  rate_limited: 'Too many requests',
  server_error: 'The server failed',
  unavailable: 'The server is unavailable',
};

/** Messages by field name (`_` for the whole record). */
export type ValidationErrors = Record<string, string[]>;

/** A problem as it is sent: `type`, `title`, `status`, `code`, `detail` and extra members. */
export interface ProblemDetails {
  type: string;
  title: string;
  status: number;
  code: ProblemCode;
  detail?: string;
  [member: string]: unknown;
}

export class ProblemError extends Error {
  override readonly name = 'ProblemError';

  constructor(
    readonly status: number,
    readonly code: ProblemCode,
    readonly detail?: string,
    /** More members of the problem (`errors`, `current`...). */
    readonly extra: Record<string, unknown> = {},
    readonly headers: Record<string, string> = {},
  ) {
    super(detail ?? code);
  }

  static make(
    status: number,
    code: ProblemCode,
    detail?: string,
    extra: Record<string, unknown> = {},
    headers: Record<string, string> = {},
  ): ProblemError {
    return new ProblemError(status, code, detail, extra, headers);
  }

  /** 403: the request is not allowed. */
  static forbidden(detail?: string): ProblemError {
    return new ProblemError(403, 'forbidden', detail);
  }

  /** 404: the record or table does not exist, or the token may not see it. */
  static notFound(): ProblemError {
    return new ProblemError(404, 'not_found');
  }

  /** 409: the server's rules refuse the change, for example a deletion. */
  static conflict(detail: string): ProblemError {
    return new ProblemError(409, 'conflict', detail);
  }

  /** 400 with one of the `invalid_*` codes. */
  static invalid(code: 'invalid_request' | 'invalid_filter' | 'invalid_sort' | 'invalid_cursor', detail: string) {
    return new ProblemError(400, code, detail);
  }

  /** 422: values were refused. Messages are shown next to the fields in Tarandaly. */
  static validation(errors: ValidationErrors): ProblemError {
    const first = Object.values(errors).find((messages) => messages.length > 0)?.[0];
    return new ProblemError(422, 'validation_failed', first, { errors });
  }

  static unauthenticated(): ProblemError {
    return new ProblemError(
      401,
      'unauthenticated',
      undefined,
      {},
      {
        'WWW-Authenticate': 'Bearer realm="tarandaly", error="invalid_token"',
      },
    );
  }

  toJSON(): ProblemDetails {
    const body: ProblemDetails = {
      type: PROBLEM_TYPE_BASE + this.code,
      title: TITLES[this.code] ?? 'Error',
      status: this.status,
      code: this.code,
    };
    if (this.detail !== undefined && this.detail !== '') {
      body.detail = this.detail.slice(0, 2000);
    }
    return { ...body, ...this.extra };
  }
}

/** The problem of any error: a ProblemError as it is, anything else as `500 server_error`. */
export function toProblem(error: unknown): ProblemError {
  return error instanceof ProblemError ? error : new ProblemError(500, 'server_error');
}
