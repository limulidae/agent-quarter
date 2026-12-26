import type { OfficeState, Task, ThreadMessage } from '../shared/types.js';

/**
 * Task-history export (round 14): the whole history — live tasks plus
 * the on-disk archive — as one downloadable file, so the record of
 * what the office did is not trapped in data/. Fields are whitelisted
 * one by one: a future Task field (or a smuggled one in a hand-edited
 * state file) must never ride along into a file the user may share.
 * No API keys or endpoints live on tasks, and none are added here.
 */

export interface ExportedTask {
  id: string;
  title: string;
  prompt: string;
  employeeId: string;
  employeeName: string | null;
  departmentId: string;
  departmentName: string | null;
  status: Task['status'];
  outward: boolean;
  /**
   * Effective confidentiality: the task's own mark OR its department's
   * internal-only rule (#81) — department work carries no mark, and a
   * filter on this column must not wave it through. Null when the
   * department is gone and the task has no mark: unknown, not "false".
   */
  confidential: boolean | null;
  modelUsedId: string | null;
  /** Which brain wrote the draft (outward tasks draft and execute on
   * possibly different models); null for ordinary tasks. */
  draftModelUsedId: string | null;
  modelOverrideId: string | null;
  phase: Task['phase'];
  /** True once an execute attempt started: the outward action may
   * already have happened, even if the status does not prove it. */
  executeAttempted: boolean;
  draft: string | null;
  draftIsMock: boolean;
  result: string | null;
  resultIsMock: boolean;
  error: string | null;
  source: Task['source'];
  routineId: string | null;
  createdAt: string;
  updatedAt: string;
  archived: boolean;
  /** Work chain: shared id across hops, 0-based hop, remaining flow. */
  chainId: string | null;
  hopIndex: number | null;
  flowEmployeeIds: string[];
  /**
   * The chain conversation up to this hop. For confidential work the
   * message text is redacted — who passed to whom and when stays, so
   * the record is still auditable without carrying private content
   * into a shareable file.
   */
  thread: ThreadMessage[];
}

export interface TaskHistoryExport {
  kind: 'agent-quarter-task-history';
  version: 1;
  exportedAt: string;
  companyName: string;
  counts: { total: number; live: number; archived: number; byStatus: Record<string, number> };
  tasks: ExportedTask[];
}

function exportTask(
  task: Task,
  archived: boolean,
  employeeNames: Map<string, string>,
  departments: Map<string, { name: string; confidentialOnlyInternal?: boolean }>,
): ExportedTask {
  const department = departments.get(task.departmentId);
  return {
    id: task.id,
    title: task.title,
    prompt: task.prompt,
    employeeId: task.employeeId,
    employeeName: employeeNames.get(task.employeeId) ?? null,
    departmentId: task.departmentId,
    departmentName: department?.name ?? null,
    status: task.status,
    outward: task.outward,
    confidential:
      task.confidential || department?.confidentialOnlyInternal ? true : department ? false : null,
    modelUsedId: task.modelUsedId,
    draftModelUsedId: task.draftModelUsedId ?? null,
    modelOverrideId: task.modelOverrideId ?? null,
    phase: task.phase,
    executeAttempted: task.executeAttempted === true,
    draft: task.draft,
    draftIsMock: task.draftIsMock,
    result: task.result,
    resultIsMock: task.resultIsMock,
    error: task.error,
    source: task.source,
    routineId: task.routineId,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    archived,
    chainId: task.chainId ?? null,
    hopIndex: task.hopIndex ?? null,
    flowEmployeeIds: Array.isArray(task.flowEmployeeIds) ? task.flowEmployeeIds : [],
    thread: (Array.isArray(task.thread) ? task.thread : []).map((m) =>
      task.confidential || department?.confidentialOnlyInternal
        ? { ...m, message: '[redacted: confidential]' }
        : m,
    ),
  };
}

export function buildTaskHistoryExport(
  state: OfficeState,
  archived: Task[],
  now: Date = new Date(),
): TaskHistoryExport {
  const employeeNames = new Map(state.employees.map((e) => [e.id, e.name]));
  const departments = new Map(state.departments.map((d) => [d.id, d]));
  // A task can briefly exist in both places (archive append lands
  // before the state write); the live copy wins, like queryTasks.
  const liveIds = new Set(state.tasks.map((t) => t.id));
  // Archive-internal duplicates (append landed, state write failed,
  // retried) must not double-list or double-count either.
  const seenArchived = new Set<string>();
  const archivedOnly = archived.filter((t) => {
    if (liveIds.has(t.id) || seenArchived.has(t.id)) return false;
    seenArchived.add(t.id);
    return true;
  });
  const tasks = [
    ...state.tasks.map((t) => exportTask(t, false, employeeNames, departments)),
    ...archivedOnly.map((t) => exportTask(t, true, employeeNames, departments)),
  ].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  const byStatus: Record<string, number> = {};
  for (const task of tasks) byStatus[task.status] = (byStatus[task.status] ?? 0) + 1;
  return {
    kind: 'agent-quarter-task-history',
    version: 1,
    exportedAt: now.toISOString(),
    companyName: state.companyName ?? '',
    counts: {
      total: tasks.length,
      live: state.tasks.length,
      archived: archivedOnly.length,
      byStatus,
    },
    tasks,
  };
}

const CSV_COLUMNS: (keyof ExportedTask)[] = [
  'id',
  'title',
  'status',
  'employeeName',
  // Ids ride along (#82): after an employee/department is deleted the
  // name is gone, and without the id several deleted people's work
  // cannot be told apart in Excel (JSON always had them).
  'employeeId',
  'departmentName',
  'departmentId',
  'outward',
  'confidential',
  'modelUsedId',
  'draftModelUsedId',
  'executeAttempted',
  'routineId',
  'source',
  'createdAt',
  'updatedAt',
  'archived',
  // Mock output must stay labeled mock in Excel too, not only JSON.
  'draftIsMock',
  'resultIsMock',
  'prompt',
  'draft',
  'result',
  'error',
];

/**
 * One CSV cell. Quotes per RFC 4180, and a leading apostrophe when the
 * text starts with a character a spreadsheet would run as a formula
 * (=, +, -, @, tab, CR) — task text is AI-written and must stay text
 * when the file is opened in Excel/Sheets.
 */
/** Excel's per-cell character limit; longer text is cut with a note (#82). */
export const CSV_CELL_MAX_CHARS = 32767;
const CSV_TRUNCATION_NOTE =
  '\n[Truncated here: Excel holds at most 32,767 characters per cell. ' +
  'Download the JSON history for the full text.]';

function csvCell(value: string | boolean | null | undefined): string {
  let text = value === null || value === undefined ? '' : String(value);
  if (text.length > CSV_CELL_MAX_CHARS) {
    // -1: the formula-neutralizing apostrophe below may add a character.
    text = text.slice(0, CSV_CELL_MAX_CHARS - CSV_TRUNCATION_NOTE.length - 1) + CSV_TRUNCATION_NOTE;
  }
  // Spreadsheets trim leading spaces/control chars before deciding a
  // cell is a formula, so " =2+2" and "\uFEFF=2+2" must be neutralized
  // too, not only a formula in the very first character.
  // eslint-disable-next-line no-control-regex
  if (/^[\s\u000B\uFEFF]*[=+\-@]/.test(text) || /^[\t\r]/.test(text)) text = `'${text}`;
  // Quote semicolons as well: in ;-separator locales an unquoted cell
  // would split and the tail could land as a live formula cell.
  return /[",\n\r;]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

export function taskHistoryToCsv(history: TaskHistoryExport): string {
  const lines = [CSV_COLUMNS.join(',')];
  for (const task of history.tasks) {
    lines.push(
      CSV_COLUMNS.map((col) => {
        // A deleted employee/department reads "(deleted) <id>", never a
        // blank that merges several people's history into one (#82).
        // JSON keeps name:null plus the id fields, unchanged.
        if (col === 'employeeName' && task.employeeName === null) {
          return csvCell(`(deleted) ${task.employeeId}`);
        }
        if (col === 'departmentName' && task.departmentName === null) {
          return csvCell(`(deleted) ${task.departmentId}`);
        }
        // Unknown confidentiality reads "unknown", never a blank a
        // spreadsheet filter would wave through as not-confidential.
        if (col === 'confidential' && task.confidential === null) return csvCell('unknown');
        return csvCell(task[col] as string | boolean | null);
      }).join(','),
    );
  }
  // CRLF + BOM: Excel on Windows reads UTF-8 (zh-TW titles) correctly.
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}
