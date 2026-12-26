export type AdapterKind =
  'mock' | 'claude-code' | 'cursor' | 'antigravity' | 'gemini' | 'opencode' | 'openai-compatible';

export interface Department {
  id: string;
  name: string;
  floor: number;
  color: string;
  description: string;
  /** When true, tasks in this department may only run on internal models. */
  confidentialOnlyInternal: boolean;
  /** Adapter kinds allowed in this department; empty means all allowed. */
  allowedAdapters: AdapterKind[];
}

export type EmployeeStatus = 'idle' | 'working' | 'waiting' | 'error';

export interface Employee {
  id: string;
  name: string;
  title: string;
  departmentId: string;
  /** Employee id of the manager; null reports to the boss (Santino). */
  managerId: string | null;
  isLead: boolean;
  defaultModelId: string;
  /** Specific model within the default brain (e.g. a Grok variant via Cursor); passed as --model. */
  modelName?: string;
  allowedModelIds: string[];
  fallbackModelIds: string[];
  /** Working directory for CLI adapters; must be inside the workspace allowlist. */
  workspace: string;
  /**
   * Standing instructions from the boss (role, habits, what to check
   * first), sent to this employee's brain before every task. Optional:
   * state files written before this field existed simply have none.
   */
  instructions?: string;
  status: EmployeeStatus;
  currentTaskId: string | null;
  color: string;
}

export interface ModelConfig {
  id: string;
  name: string;
  adapter: AdapterKind;
  /** Model name passed to the runtime/endpoint; may be empty for CLI defaults. */
  model: string;
  /** True for company-internal models; confidential tasks require this. */
  internal: boolean;
  /** OpenAI-compatible base URL, e.g. http://localhost:11434/v1 (local config only). */
  endpoint?: string;
  /** Name of the environment variable holding the API key; never the key itself. */
  apiKeyEnv?: string;
}

export type TaskStatus =
  | 'queued'
  | 'awaiting_approval'
  | 'running'
  | 'done'
  | 'failed'
  | 'rejected'
  /** Closed by the boss from needs_verification without another attempt (#28). */
  | 'closed'
  | 'interrupted'
  /** Execute phase ended without proof the outward action happened; needs a human check. */
  | 'needs_verification';

/**
 * Statuses where a task still needs its employee/department and must
 * block deletion, import replacement, company replacement, and routine
 * overlap. needs_verification belongs here: the outward action may
 * already have happened, so refiring the routine could double-send,
 * and orphaning the task strands its approve-again path.
 */
export const ACTIVE_TASK_STATUSES: readonly TaskStatus[] = [
  'queued',
  'running',
  'awaiting_approval',
  'needs_verification',
];

export const isActiveTask = (task: { status: TaskStatus }): boolean =>
  ACTIVE_TASK_STATUSES.includes(task.status);

/** Outward tasks run in two phases: draft (no outward action), then execute after approval. */
export type TaskPhase = 'draft' | 'execute';

/**
 * One line in a work chain's conversation: the boss handing work to
 * the first employee, an employee passing it to a colleague with a
 * note, a result summary, or a system note (chain stopped, cancelled).
 * Names are snapshotted so the record still reads after an employee
 * is renamed or deleted. The thread rides on every task in the chain
 * (bounded: at most MAX_CHAIN_HOPS hops), so whichever hop the boss
 * opens, the whole conversation is there.
 */
export interface ThreadMessage {
  id: string;
  at: string;
  kind: 'boss' | 'handoff' | 'result' | 'note';
  fromEmployeeId: string | null;
  fromName: string;
  toEmployeeId: string | null;
  toName: string | null;
  message: string;
  /** The hop task this line belongs to. */
  taskId: string;
}

/** Hard cap on employee-to-employee hops in one work chain. */
export const MAX_CHAIN_HOPS = 8;

export interface Task {
  id: string;
  title: string;
  prompt: string;
  employeeId: string;
  departmentId: string;
  status: TaskStatus;
  /** Outward actions (send mail, comment, merge, print) need approval first. */
  outward: boolean;
  confidential: boolean;
  modelOverrideId: string | null;
  modelUsedId: string | null;
  /** Current/last phase for outward tasks; 'execute' for ordinary tasks. */
  phase: TaskPhase;
  /** Draft produced in the draft phase, shown verbatim in the approval queue. */
  draft: string | null;
  draftModelUsedId: string | null;
  /** True when the draft came from the mock adapter (never presented as real). */
  draftIsMock: boolean;
  /**
   * True once a tool-capable runtime has actually started the execute
   * phase, so the outward action may already have happened. Absent in
   * state files written before #28 (inferred on load for
   * needs_verification tasks).
   */
  executeAttempted?: boolean;
  result: string | null;
  /** True when the result came from the mock adapter (never presented as real). */
  resultIsMock: boolean;
  error: string | null;
  source: 'manual' | 'routine';
  routineId: string | null;
  /**
   * Work chain (employee-to-employee passing): every hop is its own
   * real task sharing chainId (the first hop's id). hopIndex is
   * 0-based; flowEmployeeIds lists who still gets the work after this
   * hop, in order (boss-specified flow); thread is the conversation
   * so far. Absent on ordinary single tasks.
   */
  chainId?: string;
  hopIndex?: number;
  flowEmployeeIds?: string[];
  thread?: ThreadMessage[];
  /** The note the previous colleague passed with this hop, if any. */
  handoffNote?: string;
  /** Colleague names this employee may pass to (stamped at creation). */
  handoffCandidates?: string[];
  /**
   * Present only in the pushed state: a finished task's long text was
   * trimmed to a preview so one huge result cannot bloat every push.
   * The full text is fetched on demand (GET /api/tasks/:id) before
   * the detail view shows it. Never set in the saved state file.
   */
  historyTruncated?: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface Routine {
  id: string;
  name: string;
  cron: string;
  employeeId: string;
  title: string;
  prompt: string;
  outward: boolean;
  confidential: boolean;
  enabled: boolean;
  lastRunMinute: string | null;
  lastRunAt: string | null;
  /**
   * Firings missed while the app was closed, counted at startup and
   * shown on the routine card until the next run. Missed firings are
   * never auto-run on reopen: that could spend quota or start an
   * outward action the boss did not ask for at that moment.
   */
  missedCount?: number;
  lastMissedAt?: string | null;
  /**
   * Firings that did not start while the app was running: skipped
   * because the previous task was still in progress ('overlap'), or
   * refused at dispatch ('failed', with the plain reason kept).
   * Shown on the routine card until the next successful run, so an
   * enabled routine never silently does nothing (round 23).
   */
  skippedCount?: number;
  lastSkippedAt?: string | null;
  lastSkipReason?: 'overlap' | 'failed' | null;
  lastSkipError?: string | null;
}

export interface Approval {
  id: string;
  taskId: string;
  status: 'pending' | 'approved' | 'rejected';
  createdAt: string;
  decidedAt: string | null;
}

export interface AuditEntry {
  id: string;
  at: string;
  action: string;
  detail: string;
}

import type { OfficeTheme, SavedThemePreset } from './theme.js';

export interface OfficeState {
  /** Scenery theme chosen in the Theme studio; absent = Warm Wood default. */
  theme?: OfficeTheme;
  /** Office designs the boss/AI composed and saved by name. */
  themePresets?: SavedThemePreset[];
  /** Company display name, set by the setup wizard (older state files may lack it). */
  companyName?: string;
  /** Brain new employees start with; absent = demo (mock). */
  defaultModelId?: string;
  /** One-time migrations applied to persisted state. */
  meta?: {
    /** On-disk format version of state.json (see server/migrate.ts). */
    schemaVersion?: number;
    /** App version that last opened this data (upgrade detection). */
    appVersion?: string;
    /**
     * Set on the first launch after the data was migrated/upgraded;
     * the UI shows a plain "updated, everything carried over" notice
     * until the boss dismisses it.
     */
    upgradeNotice?: { fromVersion: number; toVersion: number; at: string };
    mockFallbackStripped?: boolean;
    companyCreated?: boolean;
    lastSeenAt?: string;
    /** Set in memory when persisting failed; the UI warns instead of pretending it saved. */
    saveError?: string;
  };
  departments: Department[];
  employees: Employee[];
  models: ModelConfig[];
  tasks: Task[];
  routines: Routine[];
  approvals: Approval[];
  audit: AuditEntry[];
  /**
   * Present only in the state pushed to the browser: the push keeps
   * active work plus the newest slice of history (see
   * server/publicState.ts), and these are the honest full totals so
   * counts never under-report. Absent in the saved state file.
   */
  history?: {
    tasksTotal: number;
    taskCounts: Record<string, number>;
    approvalsTotal: number;
    auditTotal: number;
  };
  /**
   * Present only in the state pushed to the browser: employees whose
   * chosen specific model is no longer in their account's last known
   * model list (round 22). Derived server-side from the model catalog
   * cache on every push, never saved — the employee's setting itself
   * is kept exactly as chosen, and every surface (org chart, employee
   * table/card, task form) warns instead of silently swapping.
   */
  modelWarnings?: {
    employeeId: string;
    employeeName: string;
    modelName: string;
    suggestions: string[];
  }[];
}
