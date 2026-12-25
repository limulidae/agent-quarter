import type { AdapterKind, Department, Employee, ModelConfig, Routine } from '../shared/types.js';
import { modelNameError } from './routing.js';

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
 * machine already trusts that exact model id as internal (the normal
 * restore-my-own-backup case), or for the mock demo brain, which never
 * leaves the machine. Otherwise it is demoted and named in the result so
 * the user can re-mark it deliberately in the UI.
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

const MAX_DEPARTMENTS = 200;
const MAX_EMPLOYEES = 2000;
const MAX_MODELS = 500;
const MAX_ROUTINES = 500;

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
}

type Result = { error: string } | SanitizedImport;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function str(
  value: unknown,
  field: string,
  max: number,
  fallback?: string,
): { value: string } | { error: string } {
  if (value === undefined && fallback !== undefined) return { value: fallback };
  if (typeof value !== 'string') return { error: `${field} must be text` };
  if (value.length > max) return { error: `${field} is too long (max ${max} characters)` };
  return { value };
}

function bool(value: unknown, field: string, fallback = false): { value: boolean } | { error: string } {
  if (value === undefined) return { value: fallback };
  if (typeof value !== 'boolean') return { error: `${field} must be true or false` };
  return { value };
}

function idOf(value: unknown, kind: string): { value: string } | { error: string } {
  if (typeof value !== 'string' || !ID_PATTERN.test(value)) {
    return { error: `${kind} has an invalid id: ${JSON.stringify(value)}` };
  }
  return { value };
}

function stringList(value: unknown, field: string): { value: string[] } | { error: string } {
  if (value === undefined) return { value: [] };
  if (!Array.isArray(value) || value.some((v) => typeof v !== 'string' || v.length > 100)) {
    return { error: `${field} must be a list of ids` };
  }
  return { value: [...new Set(value as string[])] };
}

function checkDuplicates(ids: string[], kind: string): string | null {
  const seen = new Set<string>();
  for (const id of ids) {
    if (seen.has(id)) return `duplicate ${kind} id "${id}"`;
    seen.add(id);
  }
  return null;
}

export function sanitizeImport(body: unknown, trustedInternalIds: Set<string>): Result {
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

  const outDepartments: Department[] = [];
  for (const raw of departments) {
    if (!isRecord(raw)) return { error: 'every department must be an object' };
    const id = idOf(raw.id, 'department');
    if ('error' in id) return id;
    const name = str(raw.name, `department ${id.value} name`, 200);
    if ('error' in name) return name;
    if (!name.value.trim()) return { error: `department ${id.value} needs a name` };
    const floor = raw.floor === undefined ? 1 : raw.floor;
    if (typeof floor !== 'number' || !Number.isInteger(floor) || floor < 1 || floor > 99) {
      return { error: `department "${name.value}" floor must be a whole number from 1 to 99` };
    }
    const color = str(raw.color, `department "${name.value}" color`, 32, '#577590');
    if ('error' in color) return color;
    const description = str(raw.description, `department "${name.value}" description`, 2000, '');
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
    const name = str(raw.name, `model ${id.value} name`, 200);
    if ('error' in name) return name;
    if (!name.value.trim()) return { error: `model ${id.value} needs a name` };
    if (!ADAPTER_KINDS.includes(raw.adapter as AdapterKind)) {
      return { error: `model "${name.value}" has an unknown runtime: ${JSON.stringify(raw.adapter)}` };
    }
    const model = str(raw.model, `model "${name.value}" model name`, 200, '');
    if ('error' in model) return model;
    const nameError = modelNameError(model.value);
    if (nameError) return { error: `model "${name.value}": ${nameError}` };
    const internal = bool(raw.internal, `model "${name.value}" internal`);
    if ('error' in internal) return internal;
    let trustedInternal = internal.value;
    if (internal.value && raw.adapter !== 'mock' && !trustedInternalIds.has(id.value)) {
      trustedInternal = false;
      demotedInternalModels.push(name.value);
    }
    // endpoint / apiKeyEnv are local-machine settings: the import route
    // restores them from the existing entry with the same id, never from
    // the file.
    outModels.push({
      id: id.value,
      name: name.value,
      adapter: raw.adapter as AdapterKind,
      model: model.value,
      internal: trustedInternal,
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
    const name = str(raw.name, `employee ${id.value} name`, 200);
    if ('error' in name) return name;
    if (!name.value.trim()) return { error: `employee ${id.value} needs a name` };
    const title = str(raw.title, `employee "${name.value}" title`, 200, 'Specialist');
    if ('error' in title) return title;
    const departmentId = str(raw.departmentId, `employee "${name.value}" departmentId`, 100);
    if ('error' in departmentId) return departmentId;
    let managerId: string | null = null;
    if (raw.managerId !== undefined && raw.managerId !== null) {
      const manager = str(raw.managerId, `employee "${name.value}" managerId`, 100);
      if ('error' in manager) return manager;
      managerId = manager.value;
    }
    const isLead = bool(raw.isLead, `employee "${name.value}" isLead`);
    if ('error' in isLead) return isLead;
    const defaultModelId = str(raw.defaultModelId, `employee "${name.value}" defaultModelId`, 100);
    if ('error' in defaultModelId) return defaultModelId;
    let modelName: string | undefined;
    if (raw.modelName !== undefined && raw.modelName !== null && raw.modelName !== '') {
      const specific = str(raw.modelName, `employee "${name.value}" modelName`, 200);
      if ('error' in specific) return specific;
      const nameError = modelNameError(specific.value);
      if (nameError) return { error: `employee "${name.value}": ${nameError}` };
      modelName = specific.value.trim() || undefined;
    }
    const allowed = stringList(raw.allowedModelIds, `employee "${name.value}" allowedModelIds`);
    if ('error' in allowed) return allowed;
    const fallback = stringList(raw.fallbackModelIds, `employee "${name.value}" fallbackModelIds`);
    if ('error' in fallback) return fallback;
    const workspace = str(raw.workspace, `employee "${name.value}" workspace`, 1000, '');
    if ('error' in workspace) return workspace;
    const color = str(raw.color, `employee "${name.value}" color`, 32, '#577590');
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
      const name = str(raw.name, `routine ${id.value} name`, 200);
      if ('error' in name) return name;
      if (!name.value.trim()) return { error: `routine ${id.value} needs a name` };
      const cron = str(raw.cron, `routine "${name.value}" cron`, 100);
      if ('error' in cron) return cron;
      const employeeId = str(raw.employeeId, `routine "${name.value}" employeeId`, 100);
      if ('error' in employeeId) return employeeId;
      const title = str(raw.title, `routine "${name.value}" title`, 500, name.value);
      if ('error' in title) return title;
      const prompt = str(raw.prompt, `routine "${name.value}" prompt`, 20000, '');
      if ('error' in prompt) return prompt;
      const outward = bool(raw.outward, `routine "${name.value}" outward`);
      if ('error' in outward) return outward;
      const confidential = bool(raw.confidential, `routine "${name.value}" confidential`);
      if ('error' in confidential) return confidential;
      const enabled = bool(raw.enabled, `routine "${name.value}" enabled`);
      if ('error' in enabled) return enabled;
      outRoutines.push({
        id: id.value,
        name: name.value,
        cron: cron.value,
        employeeId: employeeId.value,
        title: title.value,
        prompt: prompt.value,
        outward: outward.value,
        confidential: confidential.value,
        enabled: enabled.value,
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

  return {
    departments: outDepartments,
    employees: outEmployees,
    models: outModels,
    routines: outRoutines,
    demotedInternalModels,
  };
}
