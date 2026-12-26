import { ADAPTER_KINDS } from './import.js';

/**
 * Strict request-body validation for the org/task routes.
 *
 * The import sanitizer (import.ts) already refuses wrong types in a
 * backup file, but the live POST/PATCH routes trusted the JSON: the
 * string "false" is truthy, so `{"enabled":"false"}` turned a routine
 * ON, `{"outward":"false"}` made a task outward, and
 * `{"confidentialOnlyInternal":"false"}` flipped a department's
 * confidential routing — the exact opposite of what the sender wrote.
 * Object names and numeric floors were stored verbatim and persisted,
 * and a null body or a string where a list belongs crashed with a 500.
 *
 * Every field is therefore checked against a spec: text is text (with
 * the same length caps as import), booleans are booleans, floors are
 * whole numbers, adapters are known runtimes, lists are lists of ids,
 * and unknown fields are refused instead of silently dropped or, for
 * routines, spread into state (which let a PATCH forge lastRunAt).
 */

export type FieldSpec =
  | { kind: 'string'; max: number; nonEmpty?: boolean }
  | { kind: 'nullableString'; max: number }
  | { kind: 'boolean' }
  | { kind: 'floor' }
  | { kind: 'adapter' }
  | { kind: 'adapters' }
  | { kind: 'stringList' }
  | { kind: 'idList' };

export type BodySpec = Record<string, FieldSpec>;

export type ParsedBody = Record<string, unknown>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Validate `body` against `spec`. With `partial` (PATCH) every field is
 * optional but at least one known field must be present; without it,
 * `required` fields must be present. Returns only the fields sent.
 */
export function parseBody(
  body: unknown,
  spec: BodySpec,
  options: { partial?: boolean; required?: string[]; what: string },
): { value: ParsedBody } | { error: string } {
  if (!isRecord(body)) return { error: `${options.what} must be a JSON object.` };
  const out: ParsedBody = {};
  for (const [key, raw] of Object.entries(body)) {
    // Object.hasOwn: spec['__proto__']/'constructor' would otherwise
    // resolve through the prototype chain and pass as known fields.
    const field = Object.hasOwn(spec, key) ? spec[key] : undefined;
    if (!field) return { error: `Unknown field for ${options.what}: ${key}` };
    if (raw === undefined) continue;
    switch (field.kind) {
      case 'string': {
        if (typeof raw !== 'string') return { error: `${key} must be text.` };
        if (raw.length > field.max) return { error: `${key} is too long (max ${field.max} characters).` };
        if (field.nonEmpty && !raw.trim()) return { error: `${key} must not be empty.` };
        out[key] = raw;
        break;
      }
      case 'nullableString': {
        if (raw !== null && typeof raw !== 'string') return { error: `${key} must be text or null.` };
        if (typeof raw === 'string' && raw.length > field.max) {
          return { error: `${key} is too long (max ${field.max} characters).` };
        }
        out[key] = raw;
        break;
      }
      case 'boolean': {
        if (typeof raw !== 'boolean') return { error: `${key} must be true or false.` };
        out[key] = raw;
        break;
      }
      case 'floor': {
        if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1 || raw > 99) {
          return { error: 'floor must be a whole number from 1 to 99.' };
        }
        out[key] = raw;
        break;
      }
      case 'adapter': {
        if (typeof raw !== 'string' || !ADAPTER_KINDS.includes(raw as (typeof ADAPTER_KINDS)[number])) {
          return { error: 'Choose a valid runtime for the model.' };
        }
        out[key] = raw;
        break;
      }
      case 'adapters': {
        if (
          !Array.isArray(raw) ||
          raw.some(
            (a) => typeof a !== 'string' || !ADAPTER_KINDS.includes(a as (typeof ADAPTER_KINDS)[number]),
          )
        ) {
          return { error: 'allowedAdapters must list known runtimes.' };
        }
        out[key] = [...new Set(raw as string[])];
        break;
      }
      case 'stringList': {
        if (
          !Array.isArray(raw) ||
          raw.length > 1000 ||
          raw.some((v) => typeof v !== 'string' || v.length > 100)
        ) {
          return { error: `${key} must be a list of ids.` };
        }
        out[key] = [...new Set(raw as string[])];
        break;
      }
      case 'idList': {
        // Ordered ids where repeats are meaningful (a work flow may
        // legitimately return to an earlier colleague), so no dedupe.
        if (
          !Array.isArray(raw) ||
          raw.length > 16 ||
          raw.some((v) => typeof v !== 'string' || v.length > 100 || !v.trim())
        ) {
          return { error: `${key} must be a list of employee ids.` };
        }
        out[key] = [...(raw as string[])];
        break;
      }
    }
  }
  if (options.partial && Object.keys(out).length === 0) {
    return { error: `Nothing to update: send at least one field for ${options.what}.` };
  }
  for (const key of options.required ?? []) {
    if (out[key] === undefined) return { error: `${key} is required.` };
  }
  return { value: out };
}

export const EMPLOYEE_SPEC: BodySpec = {
  name: { kind: 'string', max: 200, nonEmpty: true },
  title: { kind: 'string', max: 200 },
  departmentId: { kind: 'string', max: 100, nonEmpty: true },
  managerId: { kind: 'nullableString', max: 100 },
  defaultModelId: { kind: 'string', max: 100, nonEmpty: true },
  modelName: { kind: 'nullableString', max: 200 },
  workspace: { kind: 'string', max: 1000 },
  instructions: { kind: 'string', max: 4000 },
  isLead: { kind: 'boolean' },
  color: { kind: 'string', max: 32 },
  allowedModelIds: { kind: 'stringList' },
  fallbackModelIds: { kind: 'stringList' },
};

export const DEPARTMENT_SPEC: BodySpec = {
  name: { kind: 'string', max: 200, nonEmpty: true },
  floor: { kind: 'floor' },
  color: { kind: 'string', max: 32 },
  description: { kind: 'string', max: 2000 },
  confidentialOnlyInternal: { kind: 'boolean' },
  allowedAdapters: { kind: 'adapters' },
};

export const MODEL_SPEC: BodySpec = {
  name: { kind: 'string', max: 200, nonEmpty: true },
  adapter: { kind: 'adapter' },
  model: { kind: 'string', max: 200 },
  internal: { kind: 'boolean' },
  endpoint: { kind: 'string', max: 1000 },
  apiKeyEnv: { kind: 'nullableString', max: 200 },
};

export const ROUTINE_SPEC: BodySpec = {
  name: { kind: 'string', max: 200, nonEmpty: true },
  cron: { kind: 'string', max: 100, nonEmpty: true },
  employeeId: { kind: 'string', max: 100, nonEmpty: true },
  title: { kind: 'string', max: 500 },
  prompt: { kind: 'string', max: 20000 },
  outward: { kind: 'boolean' },
  confidential: { kind: 'boolean' },
  enabled: { kind: 'boolean' },
};

export const TASK_SPEC: BodySpec = {
  title: { kind: 'string', max: 500, nonEmpty: true },
  prompt: { kind: 'string', max: 20000 },
  employeeId: { kind: 'string', max: 100, nonEmpty: true },
  outward: { kind: 'boolean' },
  confidential: { kind: 'boolean' },
  modelOverrideId: { kind: 'nullableString', max: 100 },
  flowEmployeeIds: { kind: 'idList' },
};

export const PASS_TASK_SPEC: BodySpec = {
  toEmployeeId: { kind: 'string', max: 100, nonEmpty: true },
  note: { kind: 'string', max: 2000 },
};

/**
 * Setup / AI-service bodies (round 7). These routes used to cast the raw
 * JSON: `internal:"false"` marked an outside endpoint internal (the
 * string is truthy), `confirmReplace:"false"` replaced the company,
 * `fromSkip:"false"` counted as skipping, numeric keys leaked
 * "input.apiKey?.trim is not a function", and a 100k-character key was
 * persisted verbatim. Same spec treatment as the org routes.
 */
export const SETUP_SPEC: BodySpec = {
  provider: { kind: 'string', max: 100 },
  apiKey: { kind: 'string', max: 4096 },
  baseUrl: { kind: 'string', max: 1000 },
  model: { kind: 'string', max: 200 },
  cliKind: { kind: 'string', max: 100 },
  fromSkip: { kind: 'boolean' },
};

export const CONNECT_SPEC: BodySpec = {
  id: { kind: 'string', max: 100 },
  apiKey: { kind: 'string', max: 4096 },
  baseUrl: { kind: 'string', max: 1000 },
  model: { kind: 'string', max: 200 },
  internal: { kind: 'boolean' },
};

export const TEMPLATE_SPEC: BodySpec = {
  companyName: { kind: 'string', max: 200 },
  template: { kind: 'string', max: 100 },
  confirmReplace: { kind: 'boolean' },
};

export const SERVICE_ID_SPEC: BodySpec = {
  id: { kind: 'string', max: 100 },
};

export const DEFAULT_BRAIN_SPEC: BodySpec = {
  modelId: { kind: 'string', max: 100 },
};

export const REFRESH_MODELS_SPEC: BodySpec = {
  id: { kind: 'string', max: 100 },
  force: { kind: 'boolean' },
};

/**
 * Action routes (round 8): approve/reject carry the approval the boss
 * actually read, so a stale tab cannot approve a newer draft unseen;
 * toggle carries the target value so a retry/double-click is idempotent
 * instead of flipping twice. Empty-spec actions refuse unknown fields.
 */
export const APPROVAL_ACTION_SPEC: BodySpec = {
  approvalId: { kind: 'string', max: 100, nonEmpty: true },
};

export const TOGGLE_SPEC: BodySpec = {
  enabled: { kind: 'boolean' },
};

export const EMPTY_ACTION_SPEC: BodySpec = {};

/** API keys travel in an Authorization header: no whitespace/control chars. */
export function apiKeyError(key: string | undefined): string | null {
  if (!key) return null;
  // eslint-disable-next-line no-control-regex
  if (/[\s\u0000-\u001f\u007f]/.test(key)) {
    return 'That API key contains spaces or line breaks — paste only the key itself and try again.';
  }
  return null;
}
