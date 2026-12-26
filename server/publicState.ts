import type { OfficeState, Task, TaskStatus } from '../shared/types.js';

/**
 * What the browser actually receives. The full history stays in
 * data/state.json on this computer, but pushing every finished task
 * (with its full draft/result text) over the WebSocket on every
 * mutation makes the office slower every month: measured ~3.2 MB per
 * broadcast at 1,000 finished tasks, ~9.4 MB at 3,000 — and routines
 * create tasks on their own. So the pushed state keeps everything
 * that can still change or needs a human, plus the newest slice of
 * history, and reports honest totals so counts never lie. Older
 * tasks are fetched on demand through queryTasks (search / paging).
 */

export const TERMINAL_STATUSES: TaskStatus[] = ['done', 'failed', 'rejected', 'closed', 'interrupted'];
const TERMINAL = new Set<TaskStatus>(TERMINAL_STATUSES);

/** Newest finished tasks included in every state push. */
export const HISTORY_TASKS_KEPT = 150;
/** Newest decided approvals included (pending ones are always kept). */
export const HISTORY_APPROVALS_KEPT = 100;
/** Newest audit entries included (the UI shows the latest 30). */
export const HISTORY_AUDIT_KEPT = 60;
/**
 * Per-field preview cap for finished tasks in the push. A single
 * result can be up to ~2M characters; without a byte cap it would
 * ride along in every broadcast until it ages out of the newest 150.
 * Active work (including drafts awaiting approval) is never trimmed:
 * approval must show the exact full draft.
 */
export const HISTORY_TEXT_PREVIEW = 1500;
/** Newest chain-thread messages kept per finished task in the push. */
export const HISTORY_THREAD_KEPT = 6;

function previewTask(task: Task): Task {
  const cap = (value: string | null): string | null =>
    value !== null && value.length > HISTORY_TEXT_PREVIEW ? value.slice(0, HISTORY_TEXT_PREVIEW) : value;
  const prompt = cap(task.prompt) ?? task.prompt;
  const draft = cap(task.draft);
  const result = cap(task.result);
  const error = cap(task.error);
  // Chain threads ride on every hop; cap each message in the push the
  // same way, and keep only the newest few messages — a long chain
  // otherwise re-sends its whole conversation in every broadcast
  // (full thread via GET /api/tasks/:id, which the detail drawer
  // already fetches whenever historyTruncated is set).
  const keptThread = task.thread?.slice(-HISTORY_THREAD_KEPT);
  const thread = keptThread?.map((m) =>
    m.message.length > HISTORY_TEXT_PREVIEW ? { ...m, message: m.message.slice(0, HISTORY_TEXT_PREVIEW) } : m,
  );
  const threadTrimmed =
    (task.thread?.length ?? 0) > HISTORY_THREAD_KEPT ||
    (thread?.some((m, i) => m !== keptThread?.[i]) ?? false);
  if (
    prompt === task.prompt &&
    draft === task.draft &&
    result === task.result &&
    error === task.error &&
    !threadTrimmed
  ) {
    return task;
  }
  return { ...task, prompt, draft, result, error, thread, historyTruncated: true };
}

const archivedCountsCache = new WeakMap<Task[], Record<string, number>>();

function archivedCounts(archived: Task[]): Record<string, number> {
  let counts = archivedCountsCache.get(archived);
  if (!counts) {
    counts = taskCounts(archived);
    archivedCountsCache.set(archived, counts);
  }
  return counts;
}

export function taskCounts(tasks: Task[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const task of tasks) counts[task.status] = (counts[task.status] ?? 0) + 1;
  return counts;
}

/**
 * Archive totals without the archived tasks (see Store.archivedSummary):
 * broadcasts need counts, not a full archive parse on first push.
 */
export interface ArchivedTotals {
  total: number;
  counts: Record<string, number>;
  entries: Map<string, string>;
}

export function publicState(state: OfficeState, archived: Task[] | ArchivedTotals = []): OfficeState {
  const pendingApprovalTaskIds = new Set(
    state.approvals.filter((a) => a.status === 'pending').map((a) => a.taskId),
  );
  // The newest task of each routine stays visible so a routine card
  // can always show its last run, however old it is.
  const newestRoutineTaskIds = new Set<string>();
  const routinesSeen = new Set<string>();
  for (const task of state.tasks) {
    if (task.routineId && !routinesSeen.has(task.routineId)) {
      routinesSeen.add(task.routineId);
      newestRoutineTaskIds.add(task.id);
    }
  }
  let terminalKept = 0;
  const tasks = state.tasks
    .filter((task) => {
      if (!TERMINAL.has(task.status)) return true;
      if (pendingApprovalTaskIds.has(task.id) || newestRoutineTaskIds.has(task.id)) return true;
      terminalKept += 1;
      return terminalKept <= HISTORY_TASKS_KEPT;
    })
    .map((task) =>
      TERMINAL.has(task.status) && !pendingApprovalTaskIds.has(task.id) ? previewTask(task) : task,
    );
  let decidedKept = 0;
  const approvals = state.approvals.filter((approval) => {
    if (approval.status === 'pending') return true;
    decidedKept += 1;
    return decidedKept <= HISTORY_APPROVALS_KEPT;
  });
  // Archived tasks that are also still live (crash between archive
  // write and live trim) must count once, not twice.
  const liveIds = new Set(state.tasks.map((t) => t.id));
  const counts = taskCounts(state.tasks);
  let archivedOnlyTotal: number;
  if (Array.isArray(archived)) {
    const archivedOnly = archived.some((t) => liveIds.has(t.id))
      ? archived.filter((t) => !liveIds.has(t.id))
      : archived;
    archivedOnlyTotal = archivedOnly.length;
    for (const [status, n] of Object.entries(archivedCounts(archivedOnly))) {
      counts[status] = (counts[status] ?? 0) + n;
    }
  } else {
    archivedOnlyTotal = archived.total;
    for (const [status, n] of Object.entries(archived.counts)) {
      counts[status] = (counts[status] ?? 0) + n;
    }
    for (const id of liveIds) {
      const status = archived.entries.get(id);
      if (status !== undefined) {
        archivedOnlyTotal -= 1;
        counts[status] -= 1;
        if (counts[status] <= 0) delete counts[status];
      }
    }
  }
  return {
    ...state,
    tasks,
    approvals,
    audit: state.audit.slice(0, HISTORY_AUDIT_KEPT),
    history: {
      tasksTotal: state.tasks.length + archivedOnlyTotal,
      taskCounts: counts,
      approvalsTotal: state.approvals.length,
      auditTotal: state.audit.length,
    },
  };
}

export interface TaskQuery {
  q?: string;
  employeeId?: string;
  statuses?: TaskStatus[];
  offset?: number;
  limit?: number;
}

export interface TaskPage {
  tasks: Task[];
  total: number;
  counts: Record<string, number>;
}

/**
 * Search/page the full task history on the server, newest first
 * (the order tasks are stored in). Matching covers the title, the
 * prompt, the draft/result/error text, and the employee's name, so
 * an old patrol result is findable by what it said, not only by its
 * title.
 */
export function queryTasks(state: OfficeState, query: TaskQuery, archived: Task[] = []): TaskPage {
  const needle = (query.q ?? '').trim().toLowerCase();
  const employeeName = new Map(state.employees.map((e) => [e.id, e.name]));
  const liveIds = new Set(state.tasks.map((task) => task.id));
  const seenArchived = new Set<string>();
  const all = [
    ...state.tasks,
    ...archived.filter((task) => {
      if (liveIds.has(task.id) || seenArchived.has(task.id)) return false;
      seenArchived.add(task.id);
      return true;
    }),
  ].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const matched = all.filter((task) => {
    if (query.employeeId && task.employeeId !== query.employeeId) return false;
    if (query.statuses?.length && !query.statuses.includes(task.status)) return false;
    if (!needle) return true;
    const haystack = [
      task.title,
      task.prompt,
      task.draft ?? '',
      task.result ?? '',
      task.error ?? '',
      employeeName.get(task.employeeId) ?? '',
    ]
      .join('\n')
      .toLowerCase();
    return haystack.includes(needle);
  });
  const offset = Number.isFinite(query.offset) ? Math.max(0, Math.floor(query.offset as number)) : 0;
  const limit = Number.isFinite(query.limit)
    ? Math.min(100, Math.max(1, Math.floor(query.limit as number)))
    : 30;
  return {
    // Preview-truncate finished tasks like the state push (round 24):
    // a page of 100 long results measured megabytes untruncated, and
    // the detail drawer already refetches full text by id when it
    // sees historyTruncated. Active work is never trimmed.
    tasks: matched
      .slice(offset, offset + limit)
      .map((task) => (TERMINAL.has(task.status) ? previewTask(task) : task)),
    total: matched.length,
    counts: taskCounts(matched),
  };
}
