import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Task } from '../shared/types.js';
import { runAdapter } from './adapters.js';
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
 * Create a task. Outward actions wait in the approval queue; everything else
 * dispatches immediately. Policy violations fail the task with a clear error.
 */
export function createTask(store: Store, config: AppConfig, input: CreateTaskInput): Task {
  const employee = store.state.employees.find((e) => e.id === input.employeeId);
  if (!employee) throw new Error(`找不到員工：${input.employeeId}`);
  const now = new Date().toISOString();
  const task: Task = {
    id: newId('task'),
    title: input.title,
    prompt: input.prompt,
    employeeId: employee.id,
    departmentId: employee.departmentId,
    status: 'queued',
    outward: input.outward ?? false,
    confidential: input.confidential ?? false,
    modelOverrideId: input.modelOverrideId ?? null,
    modelUsedId: null,
    result: null,
    error: null,
    source: input.source ?? 'manual',
    routineId: input.routineId ?? null,
    createdAt: now,
    updatedAt: now,
  };
  store.state.tasks.unshift(task);
  store.audit('task.created', `${employee.name} ← 「${task.title}」${task.outward ? '（對外動作，待批准）' : ''}`);

  if (task.outward) {
    task.status = 'awaiting_approval';
    employee.status = 'waiting';
    store.state.approvals.unshift({
      id: newId('approval'),
      taskId: task.id,
      status: 'pending',
      createdAt: now,
      decidedAt: null,
    });
    store.save();
    return task;
  }
  store.save();
  void runTask(store, config, task.id);
  return task;
}

export async function runTask(store: Store, config: AppConfig, taskId: string): Promise<void> {
  const task = store.state.tasks.find((t) => t.id === taskId);
  if (!task || task.status === 'running') return;
  const employee = store.state.employees.find((e) => e.id === task.employeeId);
  const department = store.state.departments.find((d) => d.id === task.departmentId);
  if (!employee || !department) return;

  const { candidates, error } = resolveCandidates(employee, department, task, store.state.models);
  if (error || candidates.length === 0) {
    task.status = 'failed';
    task.error = error ?? '沒有可用的 model';
    task.updatedAt = new Date().toISOString();
    employee.status = 'error';
    store.audit('task.failed', `「${task.title}」：${task.error}`);
    store.save();
    return;
  }

  const cwd = employee.workspace || join(config.dataDir, 'workspaces', employee.id);
  if (!isInsideAllowlist(cwd, config.workspaces)) {
    task.status = 'failed';
    task.error = `員工工作目錄不在允許清單內：${cwd}（在 config.local.json 的 workspaces 加入）`;
    task.updatedAt = new Date().toISOString();
    employee.status = 'error';
    store.audit('task.failed', `「${task.title}」：${task.error}`);
    store.save();
    return;
  }
  mkdirSync(cwd, { recursive: true });

  task.status = 'running';
  employee.status = 'working';
  employee.currentTaskId = task.id;
  store.save();

  let lastError = '';
  for (const model of candidates) {
    task.modelUsedId = model.id;
    store.save();
    const result = await runAdapter(config, model, employee, task, cwd);
    if (result.ok) {
      task.status = 'done';
      task.result = result.output;
      task.error = null;
      employee.status = 'idle';
      employee.currentTaskId = null;
      task.updatedAt = new Date().toISOString();
      store.audit('task.done', `「${task.title}」由 ${employee.name} 以 ${model.name} 完成`);
      store.save();
      return;
    }
    lastError = result.error ?? 'adapter 失敗';
    store.audit('task.fallback', `「${task.title}」${model.name} 失敗：${lastError}`);
  }

  task.status = 'failed';
  task.error = lastError;
  employee.status = 'error';
  employee.currentTaskId = null;
  task.updatedAt = new Date().toISOString();
  store.audit('task.failed', `「${task.title}」：${lastError}`);
  store.save();
}

export function decideApproval(
  store: Store,
  config: AppConfig,
  taskId: string,
  approve: boolean,
): Task {
  const task = store.state.tasks.find((t) => t.id === taskId);
  if (!task) throw new Error(`找不到任務：${taskId}`);
  const approval = store.state.approvals.find((a) => a.taskId === taskId && a.status === 'pending');
  if (!approval) throw new Error('這個任務沒有待批准項目');
  approval.status = approve ? 'approved' : 'rejected';
  approval.decidedAt = new Date().toISOString();
  const employee = store.state.employees.find((e) => e.id === task.employeeId);
  if (approve) {
    task.status = 'queued';
    store.audit('approval.approved', `批准「${task.title}」`);
    store.save();
    void runTask(store, config, task.id);
  } else {
    task.status = 'rejected';
    if (employee && employee.currentTaskId === null) employee.status = 'idle';
    store.audit('approval.rejected', `拒絕「${task.title}」`);
    store.save();
  }
  task.updatedAt = new Date().toISOString();
  return task;
}
