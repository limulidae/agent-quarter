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
      return `員工 ${employee.name} 不允許使用 model「${model.name}」`;
    }
    if (department.allowedAdapters.length > 0 && !department.allowedAdapters.includes(model.adapter)) {
      return `部門 ${department.name} 不允許使用 ${model.adapter} runtime`;
    }
    if (confidential && !model.internal) {
      return `機密任務只能使用公司內部 model，「${model.name}」不是內部 model`;
    }
    return null;
  };

  if (task.modelOverrideId) {
    const override = byId.get(task.modelOverrideId);
    if (!override) return { candidates: [], error: `找不到指定的 model：${task.modelOverrideId}` };
    const v = violation(override);
    if (v) return { candidates: [], error: v };
    const rest = [employee.defaultModelId, ...employee.fallbackModelIds]
      .map((id) => byId.get(id))
      .filter((m): m is ModelConfig => !!m && m.id !== override.id && !violation(m));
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
      error: first ? violation(first) ?? '沒有可用的 model' : '員工沒有設定任何 model',
    };
  }
  return { candidates, error: null };
}
