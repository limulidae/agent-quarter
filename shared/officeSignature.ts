import type { OfficeState } from './types.js';

/**
 * Everything the 3D world is actually built from, as one comparable
 * string. State pushes arrive on every mutation (a theme colour
 * drag, an audit entry, a finished task's result text…); rebuilding
 * the whole Three.js world — every pod, label sprite and canvas
 * texture — for a change the office cannot show is the office's
 * biggest recurring cost. When this signature is unchanged, the
 * existing world is already correct and the rebuild is skipped.
 */
export function officeWorldSignature(
  state: OfficeState,
  floor: number | 'all',
  selectedId: string | null,
): string {
  return JSON.stringify([
    floor,
    selectedId,
    state.companyName ?? '',
    state.theme ?? null,
    state.departments.map((d) => [d.id, d.name, d.floor, d.color, d.description]),
    state.employees.map((e) => [
      e.id,
      e.name,
      e.title,
      e.departmentId,
      e.managerId,
      e.isLead,
      e.status,
      e.color,
      e.currentTaskId,
    ]),
    // Nameplates show the running/awaiting task title per employee.
    state.tasks
      .filter((task) => task.status === 'running' || task.status === 'awaiting_approval')
      .map((task) => [task.employeeId, task.title, task.status]),
    // Floor signs carry the pending-approval count.
    state.approvals.filter((a) => a.status === 'pending').map((a) => a.taskId),
  ]);
}
