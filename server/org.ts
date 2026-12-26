import type { Employee, OfficeState, Routine } from '../shared/types.js';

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

/**
 * Pin the confidential (internal-only) mark onto routines themselves
 * (#95). A routine created under a confidential department usually has
 * `confidential: false` and relies on the department flag — routing and
 * the architect summary re-read that flag through the routine's current
 * employee, so any manual path that takes the routine out from under
 * the flag (reassign, employee move, relaxing the rule, deleting the
 * department) must stamp the routine first, or its next firing quietly
 * runs on outside models and its prompt stops being redacted. Returns
 * the names pinned (already-confidential routines are left alone).
 */
export function pinRoutinesConfidential(
  routines: Routine[],
  audit?: (action: string, detail: string) => void,
  reason?: string,
): string[] {
  const pinned: string[] = [];
  for (const routine of routines) {
    if (routine.confidential) continue;
    routine.confidential = true;
    pinned.push(routine.name);
    audit?.(
      'routine.kept_confidential',
      `"${routine.name}" stays internal-only${reason ? `: ${reason}` : ''}`,
    );
  }
  return pinned;
}

/**
 * Move an employee to another department, taking their not-yet-finished
 * tasks along. Routing reads the task's department for the confidential
 * (internal-only) rule and allowed runtimes, so a task left pointing at
 * the old department would keep the old policy: moving INTO a
 * confidential department would still run on outside models, and moving
 * OUT would lose the internal-only stamp if that department later
 * changes. Leaving a confidential department pins `confidential` on the
 * task itself, same as the department-delete cascade.
 */
export function moveEmployeeToDepartment(
  state: OfficeState,
  employee: Employee,
  newDepartmentId: string,
  audit: (action: string, detail: string) => void,
): void {
  const oldDepartment = state.departments.find((d) => d.id === employee.departmentId);
  const newDepartment = state.departments.find((d) => d.id === newDepartmentId);
  employee.departmentId = newDepartmentId;
  if (!oldDepartment || !newDepartment || oldDepartment.id === newDepartment.id) return;
  // #95: the employee's routines were protected by the old department's
  // flag alone; leaving for an open department pins the mark on them.
  if (oldDepartment.confidentialOnlyInternal && !newDepartment.confidentialOnlyInternal) {
    pinRoutinesConfidential(
      (state.routines ?? []).filter((r) => r.employeeId === employee.id),
      audit,
      `${employee.name} moved from confidential department ${oldDepartment.name} to ${newDepartment.name}, but this routine started under that rule`,
    );
  }
  const now = new Date().toISOString();
  for (const task of state.tasks) {
    if (task.employeeId !== employee.id) continue;
    // A running DRAFT has not acted yet: its execute phase re-resolves
    // routing after approval, so it must follow the employee too, or
    // moving into a confidential department still executes outside.
    const follows =
      task.status === 'queued' ||
      task.status === 'awaiting_approval' ||
      task.status === 'needs_verification' ||
      (task.status === 'running' && task.phase === 'draft');
    if (!follows) continue;
    task.departmentId = newDepartment.id;
    if (oldDepartment.confidentialOnlyInternal) task.confidential = true;
    task.updatedAt = now;
    audit(
      'task.reassigned',
      `"${task.title}" moved with ${employee.name} from ${oldDepartment.name} to ${newDepartment.name}` +
        (oldDepartment.confidentialOnlyInternal ? ' (kept confidential: internal models only)' : ''),
    );
  }
}

export interface DepartmentDeletionSummary {
  departmentName: string;
  deletedEmployees: string[];
  cancelledTasks: string[];
  movedTasks: string[];
  disabledRoutines: string[];
  reassignedReports: string[];
}

/**
 * Delete a department together with its employees (Santino's request:
 * deleting a department deletes its people too, after an explicit
 * confirmation in the UI naming everyone affected).
 *
 * Safety rules:
 * - A task that is actually running blocks the deletion: an outward
 *   execute phase may already be sending/commenting, and deleting the
 *   employee mid-run could not recall it. The caller surfaces the error.
 * - Queued / awaiting-approval tasks of deleted employees are cancelled
 *   visibly (failed with a plain reason) and their pending approvals are
 *   closed, never orphaned — UNLESS an earlier execute attempt may
 *   already have acted (executeAttempted): cancelling those here would
 *   erase the may-have-acted warning and invite redoing the outward
 *   action by hand, so they block the deletion like
 *   needs_verification does (cancelTask preserves the warning when the
 *   boss resolves them one by one).
 * - Routines assigned to deleted employees are disabled (kept for the
 *   record, scheduler skips them) with an audit entry.
 * - Employees in other departments who reported to a deleted manager move
 *   up to the first surviving manager in the chain, or to the boss.
 * Returns an error string when blocked, otherwise the summary.
 */
export function deleteDepartmentCascade(
  state: OfficeState,
  departmentId: string,
  audit: (action: string, detail: string) => void,
): { error: string } | { summary: DepartmentDeletionSummary } {
  const department = state.departments.find((d) => d.id === departmentId);
  if (!department) return { error: 'Department not found' };
  const members = state.employees.filter((e) => e.departmentId === departmentId);
  const memberIds = new Set(members.map((e) => e.id));

  const running = state.tasks.filter(
    (t) => (memberIds.has(t.employeeId) || t.departmentId === departmentId) && t.status === 'running',
  );
  if (running.length > 0) {
    const names = running.map((t) => `"${t.title}"`).join(', ');
    return {
      error:
        `Cannot delete ${department.name} yet: ${running.length} task(s) are running right now (${names}). ` +
        'Wait for them to finish, then delete again — a running outward action cannot be recalled.',
    };
  }

  // A needs_verification task may already have acted outward; deleting
  // its employee would strand the check/approve-again path. Resolve it
  // first (Approvals tab), then delete.
  const unverified = state.tasks.filter(
    (t) => memberIds.has(t.employeeId) && t.status === 'needs_verification',
  );
  if (unverified.length > 0) {
    const names = unverified.map((t) => `"${t.title}"`).join(', ');
    return {
      error:
        `Cannot delete ${department.name} yet: ${unverified.length} task(s) may already have acted and ` +
        `need checking first (${names}). Resolve them in the Approvals tab, then delete again.`,
    };
  }

  // Same may-have-acted rule for tasks parked back in
  // awaiting_approval (or queued) after an execute attempt: the
  // cascade below would cancel them with a plain "department deleted"
  // reason, wiping the warning that the outward action may already
  // have happened. Block and name them instead — including tasks
  // created in this department whose employee record is already gone
  // (the cascade cancels those too). Tasks whose employee merely
  // moved away are not blocked: they move with the employee, warning
  // intact.
  const knownEmployeeIds = new Set(state.employees.map((e) => e.id));
  const attempted = state.tasks.filter(
    (t) =>
      t.executeAttempted &&
      (t.status === 'queued' || t.status === 'awaiting_approval') &&
      (memberIds.has(t.employeeId) ||
        (t.departmentId === departmentId && !knownEmployeeIds.has(t.employeeId))),
  );
  if (attempted.length > 0) {
    const names = attempted.map((t) => `"${t.title}"`).join(', ');
    return {
      error:
        `Cannot delete ${department.name} yet: ${attempted.length} task(s) may already have performed ` +
        `their outward action in an earlier attempt (${names}). Check whether each one went through, ` +
        'resolve them in the Approvals tab (cancel, or approve again only if it did not happen), ' +
        'then delete again — deleting now would erase that warning.',
    };
  }

  const now = new Date().toISOString();
  const cancelledTasks: string[] = [];
  for (const task of state.tasks) {
    if (!memberIds.has(task.employeeId)) continue;
    if (task.status === 'queued' || task.status === 'awaiting_approval') {
      task.status = 'failed';
      task.error = `Cancelled: department ${department.name} and its employees were deleted.`;
      task.updatedAt = now;
      cancelledTasks.push(task.title);
      for (const approval of state.approvals) {
        if (approval.taskId === task.id && approval.status === 'pending') {
          approval.status = 'rejected';
          approval.decidedAt = now;
        }
      }
      audit('task.cancelled', `"${task.title}" cancelled: department ${department.name} deleted`);
    }
  }

  // Tasks created in this department whose employee has since moved away
  // (#35): follow the employee to their present department instead of
  // stranding an awaiting-approval draft in a deleted department. Leaving
  // a confidential department keeps the internal-only rule on the task.
  const movedTasks: string[] = [];
  const employeeById = new Map(state.employees.map((e) => [e.id, e]));
  for (const task of state.tasks) {
    if (task.departmentId !== departmentId || memberIds.has(task.employeeId)) continue;
    if (
      task.status !== 'queued' &&
      task.status !== 'awaiting_approval' &&
      task.status !== 'needs_verification'
    )
      continue;
    const employee = employeeById.get(task.employeeId);
    if (!employee) {
      // Employee record already gone: cancel rather than strand (#35).
      task.status = 'failed';
      task.error = `Cancelled: department ${department.name} was deleted and its employee no longer exists.`;
      task.updatedAt = now;
      cancelledTasks.push(task.title);
      audit('task.cancelled', `"${task.title}" cancelled: department ${department.name} deleted`);
      continue;
    }
    task.departmentId = employee.departmentId;
    if (department.confidentialOnlyInternal) task.confidential = true;
    task.updatedAt = now;
    movedTasks.push(task.title);
    audit(
      'task.reassigned',
      `"${task.title}" moved with ${employee.name} out of deleted department ${department.name}` +
        (department.confidentialOnlyInternal ? ' (kept confidential: internal models only)' : ''),
    );
  }

  // #95: routines survive department deletion as disabled records. If
  // the department was confidential, pin the mark on them first — the
  // flag that protected them is about to disappear, and a later
  // re-enable/reassign must not run them on outside models.
  if (department.confidentialOnlyInternal) {
    pinRoutinesConfidential(
      state.routines.filter((r) => memberIds.has(r.employeeId)),
      audit,
      `department ${department.name} was deleted, but this routine started under its confidential rule`,
    );
  }
  const disabledRoutines: string[] = [];
  for (const routine of state.routines) {
    if (memberIds.has(routine.employeeId) && routine.enabled) {
      routine.enabled = false;
      disabledRoutines.push(routine.name);
      audit(
        'routine.disabled',
        `"${routine.name}" disabled: its employee was deleted with department ${department.name}`,
      );
    }
  }

  // Reports outside the department move up past deleted managers.
  const byId = new Map(state.employees.map((e) => [e.id, e]));
  const reassignedReports: string[] = [];
  for (const employee of state.employees) {
    if (memberIds.has(employee.id) || !employee.managerId || !memberIds.has(employee.managerId)) continue;
    let managerId: string | null = employee.managerId;
    const seen = new Set<string>();
    while (managerId && memberIds.has(managerId) && !seen.has(managerId)) {
      seen.add(managerId);
      managerId = byId.get(managerId)?.managerId ?? null;
    }
    employee.managerId = managerId && !memberIds.has(managerId) ? managerId : null;
    reassignedReports.push(employee.name);
    audit(
      'employee.reassigned',
      `${employee.name} now reports to ${employee.managerId ? (byId.get(employee.managerId)?.name ?? 'the boss') : 'the boss'} (manager deleted with ${department.name})`,
    );
  }

  state.employees = state.employees.filter((e) => !memberIds.has(e.id));
  state.departments = state.departments.filter((d) => d.id !== departmentId);
  const summary: DepartmentDeletionSummary = {
    departmentName: department.name,
    deletedEmployees: members.map((m) => m.name),
    cancelledTasks,
    movedTasks,
    disabledRoutines,
    reassignedReports,
  };
  audit(
    'department.deleted',
    `Deleted department ${department.name} with ${members.length} employee(s)` +
      (members.length ? ` (${summary.deletedEmployees.join(', ')})` : '') +
      (cancelledTasks.length ? `; cancelled ${cancelledTasks.length} task(s)` : '') +
      (movedTasks.length ? `; moved ${movedTasks.length} task(s) with their employees` : '') +
      (disabledRoutines.length ? `; disabled ${disabledRoutines.length} routine(s)` : ''),
  );
  return { summary };
}

/**
 * Turning a department's confidential (internal-only) rule OFF must not
 * strip protection from work already in flight: those tasks were created
 * under the rule (usually with task.confidential=false, relying on the
 * department flag), and routing re-reads the flag at dispatch/execute
 * time. Pin `confidential` on every active task first — same stamp as
 * leaving or deleting a confidential department — so only NEW tasks get
 * the relaxed policy. Returns how many tasks were pinned.
 */
export function pinConfidentialBeforeRelax(
  state: OfficeState,
  department: { id: string; name: string },
  audit: (action: string, detail: string) => void,
): number {
  const now = new Date().toISOString();
  let pinned = 0;
  let finishedPinned = 0;
  for (const task of state.tasks) {
    if (task.departmentId !== department.id || task.confidential) continue;
    const active =
      task.status === 'queued' ||
      task.status === 'running' ||
      task.status === 'awaiting_approval' ||
      task.status === 'needs_verification';
    // Finished tasks are pinned too (round 20): legacy tasks created
    // before the creation-time stamp rely on the department flag, and
    // history export reads it — relaxing the department must not make
    // confidential history export as not confidential.
    task.confidential = true;
    task.updatedAt = now;
    if (!active) {
      finishedPinned += 1;
      continue;
    }
    pinned += 1;
    audit(
      'task.kept_confidential',
      `"${task.title}" stays internal-only: ${department.name} stopped being a confidential department, but this task started under that rule`,
    );
  }
  if (finishedPinned > 0) {
    audit(
      'task.kept_confidential',
      `${finishedPinned} finished task(s) in ${department.name} keep their confidential mark in history export`,
    );
  }
  const memberIds = new Set(
    (state.employees ?? []).filter((e) => e.departmentId === department.id).map((e) => e.id),
  );
  pinned += pinRoutinesConfidential(
    (state.routines ?? []).filter((r) => memberIds.has(r.employeeId)),
    audit,
    `${department.name} stopped being a confidential department, but this routine started under that rule`,
  ).length;
  return pinned;
}
