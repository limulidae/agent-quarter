export type AdapterKind =
  | 'mock'
  | 'claude-code'
  | 'cursor'
  | 'antigravity'
  | 'gemini'
  | 'opencode'
  | 'openai-compatible';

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
  allowedModelIds: string[];
  fallbackModelIds: string[];
  /** Working directory for CLI adapters; must be inside the workspace allowlist. */
  workspace: string;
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
  | 'rejected';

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
  result: string | null;
  error: string | null;
  source: 'manual' | 'routine';
  routineId: string | null;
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

export interface OfficeState {
  departments: Department[];
  employees: Employee[];
  models: ModelConfig[];
  tasks: Task[];
  routines: Routine[];
  approvals: Approval[];
  audit: AuditEntry[];
}
