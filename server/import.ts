import type { AdapterKind, Department, Employee, ModelConfig, Routine } from '../shared/types.js';
import { modelNameError } from './routing.js';
import { isValidCron } from '../shared/schedule.js';

/**
 * Strict sanitizer for organization imports (company backups).
 *
 * A backup file can come from anywhere — a colleague, a download, an old
 * machine — so it is untrusted input, not our own export. Every entity is
 * rebuilt field-by-field from a whitelist: unknown fields (an `apiKey`
 * smuggled onto an employee, say) are dropped instead of landing in state
 * and being re-exported, types are checked instead of trusted (`"yes"` is
 * not a boolean), duplicate ids are refused, and counts are capped.
 *
 * The `internal` mark gets special treatment: it is what lets confidential
 * work reach a model, so a backup must not be able to grant it to an
 * external CLI just by claiming it. The mark survives only when this
 * machine already trusts that exact model — same id AND same adapter
 * AND same model name (the normal restore-my-own-backup case) — or for
 * the mock demo brain, which never leaves the machine. Matching the id
 * alone would let a backup keep a trusted id, swap in an external CLI
 * adapter, and inherit the mark. Otherwise it is demoted and named in
 * the result so the user can re-mark it deliberately in the UI.
 *
 * Imported routines always arrive switched off (named in adjustments):
 * a backup must not start spending quota or acting outward on the next
 * scheduler minute without the user turning it on here.
 */

export const ADAPTER_KINDS: AdapterKind[] = [
  'mock',
  'claude-code',
  'cursor',
  'antigravity',
  'gemini',
  'opencode',
  'openai-compatible',
];

// The same caps the create routes enforce (#65), so anything the app
// itself saved can always be exported and restored.
export const MAX_DEPARTMENTS = 200;
export const MAX_EMPLOYEES = 2000;
export const MAX_MODELS = 500;
export const MAX_ROUTINES = 500;

/** Ids become path fragments (per-employee workspace dirs), so no separators. */
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

export interface SanitizedImport {
  departments: Department[];
  employees: Employee[];
  models: ModelConfig[];
  /** Undefined when the backup carried no routines key at all. */
  routines: Routine[] | undefined;
  /** Model names whose claimed internal mark was not trusted here. */
  demotedInternalModels: string[];
  /**
   * Fields clamped/truncated to fit the limits instead of refusing
   * the whole backup (#65), named so the user sees what changed.
   * Only safe adjustments land here; wrong types, duplicate ids,
   * flag-shaped model names, and count overflows still refuse.
   */
  adjustments: string[];
}

type Result = { error: string } | SanitizedImport;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function clampStr(
  value: unknown,
  field: string,
  max: number,
  adjustments: string[],
  fallback?: string,
): { value: string } | { error: string } {
  if (value === undefined && fallback !== undefined) return { value: fallback };
  if (typeof value !== 'string') return { error: `${field} must be text` };
  if (value.length > max) {
    adjustments.push(`${field} shortened to ${max} characters`);
    return { value: value.slice(0, max) };
  }
  return { value };
}

function bool(value: unknown, field: string, fallback = false): { value: boolean } | { error: string } {
  if (value === undefined) return { value: fallback };
  if (typeof value !== 'boolean') return { error: `${field} must be true or false` };
  return { value };
}

/**
 * A reference to another entity (departmentId, managerId, ...). Unlike
 * display text, a reference must never be truncated to fit: a 103-char
 * departmentId truncated to 100 could alias a real department the
 * backup never named. Over-long references refuse the import.
 */
function refId(value: unknown, field: string): { value: string } | { error: string } {
  if (typeof value !== 'string') return { error: `${field} must be text` };
  if (value.length > 100) return { error: `${field} is too long to be a valid id` };
  return { value };
}

/** Windows device names: a workspace dir named CON/NUL/COM1 cannot exist. */
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

function idOf(value: unknown, kind: string): { value: string } | { error: string } {
  if (typeof value !== 'string' || !ID_PATTERN.test(value)) {
    return { error: `${kind} has an invalid id: ${JSON.stringify(value)}` };
  }
  // Ids become folder names. Windows reserves device stems (also with
  // an extension, e.g. con.txt), strips trailing dots/spaces (so "emp."
  // and "emp" are one folder), and "architect" is the planner's own
  // workspace folder — none of these may be an imported id.
  if (WINDOWS_RESERVED.test(value) || value.endsWith('.') || value.toLowerCase() === 'architect') {
    return { error: `${kind} id "${value}" is reserved and cannot be used` };
  }
  return { value };
}

function stringList(
  value: unknown,
  field: string,
  adjustments: string[],
): { value: string[] } | { error: string } {
  if (value === undefined) return { value: [] };
  if (!Array.isArray(value) || value.some((v) => typeof v !== 'string')) {
    return { error: `${field} must be a list of ids` };
  }
  const kept = (value as string[]).filter((v) => v.length <= 100);
  if (kept.length !== value.length) adjustments.push(`${field}: over-long ids dropped`);
  // Same cap the live routes apply (validate.ts): an unbounded list in
  // a backup is persisted and rebroadcast in every state push.
  const deduped = [...new Set(kept)];
  if (deduped.length > 1000) adjustments.push(`${field}: list shortened to 1000 entries`);
  return { value: deduped.slice(0, 1000) };
}

function checkDuplicates(ids: string[], kind: string): string | null {
  // Case-folded: Windows/macOS folders are case-insensitive, so
  // "Emp-A" and "emp-a" would share one employee workspace.
  const seen = new Set<string>();
  for (const id of ids) {
    const folded = id.toLowerCase();
    if (seen.has(folded)) return `duplicate ${kind} id "${id}"`;
    seen.add(folded);
  }
  return null;
}

export function sanitizeImport(
  body: unknown,
  trustedInternal: Map<string, { adapter: AdapterKind; model: string }>,
): Result {
  if (!isRecord(body)) return { error: 'the backup must be a JSON object' };
  const { departments, employees, models, routines } = body;
  if (!Array.isArray(departments) || !Array.isArray(employees) || !Array.isArray(models)) {
    return { error: 'departments / employees / models arrays are required' };
  }
  if (departments.length > MAX_DEPARTMENTS) return { error: `too many departments (max ${MAX_DEPARTMENTS})` };
  if (employees.length > MAX_EMPLOYEES) return { error: `too many employees (max ${MAX_EMPLOYEES})` };
  if (models.length > MAX_MODELS) return { error: `too many models (max ${MAX_MODELS})` };
  if (routines !== undefined && !Array.isArray(routines)) return { error: 'routines must be an array' };
  if (Array.isArray(routines) && routines.length > MAX_ROUTINES) {
    return { error: `too many routines (max ${MAX_ROUTINES})` };
  }

  const adjustments: string[] = [];
  const outDepartments: Department[] = [];
  for (const raw of departments) {
    if (!isRecord(raw)) return { error: 'every department must be an object' };
    const id = idOf(raw.id, 'department');
    if ('error' in id) return id;
    const name = clampStr(raw.name, `department ${id.value} name`, 200, adjustments);
    if ('error' in name) return name;
    if (!name.value.trim()) return { error: `department ${id.value} needs a name` };
    const rawFloor = raw.floor === undefined ? 1 : raw.floor;
    if (typeof rawFloor !== 'number' || !Number.isFinite(rawFloor)) {
      return { error: `department "${name.value}" floor must be a whole number from 1 to 99` };
    }
    const floor = Math.min(99, Math.max(1, Math.round(rawFloor)));
    if (floor !== rawFloor) {
      adjustments.push(`department "${name.value}" floor ${rawFloor} adjusted to ${floor}`);
    }
    const color = clampStr(raw.color, `department "${name.value}" color`, 32, adjustments, '#577590');
    if ('error' in color) return color;
    const description = clampStr(
      raw.description,
      `department "${name.value}" description`,
      2000,
      adjustments,
      '',
    );
    if ('error' in description) return description;
    const confidential = bool(
      raw.confidentialOnlyInternal,
      `department "${name.value}" confidentialOnlyInternal`,
    );
    if ('error' in confidential) return confidential;
    let allowedAdapters: AdapterKind[] = [];
    if (raw.allowedAdapters !== undefined) {
      if (
        !Array.isArray(raw.allowedAdapters) ||
        raw.allowedAdapters.some((a) => !ADAPTER_KINDS.includes(a as AdapterKind))
      ) {
        return { error: `department "${name.value}" allowedAdapters must list known runtimes` };
      }
      allowedAdapters = [...new Set(raw.allowedAdapters as AdapterKind[])];
    }
    outDepartments.push({
      id: id.value,
      name: name.value,
      floor,
      color: color.value,
      description: description.value,
      confidentialOnlyInternal: confidential.value,
      allowedAdapters,
    });
  }
  const dupDept = checkDuplicates(
    outDepartments.map((d) => d.id),
    'department',
  );
  if (dupDept) return { error: dupDept };

  const demotedInternalModels: string[] = [];
  const outModels: ModelConfig[] = [];
  for (const raw of models) {
    if (!isRecord(raw)) return { error: 'every model must be an object' };
    const id = idOf(raw.id, 'model');
    if ('error' in id) return id;
    const name = clampStr(raw.name, `model ${id.value} name`, 200, adjustments);
    if ('error' in name) return name;
    if (!name.value.trim()) return { error: `model ${id.value} needs a name` };
    if (!ADAPTER_KINDS.includes(raw.adapter as AdapterKind)) {
      return { error: `model "${name.value}" has an unknown runtime: ${JSON.stringify(raw.adapter)}` };
    }
    const model = clampStr(raw.model, `model "${name.value}" model name`, 200, adjustments, '');
    if ('error' in model) return model;
    const nameError = modelNameError(model.value);
    if (nameError) return { error: `model "${name.value}": ${nameError}` };
    const internal = bool(raw.internal, `model "${name.value}" internal`);
    if ('error' in internal) return internal;
    let keepInternal = internal.value;
    if (internal.value && raw.adapter !== 'mock') {
      const trusted = trustedInternal.get(id.value);
      if (!trusted || trusted.adapter !== raw.adapter || trusted.model !== model.value) {
        keepInternal = false;
        demotedInternalModels.push(name.value);
      }
    }
    // endpoint / apiKeyEnv are local-machine settings: the import route
    // restores them from the existing entry with the same id, never from
    // the file.
    outModels.push({
      id: id.value,
      name: name.value,
      adapter: raw.adapter as AdapterKind,
      model: model.value,
      internal: keepInternal,
    });
  }
  const dupModel = checkDuplicates(
    outModels.map((m) => m.id),
    'model',
  );
  if (dupModel) return { error: dupModel };

  const outEmployees: Employee[] = [];
  for (const raw of employees) {
    if (!isRecord(raw)) return { error: 'every employee must be an object' };
    const id = idOf(raw.id, 'employee');
    if ('error' in id) return id;
    const name = clampStr(raw.name, `employee ${id.value} name`, 200, adjustments);
    if ('error' in name) return name;
    if (!name.value.trim()) return { error: `employee ${id.value} needs a name` };
    const title = clampStr(raw.title, `employee "${name.value}" title`, 200, adjustments, 'Specialist');
    if ('error' in title) return title;
    const departmentId = refId(raw.departmentId, `employee "${name.value}" departmentId`);
    if ('error' in departmentId) return departmentId;
    let managerId: string | null = null;
    if (raw.managerId !== undefined && raw.managerId !== null) {
      const manager = refId(raw.managerId, `employee "${name.value}" managerId`);
      if ('error' in manager) return manager;
      managerId = manager.value;
    }
    const isLead = bool(raw.isLead, `employee "${name.value}" isLead`);
    if ('error' in isLead) return isLead;
    const defaultModelId = refId(raw.defaultModelId, `employee "${name.value}" defaultModelId`);
    if ('error' in defaultModelId) return defaultModelId;
    let modelName: string | undefined;
    if (raw.modelName !== undefined && raw.modelName !== null && raw.modelName !== '') {
      const specific = clampStr(raw.modelName, `employee "${name.value}" modelName`, 200, adjustments);
      if ('error' in specific) return specific;
      const nameError = modelNameError(specific.value);
      if (nameError) return { error: `employee "${name.value}": ${nameError}` };
      modelName = specific.value.trim() || undefined;
    }
    const allowed = stringList(raw.allowedModelIds, `employee "${name.value}" allowedModelIds`, adjustments);
    if ('error' in allowed) return allowed;
    const fallback = stringList(
      raw.fallbackModelIds,
      `employee "${name.value}" fallbackModelIds`,
      adjustments,
    );
    if ('error' in fallback) return fallback;
    const workspace = clampStr(raw.workspace, `employee "${name.value}" workspace`, 1000, adjustments, '');
    if ('error' in workspace) return workspace;
    const instructions = clampStr(
      raw.instructions,
      `employee "${name.value}" instructions`,
      4000,
      adjustments,
      '',
    );
    if ('error' in instructions) return instructions;
    const color = clampStr(raw.color, `employee "${name.value}" color`, 32, adjustments, '#577590');
    if ('error' in color) return color;
    outEmployees.push({
      id: id.value,
      name: name.value,
      title: title.value,
      departmentId: departmentId.value,
      managerId,
      isLead: isLead.value,
      defaultModelId: defaultModelId.value,
      modelName,
      allowedModelIds: allowed.value,
      fallbackModelIds: fallback.value,
      workspace: workspace.value,
      instructions: instructions.value.trim() ? instructions.value : undefined,
      status: 'idle',
      currentTaskId: null,
      color: color.value,
    });
  }
  const dupEmployee = checkDuplicates(
    outEmployees.map((e) => e.id),
    'employee',
  );
  if (dupEmployee) return { error: dupEmployee };

  let outRoutines: Routine[] | undefined;
  if (Array.isArray(routines)) {
    outRoutines = [];
    for (const raw of routines) {
      if (!isRecord(raw)) return { error: 'every routine must be an object' };
      const id = idOf(raw.id, 'routine');
      if ('error' in id) return id;
      const name = clampStr(raw.name, `routine ${id.value} name`, 200, adjustments);
      if ('error' in name) return name;
      if (!name.value.trim()) return { error: `routine ${id.value} needs a name` };
      // A schedule must never be truncated into a DIFFERENT schedule,
      // and an unreadable one must not import as a routine that
      // silently never fires: refuse just this routine and name it.
      if (typeof raw.cron !== 'string' || raw.cron.length > 100 || !isValidCron(raw.cron)) {
        adjustments.push(
          `routine "${name.value}" was not imported — its schedule is not a readable cron expression`,
        );
        continue;
      }
      const cron = { value: raw.cron };
      const employeeId = refId(raw.employeeId, `routine "${name.value}" employeeId`);
      if ('error' in employeeId) return employeeId;
      const title = clampStr(raw.title, `routine "${name.value}" title`, 500, adjustments, name.value);
      if ('error' in title) return title;
      const prompt = clampStr(raw.prompt, `routine "${name.value}" prompt`, 20000, adjustments, '');
      if ('error' in prompt) return prompt;
      const outward = bool(raw.outward, `routine "${name.value}" outward`);
      if ('error' in outward) return outward;
      const confidential = bool(raw.confidential, `routine "${name.value}" confidential`);
      if ('error' in confidential) return confidential;
      const enabled = bool(raw.enabled, `routine "${name.value}" enabled`);
      if ('error' in enabled) return enabled;
      if (enabled.value) {
        adjustments.push(
          `routine "${name.value}" imported switched off — turn it on in Routines when you are ready`,
        );
      }
      outRoutines.push({
        id: id.value,
        name: name.value,
        cron: cron.value,
        employeeId: employeeId.value,
        title: title.value,
        prompt: prompt.value,
        outward: outward.value,
        confidential: confidential.value,
        enabled: false,
        lastRunMinute: null,
        lastRunAt: null,
      });
    }
    const dupRoutine = checkDuplicates(
      outRoutines.map((r) => r.id),
      'routine',
    );
    if (dupRoutine) return { error: dupRoutine };
  }

  // Bound the adjustment list: thousands of clamped fields would join
  // into one huge audit entry rebroadcast in every state push.
  const boundedAdjustments =
    adjustments.length > 50
      ? [...adjustments.slice(0, 50), `and ${adjustments.length - 50} more adjustments`]
      : adjustments;
  return {
    departments: outDepartments,
    employees: outEmployees,
    models: outModels,
    routines: outRoutines,
    demotedInternalModels,
    adjustments: boundedAdjustments,
  };
}
