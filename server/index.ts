import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import { loadConfig } from './config.js';
import { Store } from './store.js';
import { createTask, decideApproval, newId } from './dispatch.js';
import { startScheduler } from './scheduler.js';
import type { Department, Employee, ModelConfig, OfficeState } from '../shared/types.js';

const config = loadConfig();
const store = new Store(config.dataDir);
const app = Fastify({ logger: false });

// Optional local token; the server only ever binds 127.0.0.1.
app.addHook('onRequest', async (req, reply) => {
  if (!config.token) return;
  if (!req.url.startsWith('/api/')) return;
  const header = req.headers.authorization ?? '';
  const query = (req.query as Record<string, string> | undefined)?.token;
  if (header !== `Bearer ${config.token}` && query !== config.token) {
    await reply.code(401).send({ error: 'unauthorized' });
  }
});

app.get('/api/health', async () => ({ ok: true, name: 'agent-quarter' }));
app.get('/api/state', async () => store.state);

app.post('/api/tasks', async (req, reply) => {
  const body = req.body as {
    title?: string; prompt?: string; employeeId?: string;
    outward?: boolean; confidential?: boolean; modelOverrideId?: string | null;
  };
  if (!body.title || !body.employeeId) {
    return reply.code(400).send({ error: 'title 與 employeeId 必填' });
  }
  try {
    const task = createTask(store, config, {
      title: body.title,
      prompt: body.prompt ?? body.title,
      employeeId: body.employeeId,
      outward: body.outward,
      confidential: body.confidential,
      modelOverrideId: body.modelOverrideId ?? null,
    });
    return task;
  } catch (err) {
    return reply.code(400).send({ error: String(err instanceof Error ? err.message : err) });
  }
});

app.post('/api/tasks/:id/approve', async (req, reply) => {
  try {
    return decideApproval(store, config, (req.params as { id: string }).id, true);
  } catch (err) {
    return reply.code(400).send({ error: String(err instanceof Error ? err.message : err) });
  }
});

app.post('/api/tasks/:id/reject', async (req, reply) => {
  try {
    return decideApproval(store, config, (req.params as { id: string }).id, false);
  } catch (err) {
    return reply.code(400).send({ error: String(err instanceof Error ? err.message : err) });
  }
});

app.patch('/api/employees/:id', async (req, reply) => {
  const employee = store.state.employees.find((e) => e.id === (req.params as { id: string }).id);
  if (!employee) return reply.code(404).send({ error: '找不到員工' });
  const body = req.body as Partial<Employee>;
  for (const key of ['name', 'title', 'departmentId', 'managerId', 'defaultModelId', 'workspace', 'isLead', 'color'] as const) {
    if (body[key] !== undefined) Object.assign(employee, { [key]: body[key] });
  }
  if (body.allowedModelIds) employee.allowedModelIds = body.allowedModelIds;
  if (body.fallbackModelIds) employee.fallbackModelIds = body.fallbackModelIds;
  store.audit('employee.updated', `${employee.name} 設定已更新`);
  store.save();
  return employee;
});

app.post('/api/employees', async (req, reply) => {
  const body = req.body as Partial<Employee>;
  if (!body.name || !body.departmentId) return reply.code(400).send({ error: 'name 與 departmentId 必填' });
  const employee: Employee = {
    id: newId('emp'),
    name: body.name,
    title: body.title ?? '專員',
    departmentId: body.departmentId,
    managerId: body.managerId ?? null,
    isLead: body.isLead ?? false,
    defaultModelId: body.defaultModelId ?? 'mock',
    allowedModelIds: body.allowedModelIds ?? store.state.models.map((m) => m.id),
    fallbackModelIds: body.fallbackModelIds ?? ['mock'],
    workspace: body.workspace ?? '',
    status: 'idle',
    currentTaskId: null,
    color: body.color ?? '#577590',
  };
  store.state.employees.push(employee);
  store.audit('employee.created', `新員工 ${employee.name}`);
  store.save();
  return employee;
});

app.post('/api/departments', async (req, reply) => {
  const body = req.body as Partial<Department>;
  if (!body.name) return reply.code(400).send({ error: 'name 必填' });
  const department: Department = {
    id: newId('dept'),
    name: body.name,
    floor: body.floor ?? 1,
    color: body.color ?? '#577590',
    description: body.description ?? '',
    confidentialOnlyInternal: body.confidentialOnlyInternal ?? false,
    allowedAdapters: body.allowedAdapters ?? [],
  };
  store.state.departments.push(department);
  store.audit('department.created', `新部門 ${department.name}（${department.floor}F）`);
  store.save();
  return department;
});

app.patch('/api/departments/:id', async (req, reply) => {
  const department = store.state.departments.find((d) => d.id === (req.params as { id: string }).id);
  if (!department) return reply.code(404).send({ error: '找不到部門' });
  const body = req.body as Partial<Department>;
  for (const key of ['name', 'floor', 'color', 'description', 'confidentialOnlyInternal', 'allowedAdapters'] as const) {
    if (body[key] !== undefined) Object.assign(department, { [key]: body[key] });
  }
  // Employees follow their department to the new floor automatically (floor lives on the department).
  for (const task of store.state.tasks) {
    if (task.departmentId === department.id) task.updatedAt = new Date().toISOString();
  }
  store.audit('department.updated', `${department.name}（${department.floor}F）設定已更新`);
  store.save();
  return department;
});

app.delete('/api/departments/:id', async (req, reply) => {
  const id = (req.params as { id: string }).id;
  const department = store.state.departments.find((d) => d.id === id);
  if (!department) return reply.code(404).send({ error: '找不到部門' });
  const members = store.state.employees.filter((e) => e.departmentId === id);
  if (members.length > 0) {
    return reply.code(400).send({ error: `部門裡還有 ${members.length} 位員工，先把他們搬到其他部門再刪除` });
  }
  store.state.departments = store.state.departments.filter((d) => d.id !== id);
  store.audit('department.deleted', `刪除部門 ${department.name}`);
  store.save();
  return { ok: true };
});

app.delete('/api/employees/:id', async (req, reply) => {
  const id = (req.params as { id: string }).id;
  const employee = store.state.employees.find((e) => e.id === id);
  if (!employee) return reply.code(404).send({ error: '找不到員工' });
  if (employee.status === 'working') {
    return reply.code(400).send({ error: '員工正在執行任務，不能刪除' });
  }
  // Direct reports move up to the deleted employee's manager.
  for (const e of store.state.employees) {
    if (e.managerId === id) e.managerId = employee.managerId;
  }
  store.state.employees = store.state.employees.filter((e) => e.id !== id);
  store.audit('employee.deleted', `刪除員工 ${employee.name}`);
  store.save();
  return { ok: true };
});

/** Export org configuration (departments/employees/models/routines) without secrets. */
app.get('/api/config/export', async () => ({
  version: 1,
  departments: store.state.departments,
  employees: store.state.employees.map(({ status, currentTaskId, ...rest }) => rest),
  models: store.state.models.map(({ endpoint, apiKeyEnv, ...rest }) => rest),
  routines: store.state.routines.map(({ lastRunMinute, lastRunAt, ...rest }) => rest),
}));

app.post('/api/config/import', async (req, reply) => {
  const body = req.body as {
    departments?: Department[]; employees?: Employee[];
    models?: ModelConfig[]; routines?: OfficeState['routines'];
  };
  if (!Array.isArray(body.departments) || !Array.isArray(body.employees) || !Array.isArray(body.models)) {
    return reply.code(400).send({ error: '匯入格式錯誤：需要 departments / employees / models 陣列' });
  }
  const deptIds = new Set(body.departments.map((d) => d.id));
  const modelIds = new Set(body.models.map((m) => m.id));
  for (const e of body.employees) {
    if (!deptIds.has(e.departmentId)) {
      return reply.code(400).send({ error: `員工 ${e.name} 的部門不存在：${e.departmentId}` });
    }
    if (!modelIds.has(e.defaultModelId)) {
      return reply.code(400).send({ error: `員工 ${e.name} 的預設 model 不存在：${e.defaultModelId}` });
    }
  }
  // Preserve locally configured endpoints/keys-env by model id; import never carries secrets.
  const existingModels = new Map(store.state.models.map((m) => [m.id, m]));
  store.state.departments = body.departments;
  store.state.employees = body.employees.map((e) => ({ ...e, status: 'idle' as const, currentTaskId: null }));
  store.state.models = body.models.map((m) => ({
    ...m,
    endpoint: existingModels.get(m.id)?.endpoint ?? '',
    apiKeyEnv: existingModels.get(m.id)?.apiKeyEnv,
  }));
  if (Array.isArray(body.routines)) {
    store.state.routines = body.routines.map((r) => ({ ...r, lastRunMinute: null, lastRunAt: null }));
  }
  store.audit('config.imported', `匯入組織設定：${body.departments.length} 部門、${body.employees.length} 員工`);
  store.save();
  return { ok: true };
});

app.patch('/api/models/:id', async (req, reply) => {
  const model = store.state.models.find((m) => m.id === (req.params as { id: string }).id);
  if (!model) return reply.code(404).send({ error: '找不到 model' });
  const body = req.body as Partial<ModelConfig>;
  // Endpoint/model name are local settings stored in data/ (gitignored), never in the repo.
  for (const key of ['name', 'model', 'endpoint', 'apiKeyEnv'] as const) {
    if (body[key] !== undefined) Object.assign(model, { [key]: body[key] });
  }
  if (body.internal !== undefined) model.internal = body.internal;
  store.audit('model.updated', `model「${model.name}」設定已更新`);
  store.save();
  return model;
});

app.post('/api/routines/:id/toggle', async (req, reply) => {
  const routine = store.state.routines.find((r) => r.id === (req.params as { id: string }).id);
  if (!routine) return reply.code(404).send({ error: '找不到 routine' });
  routine.enabled = !routine.enabled;
  store.audit('routine.toggled', `「${routine.name}」${routine.enabled ? '啟用' : '停用'}`);
  store.save();
  return routine;
});

app.post('/api/routines/:id/run', async (req, reply) => {
  const routine = store.state.routines.find((r) => r.id === (req.params as { id: string }).id);
  if (!routine) return reply.code(404).send({ error: '找不到 routine' });
  routine.lastRunAt = new Date().toISOString();
  try {
    return createTask(store, config, {
      title: routine.title,
      prompt: routine.prompt,
      employeeId: routine.employeeId,
      outward: routine.outward,
      confidential: routine.confidential,
      source: 'routine',
      routineId: routine.id,
    });
  } catch (err) {
    return reply.code(400).send({ error: String(err instanceof Error ? err.message : err) });
  }
});

// Serve the built frontend in production (npm run build first).
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const distDir = join(root, 'dist');
if (existsSync(distDir)) {
  await app.register(fastifyStatic, { root: distDir });
  app.setNotFoundHandler(async (req, reply) => {
    if (req.url.startsWith('/api/')) return reply.code(404).send({ error: 'not found' });
    return reply.sendFile('index.html');
  });
}

startScheduler(store, config);
await app.listen({ host: '127.0.0.1', port: config.port });
console.log(`Agent Quarter 已啟動：http://127.0.0.1:${config.port}`);
