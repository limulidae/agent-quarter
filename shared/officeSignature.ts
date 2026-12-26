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
  locale: 'en' | 'zh-TW' = 'en',
): string {
  return JSON.stringify([
    floor,
    selectedId,
    locale,
    state.companyName ?? '',
    state.theme ?? null,
    state.departments.map((d) => [d.id, d.name, d.floor, d.color, d.description, d.confidentialOnlyInternal]),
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
      e.defaultModelId,
      e.modelName ?? '',
    ]),
    // Nameplates + desk monitors show the active task per employee
    // (title masked for confidential work in the renderer).
    state.tasks
      .filter(
        (task) =>
          task.status === 'running' ||
          task.status === 'awaiting_approval' ||
          task.status === 'queued' ||
          task.status === 'needs_verification',
      )
      .map((task) => [
        task.employeeId,
        task.title,
        task.status,
        task.phase,
        task.confidential,
        task.modelUsedId,
        task.modelOverrideId,
      ]),
    state.models.map((m) => [m.id, m.name, m.model]),
    // Floor signs carry the pending-approval count.
    state.approvals.filter((a) => a.status === 'pending').map((a) => a.taskId),
  ]);
}
