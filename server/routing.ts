import type { Department, Employee, ModelConfig, Task } from '../shared/types.js';

/**
 * An internal model entry is only usable when it is fully configured.
 * An empty model name would make a CLI (e.g. OpenCode) fall back to its own
 * default — which may be an external model — so confidential work must never
 * dispatch through an unconfigured internal entry. Returns an error message
 * or null when the entry is configured (mock is exempt: it never leaves).
 */
export function internalModelConfigError(model: ModelConfig): string | null {
  if (!model.internal || model.adapter === 'mock') return null;
  if (!model.model.trim()) {
    return `Internal model "${model.name}" is not configured: set its exact model name first (an empty name would fall back to the runtime default, which may be external)`;
  }
  if (model.adapter === 'openai-compatible' && !(model.endpoint ?? '').trim()) {
    return `Internal model "${model.name}" is not configured: set its endpoint first`;
  }
  return null;
}

/**
 * A model name is passed to CLIs as the value after `--model`. A name that
 * starts with `-` (e.g. `--dangerously-skip-permissions`) is flag injection
 * waiting for a runtime that parses it as its own option, and control
 * characters have no business in a model name at all. Empty is fine (CLI
 * default). Returns an error message or null.
 */
export function modelNameError(model: string): string | null {
  const trimmed = model.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('-')) {
    return `model name "${trimmed}" looks like a command-line flag, not a model name`;
  }
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return 'model name contains control characters';
  return null;
}

export interface RoutingResult {
  /** Ordered candidates to try: override/default first, then fallbacks. */
  candidates: ModelConfig[];
  error: string | null;
}

/**
 * Model routing + policy, enforced server-side:
 * - per-task override wins, then employee default, then fallback list
 * - employee allowed-model list restricts every candidate
 * - department allowed-adapter list restricts every candidate
 * - confidential tasks (or confidential departments) may only use internal models
 * An explicit override that violates policy is an error, never silently swapped.
 */
export function resolveCandidates(
  employee: Employee,
  department: Department,
  task: Pick<Task, 'confidential' | 'modelOverrideId'>,
  models: ModelConfig[],
): RoutingResult {
  const byId = new Map(models.map((m) => [m.id, m]));
  const confidential = task.confidential || department.confidentialOnlyInternal;

  const violation = (model: ModelConfig): string | null => {
    if (!employee.allowedModelIds.includes(model.id)) {
      return `Employee ${employee.name} is not allowed to use model "${model.name}"`;
    }
    if (department.allowedAdapters.length > 0 && !department.allowedAdapters.includes(model.adapter)) {
      return `Department ${department.name} does not allow the ${model.adapter} runtime`;
    }
    if (confidential && !model.internal) {
      return `Confidential tasks may only use internal models; "${model.name}" is not internal`;
    }
    // Unconfigured internal entries are blocked for every task, not just
    // confidential ones: an empty model name silently becomes the CLI's own
    // default, which may be an external model.
    const configError = internalModelConfigError(model);
    if (configError) return configError;
    if (model.adapter === 'openai-compatible' && (!model.model.trim() || !(model.endpoint ?? '').trim())) {
      return `Model "${model.name}" is not configured: set both model name and endpoint first`;
    }
    return null;
  };

  if (task.modelOverrideId) {
    const override = byId.get(task.modelOverrideId);
    if (!override) return { candidates: [], error: `Model override not found: ${task.modelOverrideId}` };
    const v = violation(override);
    if (v) return { candidates: [], error: v };
    const rest = [employee.defaultModelId, ...employee.fallbackModelIds]
      .map((id) => byId.get(id))
      .filter((m): m is ModelConfig => !!m && m.id !== override.id && !violation(m))
      // A real override must never silently degrade to mock via the default;
      // mock is only a fallback when explicitly listed in fallbackModelIds.
      .filter(
        (m) =>
          m.adapter !== 'mock' || override.adapter === 'mock' || employee.fallbackModelIds.includes(m.id),
      );
    return { candidates: [override, ...rest], error: null };
  }

  const ordered = [employee.defaultModelId, ...employee.fallbackModelIds]
    .map((id) => byId.get(id))
    .filter((m): m is ModelConfig => !!m)
    // Per-employee specific model (e.g. Grok via Cursor): clone the
    // default brain with that model name; fallbacks keep their own.
    .map((m, i) =>
      i === 0 && employee.modelName?.trim()
        ? { ...m, model: employee.modelName.trim(), name: `${m.name} · ${employee.modelName.trim()}` }
        : m,
    );
  const candidates = ordered.filter((m) => !violation(m));
  if (candidates.length === 0) {
    const first = ordered[0];
    return {
      candidates: [],
      error: first ? (violation(first) ?? 'No usable model') : 'Employee has no model configured',
    };
  }
  return { candidates, error: null };
}
