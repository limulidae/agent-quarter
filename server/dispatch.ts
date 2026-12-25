import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Task, TaskPhase } from '../shared/types.js';
import { parseExecuteReport, runAdapter } from './adapters.js';
import { isInsideAllowlist, type AppConfig } from './config.js';
import { resolveCandidates } from './routing.js';
import type { Store } from './store.js';

export function newId(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

export interface CreateTaskInput {
  title: string;
  prompt: string;
  employeeId: string;
  outward?: boolean;
  confidential?: boolean;
  modelOverrideId?: string | null;
  source?: 'manual' | 'routine';
  routineId?: string | null;
}

/**
 * Create a task. Ordinary tasks dispatch immediately. Outward actions
 * (send mail, comment, merge, print) run in two phases:
 *   1. draft   — the agent produces the exact draft/plan, no outward effect
 *   2. execute — only after the boss approves the visible draft
 */
export function createTask(store: Store, config: AppConfig, input: CreateTaskInput): Task {
  const employee = store.state.employees.find((e) => e.id === input.employeeId);
  if (!employee) throw new Error(`Employee not found: ${input.employeeId}`);
  const now = new Date().toISOString();
  const outward = input.outward ?? false;
  const task: Task = {
    id: newId('task'),
    title: input.title,
    prompt: input.prompt,
    employeeId: employee.id,
    departmentId: employee.departmentId,
    status: 'queued',
    outward,
    confidential: input.confidential ?? false,
    modelOverrideId: input.modelOverrideId ?? null,
    modelUsedId: null,
    phase: outward ? 'draft' : 'execute',
    draft: null,
    draftModelUsedId: null,
    draftIsMock: false,
    result: null,
    resultIsMock: false,
    error: null,
    source: input.source ?? 'manual',
    routineId: input.routineId ?? null,
    createdAt: now,
    updatedAt: now,
  };
  if (outward) {
    // Warn up front when this employee could never execute the outward
    // action (chat-only/mock only), instead of after approval (#20).
    const department = store.state.departments.find((d) => d.id === employee.departmentId);
    const demoMode = config.setup?.provider === 'demo';
    const { candidates } = department
      ? resolveCandidates(employee, department, task, store.state.models)
      : { candidates: [] };
    const toolCapable = candidates.some((m) => m.adapter !== 'mock' && m.adapter !== 'openai-compatible');
    if (demoMode || !toolCapable) {
      task.error = demoMode
        ? 'Heads-up: demo mode cannot perform outward actions. The draft will wait for approval until a real AI service with tools is connected.'
        : `Heads-up: ${employee.name} runs on a chat-only AI service with no tools, so this outward action cannot be executed yet. The draft will wait until the employee gets a CLI runtime (Claude Code, Cursor, Antigravity).`;
    }
  }
  store.state.tasks.unshift(task);
  store.audit(
    'task.created',
    `${employee.name} ← 「${task.title}」${outward ? ' (outward action, draft first)' : ''}`,
  );
  store.save();
  void runTask(store, config, task.id);
  return task;
}

/**
 * Per-employee FIFO queue: one running task per employee. Additional
 * dispatches (manual, routine, or approval execute phase) wait with visible
 * `queued` status instead of running concurrently in the same workspace.
 * Different employees still run in parallel.
 */
const employeeChains = new Map<string, Promise<void>>();
const scheduledTasks = new Map<string, Promise<void>>();

export function runTask(store: Store, config: AppConfig, taskId: string): Promise<void> {
  const existing = scheduledTasks.get(taskId);
  if (existing) return existing;
  const task = store.state.tasks.find((t) => t.id === taskId);
  if (!task || task.status === 'running') return Promise.resolve();
  const employeeId = task.employeeId;
  const previous = employeeChains.get(employeeId) ?? Promise.resolve();
  const next = previous
    .catch(() => undefined)
    .then(() => runTaskNow(store, config, taskId))
    .catch((err) => {
      const t = store.state.tasks.find((x) => x.id === taskId);
      if (t && (t.status === 'running' || t.status === 'queued')) {
        t.status = 'failed';
        t.error = `Dispatch error: ${String(err instanceof Error ? err.message : err)}`;
        t.updatedAt = new Date().toISOString();
        const employee = store.state.employees.find((e) => e.id === t.employeeId);
        if (employee && employee.currentTaskId === t.id) {
          employee.status = 'error';
          employee.currentTaskId = null;
        }
        store.audit('task.failed', `"${t.title}": ${t.error}`);
        store.save();
      }
    })
    .finally(() => {
      scheduledTasks.delete(taskId);
      if (employeeChains.get(employeeId) === next) employeeChains.delete(employeeId);
    });
  employeeChains.set(employeeId, next);
  scheduledTasks.set(taskId, next);
  return next;
}

async function runTaskNow(store: Store, config: AppConfig, taskId: string): Promise<void> {
  const task = store.state.tasks.find((t) => t.id === taskId);
  if (!task || task.status === 'running') return;
  const employee = store.state.employees.find((e) => e.id === task.employeeId);
  const department = store.state.departments.find((d) => d.id === task.departmentId);
  if (!employee || !department) {
    // Never leave a task queued forever because its employee/department was
    // deleted or removed by an import: fail it visibly and close approvals.
    const missing = !employee ? `employee ${task.employeeId}` : `department ${task.departmentId}`;
    task.status = 'failed';
    task.error = `Cannot run: ${missing} no longer exists (deleted or removed by config import)`;
    task.updatedAt = new Date().toISOString();
    for (const approval of store.state.approvals) {
      if (approval.taskId === task.id && approval.status === 'pending') {
        approval.status = 'rejected';
        approval.decidedAt = task.updatedAt;
      }
    }
    store.audit('task.failed', `"${task.title}": ${task.error}`);
    store.save();
    return;
  }
  const phase: TaskPhase = task.phase;

  const fail = (message: string) => {
    task.status = 'failed';
    task.error = message;
    task.updatedAt = new Date().toISOString();
    employee.status = 'error';
    employee.currentTaskId = null;
    store.audit('task.failed', `"${task.title}"${phase === 'draft' ? ' (draft phase)' : ''}: ${message}`);
    store.save();
  };

  const needsVerification = (message: string, result: string | null, resultIsMock: boolean) => {
    task.status = 'needs_verification';
    task.result = result;
    task.resultIsMock = resultIsMock;
    task.error = message;
    task.updatedAt = new Date().toISOString();
    employee.status = 'error';
    employee.currentTaskId = null;
    store.audit('task.needs_verification', `"${task.title}": ${message}`);
    store.save();
  };

  const demoMode = config.setup?.provider === 'demo';
  let { candidates, error } = resolveCandidates(employee, department, task, store.state.models);
  if (demoMode) {
    // Demo mode must never run a real agent, spend quota, or act outward,
    // no matter what model each employee is assigned to (seed employees
    // ship assigned to real CLIs). Force the mock adapter for everyone.
    const mock =
      store.state.models.find((m) => m.adapter === 'mock') ??
      ({ id: 'mock', name: 'Mock (demo)', adapter: 'mock', model: '', internal: true } as const);
    candidates = [mock];
    error = null;
  }
  if (error || candidates.length === 0) {
    fail(error ?? 'No usable model');
    return;
  }
  // Outward execute phase: exactly one attempt, never a fallback retry.
  // If the first runtime fails or times out, the action may already have
  // happened; retrying on another model could send/comment/merge twice.
  const outwardExecute = task.outward && phase === 'execute';
  if (outwardExecute) {
    // Tool-less runtimes (chat API, mock/demo) cannot perform an outward
    // action at all. Skipping them BEFORE anything runs is safe — nothing
    // has been attempted yet — so an employee whose default is chat-only
    // but whose fallback is a CLI still executes via the CLI (#20).
    const toolCapable = candidates.filter((m) => m.adapter !== 'mock' && m.adapter !== 'openai-compatible');
    if (toolCapable.length === 0) {
      // Nothing was attempted and nothing was sent. Do not spend the
      // approval into a dead end: return the task to awaiting_approval
      // with a fresh pending approval so the user can fix the setup
      // (connect a CLI runtime / leave demo mode) and approve the same
      // draft again. The draft is preserved verbatim.
      const first = candidates[0];
      const realDraft = task.draft !== null && !task.draftIsMock;
      task.status = 'awaiting_approval';
      task.error =
        first?.adapter === 'mock'
          ? realDraft
            ? 'This approved draft was written by a real AI, but only demo mode is available now, so nothing was sent. Your draft is preserved: reconnect your AI service, then approve again.'
            : 'Demo mode: nothing was actually sent, commented, merged, or printed. Connect a real AI service with tools, then approve again.'
          : `"${first?.name ?? 'This AI service'}" is a chat-only AI service with no tools, so it cannot actually send, comment, merge, or print. Nothing was performed. Give this employee a CLI runtime (Claude Code, Cursor, Antigravity), then approve again.`;
      task.updatedAt = new Date().toISOString();
      employee.status = 'waiting';
      employee.currentTaskId = null;
      if (!store.state.approvals.some((a) => a.taskId === task.id && a.status === 'pending')) {
        store.state.approvals.unshift({
          id: newId('approval'),
          taskId: task.id,
          status: 'pending',
          createdAt: task.updatedAt,
          decidedAt: null,
        });
      }
      store.audit(
        'task.awaiting_approval',
        `"${task.title}" cannot execute yet (no tool-capable runtime); draft preserved, awaiting a fresh approval`,
      );
      store.save();
      return;
    }
    if (toolCapable[0].id !== candidates[0].id) {
      store.audit(
        'task.execute_model_skipped',
        `"${task.title}": skipped tool-less "${candidates[0].name}" for execute phase, using "${toolCapable[0].name}" (nothing had been attempted yet)`,
      );
    }
    candidates = toolCapable.slice(0, 1);
  }

  // Draft phase runs in the employee workspace by default (allowlist-checked,
  // read-only tools) so it can see the repo/PR context it must draft about.
  // Set draftUseEmployeeWorkspace:false in config.local.json to isolate
  // drafts in an empty directory instead.
  const useIsolatedDraftDir = phase === 'draft' && !config.draftUseEmployeeWorkspace;
  const cwd = useIsolatedDraftDir
    ? join(config.dataDir, 'draft-workspaces', task.id)
    : employee.workspace || join(config.dataDir, 'workspaces', employee.id);
  if (!useIsolatedDraftDir && !isInsideAllowlist(cwd, config.workspaces)) {
    fail(`Employee workspace is not in the allowlist: ${cwd} (add it to workspaces in config.local.json)`);
    return;
  }
  mkdirSync(cwd, { recursive: true });

  task.status = 'running';
  employee.status = 'working';
  employee.currentTaskId = task.id;
  task.updatedAt = new Date().toISOString();
  store.save();

  const failures: string[] = [];
  for (const model of candidates) {
    task.modelUsedId = model.id;
    store.save();
    const result = await runAdapter(config, model, employee, task, cwd);
    if (result.ok) {
      const isMock = model.adapter === 'mock';
      // Mock output is always labeled, and a mock fallback after a real
      // failure says so explicitly — never a silent fake completion.
      const mockNote =
        isMock && failures.length > 0
          ? `[Warning: real model failed (${failures.join('; ')}). Below is fake output from your explicitly configured mock fallback, not real work.]\n`
          : '';
      if (phase === 'draft') {
        task.draft = mockNote + result.output;
        task.draftModelUsedId = model.id;
        task.draftIsMock = isMock;
        task.status = 'awaiting_approval';
        employee.status = 'waiting';
        employee.currentTaskId = null;
        task.updatedAt = new Date().toISOString();
        store.state.approvals.unshift({
          id: newId('approval'),
          taskId: task.id,
          status: 'pending',
          createdAt: new Date().toISOString(),
          decidedAt: null,
        });
        store.audit(
          'task.draft_ready',
          `"${task.title}" draft ready (${model.name}${isMock ? ', mock' : ''}), awaiting approval`,
        );
        store.save();
        return;
      }
      if (task.outward) {
        // Exit code 0 is not proof the outward action happened (a CLI can
        // exit 0 after reporting permission denied). Require the explicit
        // AQ_RESULT marker; without performed:true the task needs human
        // verification and must NOT fall back to another model (that could
        // perform the action twice).
        const report = parseExecuteReport(result.output);
        if (report.performed !== true) {
          task.status = 'needs_verification';
          task.result = mockNote + result.output;
          task.resultIsMock = isMock;
          task.error =
            report.performed === false
              ? `Execute phase reported the outward action did NOT happen${report.evidence ? `: ${report.evidence}` : ''}. Verify manually before retrying.`
              : 'Execute phase ended without an AQ_RESULT performed:true marker, so there is no proof the outward action happened. Verify manually; not marked done.';
          employee.status = 'error';
          employee.currentTaskId = null;
          task.updatedAt = new Date().toISOString();
          store.audit('task.needs_verification', `"${task.title}": ${task.error}`);
          store.save();
          return;
        }
      }
      task.status = 'done';
      task.result = mockNote + result.output;
      task.resultIsMock = isMock;
      task.error = null;
      employee.status = store.state.tasks.some(
        (t) => t.employeeId === employee.id && t.id !== task.id && t.status === 'awaiting_approval',
      )
        ? 'waiting'
        : 'idle';
      employee.currentTaskId = null;
      task.updatedAt = new Date().toISOString();
      store.audit(
        isMock && failures.length > 0 ? 'task.done_mock_fallback' : 'task.done',
        `"${task.title}" completed by ${employee.name} via ${model.name}${isMock ? ' (mock, fake)' : ''}`,
      );
      store.save();
      return;
    }
    const message = `${model.name}: ${result.error ?? 'adapter failed'}`;
    failures.push(message);
    if (outwardExecute) {
      // Ambiguous outcome: the action may or may not have happened before
      // the failure/timeout. Do not retry on another model (could repeat
      // the outward action); a human must check first.
      needsVerification(
        `The execute phase failed (${message}). The outward action may already have happened, so it was NOT retried automatically. Check whether it went through before approving or dispatching again.`,
        result.output || null,
        model.adapter === 'mock',
      );
      return;
    }
    store.audit('task.fallback', `「${task.title}」${message}`);
    store.save();
  }

  fail(failures.join('; ') || 'All models failed');
}

export function decideApproval(store: Store, config: AppConfig, taskId: string, approve: boolean): Task {
  const task = store.state.tasks.find((t) => t.id === taskId);
  if (!task) throw new Error(`Task not found: ${taskId}`);
  const approval = store.state.approvals.find((a) => a.taskId === taskId && a.status === 'pending');
  if (!approval) throw new Error('This task has no pending approval');
  const employee = store.state.employees.find((e) => e.id === task.employeeId);
  const department = store.state.departments.find((d) => d.id === task.departmentId);
  if (approve && (!employee || !department)) {
    const missing = !employee ? `employee ${task.employeeId}` : `department ${task.departmentId}`;
    approval.status = 'rejected';
    approval.decidedAt = new Date().toISOString();
    task.status = 'failed';
    task.error = `Cannot execute approved draft: ${missing} no longer exists (deleted or removed by config import)`;
    task.updatedAt = approval.decidedAt;
    store.audit('task.failed', `"${task.title}": ${task.error}`);
    store.save();
    throw new Error(task.error);
  }
  approval.status = approve ? 'approved' : 'rejected';
  approval.decidedAt = new Date().toISOString();
  task.updatedAt = new Date().toISOString();

  if (!approve) {
    task.status = 'rejected';
    if (employee && employee.currentTaskId === null) employee.status = 'idle';
    store.audit('approval.rejected', `Rejected draft of "${task.title}"; no outward action taken`);
    store.save();
    return task;
  }

  if (!task.draft) {
    // Legacy task approved before drafts existed: run the draft phase first,
    // then it returns to the queue with a visible draft for a fresh decision.
    task.phase = 'draft';
    task.status = 'queued';
    store.audit(
      'approval.approved',
      `Approved "${task.title}" to start drafting (legacy task had no draft; approve again to execute)`,
    );
    store.save();
    void runTask(store, config, task.id);
    return task;
  }

  task.phase = 'execute';
  task.status = 'queued';
  task.error = null;
  store.audit('approval.approved', `Approved draft of "${task.title}"; executing`);
  store.save();
  void runTask(store, config, task.id);
  return task;
}

/**
 * "Approve again" for an outward task stuck in needs_verification (#20):
 * creates a fresh pending approval for the same preserved draft so the
 * user can fix the setup and re-approve, instead of copying the draft
 * into a new task by hand. The previous error stays visible until the
 * new decision, and the UI warns to check whether the action already
 * happened before approving again (ambiguous execute outcomes).
 */
export function retryApproval(store: Store, taskId: string): Task {
  const task = store.state.tasks.find((t) => t.id === taskId);
  if (!task) throw new Error(`Task not found: ${taskId}`);
  if (!task.outward || !task.draft) {
    throw new Error('Only an outward task with a preserved draft can be approved again.');
  }
  if (task.status !== 'needs_verification') {
    throw new Error(`This task is ${task.status}, not needs_verification; nothing to approve again.`);
  }
  if (store.state.approvals.some((a) => a.taskId === task.id && a.status === 'pending')) {
    task.status = 'awaiting_approval';
    store.save();
    return task;
  }
  task.phase = 'execute';
  task.status = 'awaiting_approval';
  task.updatedAt = new Date().toISOString();
  store.state.approvals.unshift({
    id: newId('approval'),
    taskId: task.id,
    status: 'pending',
    createdAt: task.updatedAt,
    decidedAt: null,
  });
  const employee = store.state.employees.find((e) => e.id === task.employeeId);
  if (employee && employee.currentTaskId === null) employee.status = 'waiting';
  store.audit('approval.retry', `Fresh approval created for "${task.title}" (same draft, approve again)`);
  store.save();
  return task;
}
