import type { Context } from './context.js';
import { ProblemError, toProblem } from './problem.js';
import { IDEMPOTENCY_KEY_PATTERN, type Outcome } from './records/idempotency.js';
import type { Locate, Operations, Unit } from './records/operations.js';
import type { Registry } from './registry.js';

const TABLE_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;
const KEY_PATTERN = /^[A-Za-z0-9._~:@-]{1,255}$/;
const VERSION_PATTERN = /^[A-Za-z0-9._~:-]{1,128}$/;

interface BatchOperation {
  op: 'create' | 'update' | 'delete';
  table: string;
  id: string | null;
  version: string | null;
  ref: string | null;
  idempotencyKey: string | null;
  /** The `data` as sent (checked when the operation runs, so that its problem is its own). */
  data: unknown;
}

export type BatchResult = Record<string, unknown>;

/** Stops an atomic batch: every operation is undone, the result says which one failed. */
class RolledBack extends Error {
  constructor(
    readonly index: number,
    readonly result: BatchResult,
  ) {
    super('The batch was rolled back.');
  }
}

/** `POST /v1/batch`: several operations in order, atomic or not (section 10). */
export class Batch {
  constructor(
    private readonly operations: Operations,
    private readonly registry: Registry,
    private readonly report: (error: unknown) => void,
  ) {}

  get maxOperations(): number | null {
    const max = this.registry.settings.batchMaxOperations;
    return max === null || max < 1 ? null : Math.min(Math.trunc(max), 1000);
  }

  async run(
    context: Context,
    body: Record<string, unknown>,
    locate: Locate,
  ): Promise<{ committed: boolean; results: BatchResult[] }> {
    const max = this.maxOperations;
    if (max === null) {
      throw ProblemError.notFound();
    }
    const atomic = body.atomic ?? false;
    if (typeof atomic !== 'boolean') {
      throw ProblemError.invalid('invalid_request', 'atomic must be true or false.');
    }
    const list = body.operations;
    if (!Array.isArray(list) || list.length === 0) {
      throw ProblemError.invalid('invalid_request', 'operations must be a list with at least one operation.');
    }
    if (list.length > max) {
      throw ProblemError.make(413, 'payload_too_large', `A batch has at most ${max} operations.`);
    }
    const parsed = list.map((operation, index) => parse(operation, index));
    return atomic ? this.#runAtomic(context, parsed, locate) : this.#runEach(context, parsed, locate);
  }

  async #runEach(context: Context, operations: BatchOperation[], locate: Locate) {
    const results: BatchResult[] = [];
    for (const operation of operations) {
      try {
        results.push(toResult(await this.#run(context, operation, null, locate), operation.ref));
      } catch (error) {
        results.push(this.#failure(error, operation.ref));
      }
    }
    return { committed: true, results };
  }

  async #runAtomic(context: Context, operations: BatchOperation[], locate: Locate) {
    // What the token may do with each table is settled before the transaction starts, so that
    // authorization hooks do not query the database while it is held (SQLite has one connection).
    for (const operation of operations) {
      const resource = this.registry.resource(operation.table);
      if (resource === undefined) {
        continue;
      }
      await this.registry.abilities(resource, context);
      for (const field of resource.fields) {
        const related = field.kind === 'relation' ? this.registry.related(field) : undefined;
        if (related !== undefined) {
          await this.registry.abilities(related, context);
        }
      }
    }
    try {
      const results = await this.operations.inUnit(context, null, async (unit) => {
        const out: BatchResult[] = [];
        for (const [index, operation] of operations.entries()) {
          try {
            out.push(toResult(await this.#run(context, operation, unit, locate), operation.ref));
          } catch (error) {
            throw new RolledBack(index, this.#failure(error, operation.ref));
          }
        }
        return out;
      });
      return { committed: true, results };
    } catch (error) {
      if (!(error instanceof RolledBack)) {
        throw error;
      }
      const results = operations.map((operation, index) => {
        if (index === error.index) {
          return error.result;
        }
        const problem = ProblemError.make(
          424,
          'failed_dependency',
          `Not applied because operation ${error.index + 1} failed.`,
        );
        return { ...(operation.ref !== null ? { ref: operation.ref } : {}), status: 424, problem: problem.toJSON() };
      });
      return { committed: false, results };
    }
  }

  async #run(context: Context, operation: BatchOperation, unit: Unit | null, locate: Locate): Promise<Outcome> {
    const ifMatch = operation.version !== null ? [operation.version] : null;
    const byName = this.registry.settings.messages.byName;
    switch (operation.op) {
      case 'create':
        return this.operations.create(context, operation.table, recordData(operation.data, byName), {
          idempotencyKey: operation.idempotencyKey,
          unit,
          locate,
        });
      case 'update': {
        const data = recordData(operation.data, byName);
        return this.operations.update(context, operation.table, operation.id as string, data, ifMatch, unit);
      }
      default:
        return this.operations.delete(context, operation.table, operation.id as string, ifMatch, unit);
    }
  }

  #failure(error: unknown, ref: string | null): BatchResult {
    const problem = toProblem(error);
    if (problem.status >= 500) {
      this.report(error);
    }
    return { ...(ref !== null ? { ref } : {}), status: problem.status, problem: problem.toJSON() };
  }
}

function toResult(outcome: Outcome, ref: string | null): BatchResult {
  const result: BatchResult = ref !== null ? { ref } : {};
  result.status = outcome.status;
  if (outcome.data !== null) {
    result.data = outcome.data;
  }
  return result;
}

/** Checks the shape of an operation; a malformed one makes the whole batch invalid. */
function parse(operation: unknown, index: number): BatchOperation {
  const invalid = (what: string) => ProblemError.invalid('invalid_request', `Operation ${index + 1}: ${what}`);
  if (operation === null || typeof operation !== 'object' || Array.isArray(operation)) {
    throw invalid('must be an object.');
  }
  const source = operation as Record<string, unknown>;
  const op = source.op;
  if (op !== 'create' && op !== 'update' && op !== 'delete') {
    throw invalid('op must be create, update or delete.');
  }
  const table = source.table;
  if (typeof table !== 'string' || !TABLE_PATTERN.test(table)) {
    throw invalid('table is missing or invalid.');
  }
  const ref = source.ref ?? null;
  if (ref !== null && (typeof ref !== 'string' || [...ref].length > 64)) {
    throw invalid('ref must be text of at most 64 characters.');
  }
  let id: string | null = null;
  let version: string | null = null;
  let idempotencyKey: string | null = null;
  let data: unknown = {};
  if (op === 'create') {
    const key = source.idempotency_key ?? null;
    if (key !== null) {
      if (typeof key !== 'string' || !IDEMPOTENCY_KEY_PATTERN.test(key)) {
        throw invalid('idempotency_key is invalid.');
      }
      idempotencyKey = key;
    }
  } else {
    const rawId = source.id;
    if (!(Number.isSafeInteger(rawId) || (typeof rawId === 'string' && KEY_PATTERN.test(rawId)))) {
      throw invalid('id is missing or invalid.');
    }
    id = String(rawId);
    const rawVersion = source.version ?? null;
    if (rawVersion !== null && (typeof rawVersion !== 'string' || !VERSION_PATTERN.test(rawVersion))) {
      throw invalid('version is invalid.');
    }
    version = rawVersion;
  }
  if (op !== 'delete') {
    const raw = source.data;
    if (raw === null || typeof raw !== 'object') {
      throw invalid('data must be an object.');
    }
    data = raw;
  }
  return { op, table, id, version, ref, idempotencyKey, data };
}

/**
 * The values of a record from a body's `data`: an object (an empty list counts as no values; a
 * list with values is refused with 422, as values must be given by field name).
 */
export function recordData(raw: unknown, byName: string): Record<string, unknown> {
  if (Array.isArray(raw)) {
    if (raw.length === 0) {
      return {};
    }
    throw ProblemError.validation({ _: [byName] });
  }
  if (raw === null || typeof raw !== 'object') {
    throw ProblemError.invalid('invalid_request', 'Put the values in a "data" object.');
  }
  return raw as Record<string, unknown>;
}
