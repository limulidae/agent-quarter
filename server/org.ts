import type { Employee } from '../shared/types.js';

/**
 * Validate reporting lines: no self-manager, manager must exist, and no
 * cycles. A cycle (A manages B, B manages A) makes everyone in the loop
 * unreachable from the boss and they vanish from the org chart.
 * Returns a plain-language error or null.
 */
export function validateReportingLines(
  employees: Pick<Employee, 'id' | 'name' | 'managerId'>[],
): string | null {
  const byId = new Map(employees.map((e) => [e.id, e]));
  for (const e of employees) {
    if (!e.managerId) continue;
    if (e.managerId === e.id) return `${e.name} cannot be their own manager.`;
    if (!byId.has(e.managerId)) return `${e.name}'s manager does not exist.`;
  }
  for (const e of employees) {
    const seen = new Set<string>([e.id]);
    let cur = e.managerId ? byId.get(e.managerId) : undefined;
    while (cur) {
      if (seen.has(cur.id)) {
        return `Reporting loop detected involving ${cur.name}: managers must form a tree up to the boss, not a circle.`;
      }
      seen.add(cur.id);
      cur = cur.managerId ? byId.get(cur.managerId) : undefined;
    }
  }
  return null;
}
