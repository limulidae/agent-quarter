import type { Department, Employee, ModelConfig, Task } from '../shared/types.js';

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
    .filter((m): m is ModelConfig => !!m);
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
