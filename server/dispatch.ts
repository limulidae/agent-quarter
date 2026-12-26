import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  isActiveTask,
  MAX_CHAIN_HOPS,
  type Employee,
  type ModelConfig,
  type Task,
  type TaskPhase,
  type ThreadMessage,
} from '../shared/types.js';
import { parseExecuteReport, parseHandoff, resolveDraftPlan, runAdapter } from './adapters.js';
import { markServiceVerified, missingSpecificModels } from './services.js';
import { isDemoMode, isInsideAllowlist, type AppConfig } from './config.js';
import { resolveCandidates } from './routing.js';
import type { Store } from './store.js';

export function newId(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

/** A runtime that can actually perform an outward action (has tools). */
function isToolCapable(model: ModelConfig): boolean {
  return model.adapter !== 'mock' && model.adapter !== 'openai-compatible';
}

/**
 * A real (non-mock) runtime that may write a draft: chat APIs have no
 * tools, Claude Code/Cursor drafts are tool-restricted, and
 * Antigravity/Gemini/OpenCode drafts are blocked by default (#25/#29).
 */
function isRealDraftCapable(config: AppConfig, model: ModelConfig): boolean {
  return model.adapter !== 'mock' && resolveDraftPlan(config, model).kind !== 'blocked';
}

function blockedDraftNames(config: AppConfig, candidates: ModelConfig[]): string {
  return [
    ...new Set(
      candidates.filter((m) => isToolCapable(m) && !isRealDraftCapable(config, m)).map((m) => m.name),
    ),
  ].join(', ');
}

const MOCK_DRAFT_WAITING =
  'nothing was actually sent, commented, merged, or printed. This draft is pretend (demo), so it will never be executed as written. Connect a real AI service with tools, then approve again \u2014 a real draft will be written first for your approval.';

export interface CreateTaskInput {
  title: string;
  prompt: string;
  employeeId: string;
  outward?: boolean;
  confidential?: boolean;
  modelOverrideId?: string | null;
  source?: 'manual' | 'routine';
  routineId?: string | null;
  /** Boss-specified flow: who gets the work after this employee, in order. */
  flowEmployeeIds?: string[];
  /** Chain bookkeeping for hops after the first (set by handoff code). */
  chainId?: string;
  hopIndex?: number;
  thread?: ThreadMessage[];
  handoffNote?: string;
}

function threadMessage(
  kind: ThreadMessage['kind'],
  from: Employee | null,
  to: Employee | null,
  message: string,
  taskId: string,
): ThreadMessage {
  return {
    id: newId('msg'),
    at: new Date().toISOString(),
    kind,
    fromEmployeeId: from?.id ?? null,
    fromName: from?.name ?? 'Boss',
    toEmployeeId: to?.id ?? null,
    toName: to?.name ?? null,
    message: message.slice(0, 4000),
    taskId,
  };
}

/**
 * Why this colleague may not receive the work, or null when they may.
 * Confidential work only passes to someone whose routing actually
 * lands on an internal model — checked with the real router, so a
 * confidential department, an internal brain, and demo mode all count
 * exactly as they would at dispatch time.
 */
export function handoffRefusal(
  store: Store,
  confidential: boolean,
  fromEmployeeId: string,
  to: Employee,
): string | null {
  if (to.id === fromEmployeeId) return `${to.name} already has this work — pass it to a colleague.`;
  const department = store.state.departments.find((d) => d.id === to.departmentId);
  if (!department) return `${to.name}'s department no longer exists.`;
  if (confidential) {
    const { candidates, error } = resolveCandidates(
      to,
      department,
      { confidential: true, modelOverrideId: null },
      store.state.models,
    );
    if (error || candidates.length === 0) {
      return `This is confidential work, and ${to.name} cannot run it on an internal model (${error ?? 'no usable model'}), so it was not passed to them.`;
    }
  }
  return null;
}

/** Colleague names this employee may pass to, for the prompt. */
function handoffCandidateNames(store: Store, confidential: boolean, employee: Employee): string[] {
  return store.state.employees
    .filter((e) => !handoffRefusal(store, confidential, employee.id, e))
    .map((e) => e.name)
    .slice(0, 50);
}

/**
 * Create a task. Ordinary tasks dispatch immediately. Outward actions
 * (send mail, comment, merge, print) run in two phases:
 *   1. draft   — the agent produces the exact draft/plan, no outward effect
 *   2. execute — only after the boss approves the visible draft
 */
/** Hard ceiling on waiting/running work, enforced for every entry point. */
export const MAX_ACTIVE_TASKS = 500;

export function createTask(store: Store, config: AppConfig, input: CreateTaskInput): Task {
  const employee = store.state.employees.find((e) => e.id === input.employeeId);
  if (!employee) throw new Error(`Employee not found: ${input.employeeId}`);
  // The cap lives here, not in one route: redispatch, routines and
  // architect dispatches all funnel through createTask, so none of
  // them can pile up unbounded queued (quota-spending) work.
  if (store.state.tasks.filter(isActiveTask).length >= MAX_ACTIVE_TASKS) {
    throw new Error(
      `Too many tasks are already waiting or running (${MAX_ACTIVE_TASKS}). Let some finish, or cancel queued ones, then try again.`,
    );
  }
  const now = new Date().toISOString();
  const outward = input.outward ?? false;
  // Stamp the department's internal-only rule onto the task itself
  // (#94): the rule must survive the employee moving departments, the
  // department being relaxed/deleted, and "Dispatch again" on a
  // finished task — all of which look at the task, not the department
  // it was created in. Routing/export already treat dept-confidential
  // as confidential, so this only makes the saved record honest.
  const homeDepartment = store.state.departments.find((d) => d.id === employee.departmentId);
  const confidential = (input.confidential ?? false) || homeDepartment?.confidentialOnlyInternal === true;
  // Boss-specified flow is validated up front, all of it: a chain that
  // would break at hop 3 (deleted colleague, confidential work headed
  // outside) is refused now, in plain words, not discovered mid-chain.
  const flow = input.flowEmployeeIds ?? [];
  const hopIndex = input.hopIndex ?? 0;
  if (flow.length > 0) {
    if (hopIndex + flow.length >= MAX_CHAIN_HOPS) {
      throw new Error(
        `That flow is too long: work can pass through at most ${MAX_CHAIN_HOPS} employees in one chain.`,
      );
    }
    let previousId = employee.id;
    for (const nextId of flow) {
      const next = store.state.employees.find((e) => e.id === nextId);
      if (!next) throw new Error('Someone in that flow no longer exists. Pick the flow again.');
      const refusal = handoffRefusal(store, confidential, previousId, next);
      if (refusal) throw new Error(refusal);
      previousId = nextId;
    }
  }
  const task: Task = {
    id: newId('task'),
    title: input.title,
    prompt: input.prompt,
    employeeId: employee.id,
    departmentId: employee.departmentId,
    status: 'queued',
    outward,
    confidential,
    modelOverrideId: input.modelOverrideId ?? null,
    modelUsedId: null,
    phase: outward ? 'draft' : 'execute',
    draft: null,
    draftModelUsedId: null,
    draftIsMock: false,
    executeAttempted: false,
    result: null,
    resultIsMock: false,
    error: null,
    source: input.source ?? 'manual',
    routineId: input.routineId ?? null,
    createdAt: now,
    updatedAt: now,
  };
  // Chain fields: a flow, or a hop after the first, makes this a work
  // chain with a conversation thread the boss can read end to end.
  if (flow.length > 0 || hopIndex > 0 || input.chainId) {
    task.chainId = input.chainId ?? task.id;
    task.hopIndex = hopIndex;
    task.flowEmployeeIds = flow;
    task.handoffNote = input.handoffNote;
    task.thread = input.thread ?? [
      threadMessage('boss', null, employee, input.prompt || input.title, task.id),
    ];
  }
  task.handoffCandidates = handoffCandidateNames(store, confidential, employee);
  if (outward) {
    // Warn up front when this employee could never execute the outward
    // action (chat-only/mock only, #20) or could never write a real
    // draft because every tool-capable runtime's drafts are blocked by
    // default (Antigravity/Gemini/OpenCode, #29), instead of failing
    // right after creation or after approval.
    const department = store.state.departments.find((d) => d.id === employee.departmentId);
    const demoMode = isDemoMode(config);
    const { candidates, error: routingError } = department
      ? resolveCandidates(employee, department, task, store.state.models)
      : { candidates: [] as ModelConfig[], error: 'Department not found' };
    const toolCapable = candidates.filter(isToolCapable);
    const realDraftCapable = candidates.filter((m) => isRealDraftCapable(config, m));
    if (demoMode) {
      task.error =
        'Heads-up: demo mode cannot perform outward actions, and its draft is pretend. After a real AI service with tools is connected, approving writes a real draft first for your approval.';
    } else if (routingError || candidates.length === 0) {
      task.error = `Heads-up: ${routingError ?? 'No usable model'}. Fix the setup before this outward task can draft or execute.`;
    } else if (toolCapable.length === 0) {
      task.error = candidates.every((m) => m.adapter === 'mock')
        ? `Heads-up: ${employee.name} only has Mock (demo), so this outward action cannot be executed yet and the draft will be pretend. Give the employee a CLI runtime (Claude Code or Cursor), then approve \u2014 a real draft will be written first.`
        : `Heads-up: ${employee.name} runs on a chat-only AI service with no tools, so this outward action cannot be executed yet. The draft will wait until the employee gets a CLI runtime (Claude Code or Cursor).`;
    } else if (realDraftCapable.length === 0) {
      task.error =
        `Heads-up: ${employee.name}'s only tool-capable runtime(s) (${blockedDraftNames(config, candidates)}) ` +
        'have drafts blocked by default, because their draft tool restriction cannot be guaranteed, so this outward task cannot write a real draft yet. ' +
        'Configure a read-only draftAdapters command or acknowledgeDraftRisk in config.local.json, or give the employee Claude Code or Cursor.';
    }
  }
  store.state.tasks.unshift(task);
  store.audit(
    'task.created',
    `${employee.name} ← 「${task.title}」${outward ? ' (outward action, draft first)' : ''}${
      flow.length > 0
        ? ` (flow: ${[employee, ...flow.map((id) => store.state.employees.find((e) => e.id === id))]
            .map((e) => e?.name ?? '?')
            .join(' → ')})`
        : hopIndex > 0
          ? ` (hop ${hopIndex + 1} of a work chain)`
          : ''
    }`,
  );
  store.save();
  void runTask(store, config, task.id);
  return task;
}

/**
 * Dispatch queue with two bounds:
 * - per-employee FIFO: one running task per employee, so two runs never
 *   share a workspace at once;
 * - a global cap (default 4, AQ_MAX_CONCURRENT overrides, clamped
 *   1..32): a burst of manual/routine dispatches must not spawn dozens
 *   of CLI/API runs at once and burn quota or memory.
 * Excess tasks stay visibly `queued`. Slots are released in dispatch
 * (creation) order, skipping only entries whose employee is still busy
 * — a later task for a free employee may pass a blocked one, but never
 * an earlier task for its own employee. Draft and execute phases share
 * the same gate, so approvals cannot burst past the cap either.
 */
export function maxConcurrentRuns(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.AQ_MAX_CONCURRENT;
  if (raw === undefined || raw.trim() === '') return 4;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return 4;
  return Math.min(32, Math.max(1, Math.floor(parsed)));
}

interface QueuedRun {
  store: Store;
  config: AppConfig;
  taskId: string;
  employeeId: string;
  resolve: () => void;
}

const pendingRuns: QueuedRun[] = [];
const activeRuns: QueuedRun[] = [];
const scheduledTasks = new Map<string, Promise<void>>();

export function runTask(store: Store, config: AppConfig, taskId: string): Promise<void> {
  const existing = scheduledTasks.get(taskId);
  if (existing) return existing;
  const task = store.state.tasks.find((t) => t.id === taskId);
  if (!task || task.status === 'running') return Promise.resolve();
  let resolve!: () => void;
  const next = new Promise<void>((r) => {
    resolve = r;
  });
  scheduledTasks.set(taskId, next);
  pendingRuns.push({ store, config, taskId, employeeId: task.employeeId, resolve });
  pumpRuns();
  return next;
}

function pumpRuns(): void {
  while (activeRuns.length < maxConcurrentRuns()) {
    const index = pendingRuns.findIndex(
      (entry) => !activeRuns.some((a) => a.store === entry.store && a.employeeId === entry.employeeId),
    );
    if (index < 0) return;
    const [entry] = pendingRuns.splice(index, 1);
    activeRuns.push(entry);
    void executeRun(entry);
  }
}

async function executeRun(entry: QueuedRun): Promise<void> {
  const { store, taskId } = entry;
  try {
    await runTaskNow(store, entry.config, taskId);
  } catch (err) {
    const t = store.state.tasks.find((x) => x.id === taskId);
    if (t && (t.status === 'running' || t.status === 'queued')) {
      // An outward execute phase that already started may have acted:
      // "check first", never plain "failed" inviting a resend (#44).
      const mayHaveActed = t.outward && t.executeAttempted;
      t.status = mayHaveActed ? 'needs_verification' : 'failed';
      t.error = mayHaveActed
        ? `Dispatch error after the execute phase started (${String(err instanceof Error ? err.message : err)}). The outward action may already have happened, so it was NOT retried automatically. Check whether it went through before approving or dispatching again.`
        : `Dispatch error: ${String(err instanceof Error ? err.message : err)}`;
      t.updatedAt = new Date().toISOString();
      const employee = store.state.employees.find((e) => e.id === t.employeeId);
      if (employee && employee.currentTaskId === t.id) {
        employee.status = 'error';
        employee.currentTaskId = null;
      }
      store.audit(mayHaveActed ? 'task.needs_verification' : 'task.failed', `"${t.title}": ${t.error}`);
      store.save();
    }
  } finally {
    const index = activeRuns.indexOf(entry);
    if (index >= 0) activeRuns.splice(index, 1);
    scheduledTasks.delete(taskId);
    entry.resolve();
    pumpRuns();
  }
}

async function runTaskNow(store: Store, config: AppConfig, taskId: string): Promise<void> {
  const task = store.state.tasks.find((t) => t.id === taskId);
  // Only a queued task may start: a task cancelled/closed/rejected while
  // waiting in the per-employee chain must not run when its turn comes.
  if (!task || task.status !== 'queued') return;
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
  let phase: TaskPhase = task.phase;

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

  // Nothing was attempted: park the task back in the approval queue with
  // a fresh pending approval instead of spending the approval (#20/#26).
  const returnToApproval = (message: string, auditDetail: string) => {
    task.status = 'awaiting_approval';
    task.error = message;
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
    store.audit('task.awaiting_approval', auditDetail);
    store.save();
  };

  // Preflight failures (routing, workspace) happen before any runtime
  // starts, so nothing was attempted in this attempt. For an approved
  // outward draft that must not burn the approval and kill the draft:
  // park it back in the approval queue so the boss can fix the setup
  // and approve the same draft again. When a previous attempt may
  // already have acted, say so instead of promising nothing was sent.
  const preflightFail = (message: string) => {
    if (task.outward && phase === 'execute' && task.draft !== null && !task.draftIsMock) {
      returnToApproval(
        task.executeAttempted
          ? `${message} Nothing was attempted this time, but an earlier attempt may already have acted — check before approving again. Your approved draft is preserved.`
          : `${message} Nothing was sent. Your approved draft is preserved: fix the setup, then approve again.`,
        `"${task.title}" could not start executing (${message}); draft preserved, awaiting a fresh approval`,
      );
      return;
    }
    fail(message);
  };

  const demoMode = isDemoMode(config);
  let {
    candidates,
    error,
    warning: routingWarning,
  } = resolveCandidates(employee, department, task, store.state.models);
  // #91: a specific modelName on an internal brain is overridden for
  // safety — say so on the task and in the audit log instead of
  // silently running a different model than the one picked. Kept in
  // task.error through completion (done/draft paths below preserve a
  // routing warning instead of clearing it).
  // Round 22: a chosen specific model that vanished from the
  // account's last known list is still sent exactly as chosen (never
  // silently swapped) — but the task says so up front, with the
  // closest current alternatives, instead of failing mysteriously.
  // Only when the default brain will actually run: an override to a
  // different brain does not use the specific model at all.
  const missingWarning =
    !demoMode && !error && candidates.some((m) => m.id === employee.defaultModelId)
      ? missingSpecificModels(config, store.state).find((w) => w.employeeId === employee.id)
      : undefined;
  const missingText = missingWarning
    ? `Note: ${employee.name}'s chosen model "${missingWarning.modelName}" is no longer in this account's model list. It was sent exactly as chosen — nothing was swapped — so this task may fail until you pick another model in Organization.${missingWarning.suggestions.length > 0 ? ` Closest now: ${missingWarning.suggestions.join(', ')}.` : ''}`
    : null;
  const combinedWarning = [routingWarning, missingText].filter(Boolean).join(' ') || null;
  if (combinedWarning && !demoMode && !error) {
    if (task.error !== combinedWarning) {
      task.error = combinedWarning;
      store.audit('task.model_name_ignored', `"${task.title}": ${combinedWarning}`);
      store.save();
    }
    routingWarning = combinedWarning;
  } else {
    routingWarning = null;
  }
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
    preflightFail(error ?? 'No usable model');
    return;
  }
  // A pretend (mock/demo) draft must never be executed by a real runtime
  // (#26): approving it after connecting a real service writes a real
  // draft first and asks for approval of that. This guard covers every
  // path into the execute phase (approval, approve-again, restart
  // recovery, legacy state), not just decideApproval.
  if (task.outward && task.draftIsMock && (phase === 'execute' || !demoMode)) {
    const realDraftCapable = demoMode ? [] : candidates.filter((m) => isRealDraftCapable(config, m));
    if (phase === 'execute' && realDraftCapable.length > 0) {
      task.phase = 'draft';
      phase = 'draft';
      candidates = realDraftCapable;
      task.error =
        'That draft was pretend (demo), so it will not be executed. A real draft is being written first; approve the real draft before anything is sent.';
      store.audit(
        'task.redraft',
        `"${task.title}": pretend demo draft will not be executed; writing a real draft for a fresh approval`,
      );
      store.save();
    } else if (phase === 'draft' && realDraftCapable.length > 0) {
      // Re-drafting after a mock draft: never fall back to mock again.
      candidates = realDraftCapable;
    } else {
      task.phase = 'draft';
      const blocked = blockedDraftNames(config, candidates);
      returnToApproval(
        blocked
          ? `Nothing was sent. This draft is pretend (demo), and drafts are blocked by default for ${blocked}, so a real draft cannot be written yet. Configure a read-only draftAdapters command or acknowledgeDraftRisk in config.local.json, or give this employee Claude Code or Cursor, then approve again \u2014 a real draft will be written first for your approval.`
          : `Demo mode: ${MOCK_DRAFT_WAITING}`,
        `"${task.title}" cannot execute a pretend demo draft yet; awaiting a fresh approval to write a real draft first`,
      );
      return;
    }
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
      returnToApproval(
        first?.adapter === 'mock'
          ? realDraft
            ? 'This approved draft was written by a real AI, but only demo mode is available now, so nothing was sent. Your draft is preserved: reconnect your AI service, then approve again.'
            : `Demo mode: ${MOCK_DRAFT_WAITING}`
          : `"${first?.name ?? 'This AI service'}" is a chat-only AI service with no tools, so it cannot actually send, comment, merge, or print. Nothing was performed. Give this employee a CLI runtime (Claude Code or Cursor), then approve again.`,
        `"${task.title}" cannot execute yet (no tool-capable runtime); draft preserved, awaiting a fresh approval`,
      );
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
    preflightFail(
      `Employee workspace is not in the allowlist: ${cwd} (add it to workspaces in config.local.json)`,
    );
    return;
  }
  try {
    mkdirSync(cwd, { recursive: true });
  } catch (err) {
    preflightFail(
      `Could not prepare the workspace folder ${cwd}: ${String(err instanceof Error ? err.message : err)}`,
    );
    return;
  }

  task.status = 'running';
  employee.status = 'working';
  employee.currentTaskId = task.id;
  task.updatedAt = new Date().toISOString();
  store.save();

  const failures: string[] = [];
  // Marking a service verified writes config.local.json; a failure there
  // must never lose a finished result or mislabel an outward action (#44).
  // It runs only after the result is stored, and errors are logged only.
  const markVerifiedSafely = (modelId: string, isMock: boolean) => {
    if (isMock) return;
    try {
      markServiceVerified(config, modelId);
    } catch (err) {
      console.error(
        `Could not mark service verified for ${modelId}: ${String(err instanceof Error ? err.message : err)}`,
      );
    }
  };
  for (const model of candidates) {
    task.modelUsedId = model.id;
    if (outwardExecute) {
      // Remember the marker from any earlier attempt (#89): restoring
      // a blanket false after a failed save would erase the warning
      // that an earlier attempt may already have sent this.
      const executeAttemptedBefore = task.executeAttempted;
      task.executeAttempted = true;
      // The attempt marker must be on disk before the action runs: if
      // saving is failing (full disk, read-only folder) and the server
      // restarts, the approval would resurrect as pending and the boss
      // could approve the same outward action twice. Nothing has been
      // attempted yet, so park it back in the approval queue instead.
      if (!store.save()) {
        task.executeAttempted = executeAttemptedBefore;
        returnToApproval(
          executeAttemptedBefore
            ? 'Nothing was attempted this time, but an earlier attempt may already have acted — check before approving again. Agent Quarter could not save its data just now (see the save warning), so executing could not be recorded safely. Free up disk space or fix the folder first.'
            : 'Nothing was sent: Agent Quarter could not save its data just now (see the save warning), so executing could not be recorded safely. Free up disk space or fix the folder, then approve again.',
          `"${task.title}" not executed: state could not be saved first; draft preserved, awaiting a fresh approval${executeAttemptedBefore ? '; an earlier attempt may already have acted' : ''}`,
        );
        return;
      }
    } else {
      store.save();
    }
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
        const redraftedReal = task.draftIsMock && !isMock;
        task.draft = mockNote + result.output;
        task.draftModelUsedId = model.id;
        task.draftIsMock = isMock;
        if (redraftedReal) task.error = routingWarning;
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
        markVerifiedSafely(model.id, isMock);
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
          markVerifiedSafely(model.id, isMock);
          return;
        }
      }
      // A handoff request rides at the end of the result; the marker
      // line itself is not part of the work product the boss reads.
      const handoffRequest = parseHandoff(result.output);
      task.status = 'done';
      task.result = mockNote + (handoffRequest ? handoffRequest.cleaned : result.output);
      task.resultIsMock = isMock;
      task.error = routingWarning;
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
      // A real task completing is the proof a CLI is signed in / an API
      // key works — only now may the service call itself verified.
      markVerifiedSafely(model.id, isMock);
      // Work chain: pass to the next colleague in the boss's flow, or
      // to whoever this employee asked for. Each hop is a real new
      // dispatch (its own draft/approval if outward — the gate is
      // never bypassed by a handoff).
      passOnAfterDone(store, config, task, employee, handoffRequest);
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

/**
 * Spawn the next hop of a work chain. The conversation thread gains
 * the result summary and the handoff note first, then the receiving
 * employee gets a real new task carrying the original request plus
 * the thread (buildPrompt renders it), so prior work is context, not
 * something to redo. Returns the child task.
 */
function spawnHop(
  store: Store,
  config: AppConfig,
  fromTask: Task,
  from: Employee,
  to: Employee,
  note: string,
  restFlow: string[],
): Task {
  const thread: ThreadMessage[] = [...(fromTask.thread ?? [])];
  if (thread.length === 0) {
    thread.push(threadMessage('boss', null, from, fromTask.prompt || fromTask.title, fromTask.id));
  }
  const summary = fromTask.result ?? fromTask.draft;
  if (summary) {
    thread.push(threadMessage('result', from, null, summary.slice(0, 1500), fromTask.id));
  }
  const handoff = threadMessage(
    'handoff',
    from,
    to,
    note || `Passing this to you, ${to.name} — please take the next step.`,
    fromTask.id,
  );
  thread.push(handoff);
  fromTask.thread = thread;
  fromTask.chainId = fromTask.chainId ?? fromTask.id;
  fromTask.hopIndex = fromTask.hopIndex ?? 0;
  const child = createTask(store, config, {
    title: fromTask.title,
    prompt: fromTask.prompt,
    employeeId: to.id,
    outward: fromTask.outward,
    confidential: fromTask.confidential,
    modelOverrideId: null,
    source: 'manual',
    routineId: null,
    flowEmployeeIds: restFlow,
    chainId: fromTask.chainId,
    hopIndex: (fromTask.hopIndex ?? 0) + 1,
    thread: [...thread],
    handoffNote: handoff.message,
  });
  store.audit(
    'task.handoff',
    `${from.name} → ${to.name}: 「${fromTask.title}」 (hop ${(child.hopIndex ?? 0) + 1} of ${MAX_CHAIN_HOPS} max) — ${handoff.message.slice(0, 200)}`,
  );
  store.save();
  return child;
}

/** Record a stopped chain visibly on the task, thread, and audit log. */
function stopChain(store: Store, task: Task, employee: Employee, reason: string): void {
  task.thread = [
    ...(task.thread ?? [threadMessage('boss', null, employee, task.prompt || task.title, task.id)]),
    threadMessage('note', employee, null, reason, task.id),
  ];
  task.chainId = task.chainId ?? task.id;
  task.hopIndex = task.hopIndex ?? 0;
  task.flowEmployeeIds = [];
  task.error = task.error ? `${task.error} ${reason}` : reason;
  task.updatedAt = new Date().toISOString();
  store.audit('task.handoff_stopped', `「${task.title}」: ${reason}`);
  store.save();
}

/**
 * After a hop finishes: follow the boss's flow first; otherwise honor
 * the employee's own AQ_HANDOFF request. Every refusal (unknown
 * colleague, confidential work headed outside, chain too long,
 * ping-pong) stops the chain visibly instead of silently dropping it.
 */
function passOnAfterDone(
  store: Store,
  config: AppConfig,
  task: Task,
  employee: Employee,
  request: { to: string; note: string } | null,
): void {
  const flow = task.flowEmployeeIds ?? [];
  let to: Employee | undefined;
  let note: string;
  let restFlow: string[] = [];
  if (flow.length > 0) {
    to = store.state.employees.find((e) => e.id === flow[0]);
    restFlow = flow.slice(1);
    note = request?.note ?? '';
    if (!to) {
      stopChain(
        store,
        task,
        employee,
        'The next colleague in the flow no longer exists, so the chain stopped here.',
      );
      return;
    }
  } else if (request) {
    const wanted = request.to.trim().toLowerCase();
    const matches = store.state.employees.filter(
      (e) => e.id === request.to || e.name.toLowerCase() === wanted,
    );
    if (matches.length !== 1) {
      stopChain(
        store,
        task,
        employee,
        matches.length === 0
          ? `${employee.name} tried to pass this to "${request.to}", who is not in the office, so the chain stopped here.`
          : `${employee.name} tried to pass this to "${request.to}", but more than one colleague has that name, so the chain stopped here.`,
      );
      return;
    }
    to = matches[0];
    note = request.note;
  } else {
    return;
  }
  if ((task.hopIndex ?? 0) + 1 >= MAX_CHAIN_HOPS) {
    stopChain(
      store,
      task,
      employee,
      `This work has already passed through ${MAX_CHAIN_HOPS} employees, so it stopped here instead of looping. Dispatch it again if it needs more hands.`,
    );
    return;
  }
  // Ping-pong guard: the same pair handing back and forth four times
  // is a loop, not progress, even inside the hop cap.
  const handoffs = (task.thread ?? []).filter((m) => m.kind === 'handoff');
  const lastFour = handoffs.slice(-3);
  if (
    lastFour.length === 3 &&
    lastFour.every(
      (m) =>
        (m.fromEmployeeId === employee.id && m.toEmployeeId === to!.id) ||
        (m.fromEmployeeId === to!.id && m.toEmployeeId === employee.id),
    ) &&
    lastFour[2].fromEmployeeId === to.id
  ) {
    stopChain(
      store,
      task,
      employee,
      `${employee.name} and ${to.name} kept passing this back and forth, so the chain stopped here for the boss to look at.`,
    );
    return;
  }
  const refusal = handoffRefusal(store, task.confidential, employee.id, to);
  if (refusal) {
    stopChain(store, task, employee, refusal);
    return;
  }
  try {
    spawnHop(store, config, task, employee, to, note, restFlow);
  } catch (err) {
    stopChain(
      store,
      task,
      employee,
      `Could not pass this to ${to.name}: ${String(err instanceof Error ? err.message : err)}`,
    );
  }
}

/**
 * The boss passes any task to another employee by hand, with a note.
 * Queued/waiting work is closed on the current employee (nothing has
 * run yet, or only a draft exists) and re-dispatched to the colleague
 * with the full thread; finished work passes its result along.
 * Running work is refused plainly — yanking it mid-run would lie
 * about what already happened.
 */
export function passTask(
  store: Store,
  config: AppConfig,
  taskId: string,
  toEmployeeId: string,
  note: string,
): Task {
  const task = store.state.tasks.find((t) => t.id === taskId);
  if (!task) throw new Error(`Task not found: ${taskId}`);
  const to = store.state.employees.find((e) => e.id === toEmployeeId);
  if (!to) throw new Error('That colleague no longer exists. Pick someone else.');
  const from = store.state.employees.find((e) => e.id === task.employeeId);
  if (!from) throw new Error('The current employee no longer exists, so this cannot be passed.');
  if (task.status === 'running') {
    throw new Error(
      `${from.name} is working on this right now, so it cannot be passed yet. Wait for this step to finish, then pass it.`,
    );
  }
  if (task.status === 'needs_verification') {
    throw new Error(
      'This step may already have performed its outward action. Check whether it went through before passing it on.',
    );
  }
  if ((task.hopIndex ?? 0) + 1 >= MAX_CHAIN_HOPS) {
    throw new Error(
      `This work has already passed through ${MAX_CHAIN_HOPS} employees. Dispatch it as a new task if it needs more hands.`,
    );
  }
  const refusal = handoffRefusal(store, task.confidential, from.id, to);
  if (refusal) throw new Error(refusal);
  const bossNote = note.trim() || `Boss passed this from ${from.name} to you, ${to.name}.`;
  if (task.status === 'queued' || task.status === 'awaiting_approval') {
    const now = new Date().toISOString();
    task.status = 'closed';
    task.error = task.executeAttempted
      ? `Passed to ${to.name} by you. An earlier execute attempt may already have performed the outward action, so check before doing it another way.`
      : `Passed to ${to.name} by you before ${from.name} ran it.`;
    task.updatedAt = now;
    for (const approval of store.state.approvals) {
      if (approval.taskId === task.id && approval.status === 'pending') {
        approval.status = 'rejected';
        approval.decidedAt = now;
      }
    }
    if (from.currentTaskId === null) {
      from.status = store.state.tasks.some(
        (t) => t.employeeId === from.id && t.id !== task.id && t.status === 'awaiting_approval',
      )
        ? 'waiting'
        : 'idle';
    }
    store.audit('task.passed_by_boss', `「${task.title}」: ${from.name} → ${to.name} (before it ran)`);
    store.save();
  } else {
    store.audit('task.passed_by_boss', `「${task.title}」: ${from.name} → ${to.name}`);
  }
  return spawnHop(store, config, task, from, to, bossNote, []);
}

export function decideApproval(
  store: Store,
  config: AppConfig,
  taskId: string,
  approve: boolean,
  approvalId?: string,
): Task {
  const task = store.state.tasks.find((t) => t.id === taskId);
  if (!task) throw new Error(`Task not found: ${taskId}`);
  const approval = store.state.approvals.find((a) => a.taskId === taskId && a.status === 'pending');
  if (!approval) throw new Error('This task has no pending approval');
  // The boss approves the exact draft they read: if the client names the
  // approval it displayed and a newer draft has since replaced it (the
  // pretend draft was approved in another tab and a real draft written),
  // refuse instead of executing a draft nobody reviewed.
  if (approvalId !== undefined && approvalId !== approval.id) {
    throw new Error(
      'STALE_APPROVAL: The draft changed since you read it. Review the current draft, then approve again — nothing was sent.',
    );
  }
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
    if (task.executeAttempted) {
      // An execute attempt already ran (#28): claiming "no outward
      // action taken" would be false. Only promise no further attempt.
      task.error =
        'Closed by rejection after an execute attempt. No further attempt will be made; the earlier attempt may already have performed the outward action, so check before doing it another way.';
      store.audit(
        'approval.rejected',
        `Rejected "${task.title}" after an execute attempt; no further attempt will be made (the earlier attempt may already have performed the action)`,
      );
    } else {
      store.audit('approval.rejected', `Rejected draft of "${task.title}"; no outward action taken`);
    }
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

  if (task.draftIsMock) {
    // A pretend demo draft is never executed as written (#26). With a
    // real draft-capable runtime, approval starts a real draft phase
    // and the boss approves that draft before anything is sent.
    // Without one, the task waits in the approval queue with the
    // reason visible instead of spending the approval.
    const demoMode = isDemoMode(config);
    const { candidates, error: routingError } = resolveCandidates(
      employee!,
      department!,
      task,
      store.state.models,
    );
    const realDraftCapable = demoMode ? [] : candidates.filter((m) => isRealDraftCapable(config, m));
    task.phase = 'draft';
    if (realDraftCapable.length > 0) {
      task.status = 'queued';
      task.error =
        'That draft was pretend (demo), so it will not be executed. A real draft is being written first; approve the real draft before anything is sent.';
      store.audit(
        'approval.approved',
        `Approved "${task.title}" to write a real draft (pretend demo draft will not be executed; approve the real draft to execute)`,
      );
      store.save();
      void runTask(store, config, task.id);
      return task;
    }
    task.status = 'awaiting_approval';
    const blocked = blockedDraftNames(config, candidates);
    const waitingError = blocked
      ? `Nothing was sent. This draft is pretend (demo), and drafts are blocked by default for ${blocked}, so a real draft cannot be written yet. Configure a read-only draftAdapters command or acknowledgeDraftRisk in config.local.json, or give this employee Claude Code or Cursor, then approve again \u2014 a real draft will be written first for your approval.`
      : routingError
        ? `Nothing was sent. This draft is pretend (demo), so it will never be executed as written. Fix the setup first (${routingError}), then approve again \u2014 a real draft will be written first for your approval.`
        : `Demo mode: ${MOCK_DRAFT_WAITING}`;
    if (employee && employee.currentTaskId === null) employee.status = 'waiting';
    // Nothing could be done with this approval, so it is not spent:
    // the same approval stays pending instead of recording an
    // "approved" decision plus a fresh pending one on every click,
    // which made the history read as approved xN with nothing sent.
    approval.status = 'pending';
    approval.decidedAt = null;
    if (task.error !== waitingError) {
      task.error = waitingError;
      store.audit(
        'approval.waiting',
        `"${task.title}" is still waiting: its draft is pretend (demo) and no real draft can be written yet; nothing sent, approval not spent`,
      );
    }
    store.save();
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
  // needs_verification means an execute attempt may already have acted;
  // a later rejection must not claim otherwise (#28).
  task.executeAttempted = true;
  if (task.draftIsMock && !(task.error ?? '').includes('pretend')) {
    task.error = `${task.error ? `${task.error} ` : ''}Note: this draft is pretend (demo); approving again writes a real draft first instead of executing the pretend one.`;
  }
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

/**
 * Close a needs_verification task by the boss's own check (#28):
 * - 'done': the action already happened; mark done without another
 *   attempt, so it is never sent/commented/merged twice.
 * - 'closed': do not do it (again); close with no further attempt.
 * Each outcome writes its own audit entry naming the boss's decision.
 */
export function resolveNeedsVerification(store: Store, taskId: string, outcome: 'done' | 'closed'): Task {
  const task = store.state.tasks.find((t) => t.id === taskId);
  if (!task) throw new Error(`Task not found: ${taskId}`);
  if (task.status !== 'needs_verification') {
    throw new Error(`This task is ${task.status}, not needs_verification; nothing to resolve.`);
  }
  const now = new Date().toISOString();
  for (const approval of store.state.approvals) {
    if (approval.taskId === task.id && approval.status === 'pending') {
      approval.status = 'rejected';
      approval.decidedAt = now;
    }
  }
  task.executeAttempted = true;
  task.updatedAt = now;
  const employee = store.state.employees.find((e) => e.id === task.employeeId);
  if (employee && employee.currentTaskId === null) {
    employee.status = store.state.tasks.some(
      (t) => t.employeeId === employee.id && t.id !== task.id && t.status === 'awaiting_approval',
    )
      ? 'waiting'
      : 'idle';
  }
  if (outcome === 'done') {
    task.status = 'done';
    task.error = null;
    if (!task.result) {
      task.result = 'Marked done by you: you confirmed the outward action already happened.';
      task.resultIsMock = false;
    }
    store.audit(
      'task.verified_done',
      `You confirmed "${task.title}" already happened; marked done without another attempt`,
    );
  } else {
    task.status = 'closed';
    task.error =
      'Closed by you without another attempt. The earlier execute attempt may already have performed the outward action, so check before doing it another way.';
    store.audit(
      'task.closed_without_doing',
      `You closed "${task.title}" without another attempt (the earlier attempt may already have performed the action)`,
    );
  }
  store.save();
  return task;
}

/**
 * Cancel a task that has not started executing (queued or waiting for
 * approval). A running task is refused plainly: its outward action may
 * already be in flight, so "cancelled" would be a lie.
 */
export function cancelTask(store: Store, taskId: string): Task {
  const task = store.state.tasks.find((t) => t.id === taskId);
  if (!task) throw new Error(`Task not found: ${taskId}`);
  if (task.status === 'running') {
    throw new Error(
      'This task is already running, so it cannot be cancelled safely — its action may already be happening. Wait for it to finish, then check the result.',
    );
  }
  if (task.status !== 'queued' && task.status !== 'awaiting_approval') {
    throw new Error(`This task is ${task.status}; only a queued or waiting task can be cancelled.`);
  }
  const now = new Date().toISOString();
  task.status = 'closed';
  // An earlier execute attempt may already have acted (approve-again
  // parks the task back in awaiting_approval with executeAttempted
  // set). Promising "nothing was sent" then would be a false
  // assurance that invites doing it again by hand.
  task.error = task.executeAttempted
    ? 'Cancelled by you. An earlier execute attempt may already have performed the outward action, so check before doing it another way.'
    : 'Cancelled by you before it ran. Nothing was sent or done.';
  task.updatedAt = now;
  for (const approval of store.state.approvals) {
    if (approval.taskId === task.id && approval.status === 'pending') {
      approval.status = 'rejected';
      approval.decidedAt = now;
    }
  }
  const employee = store.state.employees.find((e) => e.id === task.employeeId);
  if (employee && employee.currentTaskId === null) {
    employee.status = store.state.tasks.some(
      (t) => t.employeeId === employee.id && t.status === 'awaiting_approval',
    )
      ? 'waiting'
      : 'idle';
  }
  // Cancelling stops the whole chain: the remaining flow never fires
  // (only a finished hop passes work on), and the thread says so.
  if ((task.flowEmployeeIds ?? []).length > 0 || task.thread) {
    task.thread = [
      ...(task.thread ?? []),
      threadMessage(
        'note',
        null,
        employee ?? null,
        'Boss cancelled this work; the chain stops here.',
        task.id,
      ),
    ];
    task.flowEmployeeIds = [];
  }
  store.audit(
    'task.cancelled',
    task.executeAttempted
      ? `"${task.title}" cancelled; an earlier execute attempt may already have performed the action`
      : `"${task.title}" cancelled before it ran; nothing was sent or done`,
  );
  store.save();
  return task;
}

/**
 * Dispatch a fresh copy of a task that ended without doing the work
 * (failed, interrupted by a restart, rejected, or cancelled), keeping
 * title/prompt/outward/confidential/model choice — no retyping.
 * needs_verification is refused: the action may already have happened.
 */
export function redispatchTask(store: Store, config: AppConfig, taskId: string): Task {
  // Archived tasks are still shown in search/detail with a "Dispatch
  // again" button, so look there too (#71), like GET /api/tasks/:id.
  let task = store.state.tasks.find((t) => t.id === taskId);
  if (!task) {
    try {
      task = store.archivedTasks().find((t) => t.id === taskId);
    } catch {
      /* archive unreadable: fall through to the plain not-found */
    }
  }
  if (!task) throw new Error(`Task not found: ${taskId}`);
  if (task.status === 'needs_verification') {
    throw new Error(
      'This task may already have performed its outward action. Check whether it went through first — use "Approve again" only if it did not happen.',
    );
  }
  if (!['failed', 'interrupted', 'rejected', 'closed'].includes(task.status)) {
    throw new Error(
      `This task is ${task.status}; only a finished-without-doing task can be dispatched again.`,
    );
  }
  if (task.executeAttempted) {
    throw new Error(
      'An execute attempt already ran for this task, so dispatching it again could repeat the outward action. Create a new task if you are sure it did not happen.',
    );
  }
  // Internal-only must not drop because the employee has since moved
  // out of the confidential department (#94): keep the task's own
  // mark (stamped at creation since the fix, so a deleted department
  // is covered too) or its original department's rule for older tasks.
  const originalDepartment = store.state.departments.find((d) => d.id === task.departmentId);
  return createTask(store, config, {
    title: task.title,
    prompt: task.prompt,
    employeeId: task.employeeId,
    outward: task.outward,
    confidential: task.confidential || originalDepartment?.confidentialOnlyInternal === true,
    modelOverrideId: task.modelOverrideId,
    source: 'manual',
    routineId: null,
  });
}
