import type { Employee } from './types.js';

/** Root id for the boss in the org tree. */
export const BOSS_ID = '__boss__';

/**
 * Children map for the org tree. Employees whose manager is missing,
 * themselves, or unreachable from the boss (reporting loop in old data)
 * are re-attached under the boss so nobody disappears.
 */
export function buildOrgChildren(employees: Employee[]): Map<string, Employee[]> {
  const byId = new Map(employees.map((e) => [e.id, e]));
  const children = new Map<string, Employee[]>();
  for (const e of employees) {
    const parent = e.managerId && byId.has(e.managerId) && e.managerId !== e.id ? e.managerId : BOSS_ID;
    const list = children.get(parent) ?? [];
    list.push(e);
    children.set(parent, list);
  }
  for (const list of children.values()) {
    list.sort((a, b) => Number(b.isLead) - Number(a.isLead) || a.name.localeCompare(b.name));
  }
  const reachable = new Set<string>([BOSS_ID]);
  const walk = (id: string) => {
    for (const c of children.get(id) ?? []) {
      if (!reachable.has(c.id)) {
        reachable.add(c.id);
        walk(c.id);
      }
    }
  };
  walk(BOSS_ID);
  for (const e of employees) {
    if (!reachable.has(e.id)) {
      const old = children.get(e.managerId ?? '');
      if (old)
        children.set(
          e.managerId ?? '',
          old.filter((x) => x.id !== e.id),
        );
      const list = children.get(BOSS_ID) ?? [];
      list.push(e);
      children.set(BOSS_ID, list);
      reachable.add(e.id);
      walk(e.id);
    }
  }
  return children;
}

/** Ancestor chain from the boss down to (and including) the employee. */
export function ancestorsOf(
  employees: Employee[],
  children: Map<string, Employee[]>,
  employeeId: string,
): string[] {
  const parentOf = new Map<string, string>();
  for (const [parent, kids] of children) {
    for (const kid of kids) parentOf.set(kid.id, parent);
  }
  if (!employees.some((e) => e.id === employeeId)) return [BOSS_ID];
  const chain: string[] = [];
  const seen = new Set<string>();
  let cur: string | undefined = employeeId;
  while (cur && cur !== BOSS_ID && !seen.has(cur)) {
    seen.add(cur);
    chain.unshift(cur);
    cur = parentOf.get(cur);
  }
  return [BOSS_ID, ...chain];
}

/**
 * Ids visible in the focused org view: the focus node plus `depth` levels
 * of reports below it (default 2). The whole company is never shown at
 * once by default; deeper people are reached by refocusing.
 */
export function focusedSubtreeIds(
  children: Map<string, Employee[]>,
  focusId: string,
  depth = 2,
): Set<string> {
  const visible = new Set<string>([focusId]);
  let frontier = [focusId];
  for (let level = 0; level < depth; level++) {
    const next: string[] = [];
    for (const id of frontier) {
      for (const kid of children.get(id) ?? []) {
        if (!visible.has(kid.id)) {
          visible.add(kid.id);
          next.push(kid.id);
        }
      }
    }
    frontier = next;
  }
  return visible;
}

/** Total reports under a node (all depths), cycle-guarded. */
export function reportCount(children: Map<string, Employee[]>, id: string): number {
  const seen = new Set<string>();
  const count = (nodeId: string): number =>
    (children.get(nodeId) ?? []).reduce((sum, c) => {
      if (seen.has(c.id)) return sum;
      seen.add(c.id);
      return sum + 1 + count(c.id);
    }, 0);
  return count(id);
}
