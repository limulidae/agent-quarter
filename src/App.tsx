import { useCallback, useEffect, useMemo, useState } from 'react';
import type { Department, Employee, OfficeState } from '../shared/types';
import { fetchState, patchJson, postJson } from './api';
import Office3D from './Office3D';

type Tab = 'office' | 'org' | 'tasks' | 'routines' | 'approvals' | 'models' | 'settings';

const STATUS_LABEL: Record<Employee['status'], string> = {
  idle: '閒置', working: '工作中', waiting: '等批准', error: '出錯',
};
const TASK_LABEL: Record<string, string> = {
  queued: '排隊中', awaiting_approval: '待批准', running: '執行中',
  done: '完成', failed: '失敗', rejected: '已拒絕',
};

export default function App() {
  const [state, setState] = useState<OfficeState | null>(null);
  const [error, setError] = useState('');
  const [tab, setTab] = useState<Tab>('office');
  const [floor, setFloor] = useState<number | 'all'>('all');
  const [selectedId, setSelectedId] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      setState(await fetchState());
      setError('');
    } catch (err) {
      setError(`連不到本機 server：${String(err)}`);
    }
  }, []);

  useEffect(() => {
    void refresh();
    const timer = setInterval(() => void refresh(), 2500);
    return () => clearInterval(timer);
  }, [refresh]);

  const floors = useMemo(
    () => (state ? [...new Set(state.departments.map((d) => d.floor))].sort((a, b) => a - b) : []),
    [state],
  );
  const pendingApprovals = state?.approvals.filter((a) => a.status === 'pending').length ?? 0;
  const selected = state?.employees.find((e) => e.id === selectedId) ?? null;

  if (!state) {
    return <div className="loading">Agent Quarter 載入中…{error && <p className="error">{error}</p>}</div>;
  }

  const deptOf = (e: Employee) => state.departments.find((d) => d.id === e.departmentId);
  const modelName = (id: string | null) => state.models.find((m) => m.id === id)?.name ?? id ?? '—';
  const jumpToEmployee = (employee: Employee) => {
    setSelectedId(employee.id);
    const dept = deptOf(employee);
    if (dept) setFloor(dept.floor);
    setTab('office');
  };

  return (
    <div className="app">
      <header>
        <div>
          <h1>Agent Quarter</h1>
          <p>AI 公司辦公室 · {state.departments.length} 個部門 · {floors.length} 層樓 · {state.employees.length} 位員工</p>
        </div>
        <nav>
          {([
            ['office', '辦公室'], ['org', '組織圖'], ['tasks', '任務板'],
            ['routines', '主動巡邏'], ['approvals', `批准${pendingApprovals ? ` (${pendingApprovals})` : ''}`],
            ['models', 'Model'], ['settings', '組織設定'],
          ] as [Tab, string][]).map(([key, label]) => (
            <button key={key} className={tab === key ? 'active' : ''} onClick={() => setTab(key)}>{label}</button>
          ))}
        </nav>
      </header>
      {error && <p className="error banner">{error}</p>}

      {tab === 'office' && (
        <main className="office-layout">
          <section className="office-main">
            <div className="floor-switcher">
              <button className={floor === 'all' ? 'active' : ''} onClick={() => setFloor('all')}>全棟俯瞰</button>
              {floors.map((f) => {
                const waiting = state.employees.filter(
                  (e) => deptOf(e)?.floor === f && e.status === 'waiting',
                ).length;
                return (
                  <button key={f} className={floor === f ? 'active' : ''} onClick={() => setFloor(f)}>
                    {f}F{waiting > 0 && <span className="badge">{waiting}</span>}
                  </button>
                );
              })}
              <span className="hint">拖曳旋轉 · 滾輪縮放 · 點員工看資料</span>
            </div>
            <Office3D state={state} floor={floor} selectedId={selectedId} onSelect={setSelectedId} />
            <div className="dept-cards">
              {state.departments
                .filter((d) => floor === 'all' || d.floor === floor)
                .map((d) => (
                  <article key={d.id} className="card" style={{ borderTopColor: d.color }}>
                    <h3>{d.name} <small>{d.floor}F</small></h3>
                    <p>{d.description}</p>
                    <ul>
                      {state.employees.filter((e) => e.departmentId === d.id).map((e) => (
                        <li key={e.id}>
                          <button className="link" onClick={() => setSelectedId(e.id)}>
                            <span className={`dot ${e.status}`} />{e.name} · {e.title}
                          </button>
                          <small>{modelName(e.defaultModelId)}</small>
                        </li>
                      ))}
                    </ul>
                  </article>
                ))}
            </div>
          </section>
          <aside className="side">
            {selected ? (
              <EmployeeCard
                state={state} employee={selected} deptOf={deptOf} modelName={modelName}
                onChanged={refresh} onClose={() => setSelectedId(null)}
              />
            ) : (
              <div className="card">
                <h3>老闆 Santino</h3>
                <p>點辦公室裡的員工，或左邊部門名單，看他的職稱、主管、model 和目前任務。</p>
                <p>待批准：{pendingApprovals} 件 · 執行中：{state.tasks.filter((t) => t.status === 'running').length} 件</p>
              </div>
            )}
            <TaskForm state={state} onChanged={refresh} />
          </aside>
        </main>
      )}

      {tab === 'org' && (
        <main className="panel">
          <h2>組織圖</h2>
          <OrgTree state={state} managerId={null} depth={0} onPick={jumpToEmployee} modelName={modelName} />
        </main>
      )}

      {tab === 'tasks' && (
        <main className="panel">
          <h2>任務板</h2>
          <TaskForm state={state} onChanged={refresh} />
          <TaskList state={state} modelName={modelName} />
        </main>
      )}

      {tab === 'routines' && (
        <main className="panel">
          <h2>主動巡邏（Routines）</h2>
          <p className="hint">啟用後，server 會依 cron 時間自動派工給員工。預設停用，先確認員工 model 設定好再啟用。</p>
          {state.routines.map((r) => {
            const employee = state.employees.find((e) => e.id === r.employeeId);
            return (
              <article key={r.id} className="card row">
                <div>
                  <h3>{r.name}</h3>
                  <p>{employee?.name} · cron <code>{r.cron}</code>{r.outward ? ' · 對外動作需批准' : ''}</p>
                  <p>{r.prompt}</p>
                  {r.lastRunAt && <small>上次執行：{new Date(r.lastRunAt).toLocaleString()}</small>}
                </div>
                <div className="actions">
                  <button onClick={() => void postJson(`/api/routines/${r.id}/toggle`, {}).then(refresh)}>
                    {r.enabled ? '停用' : '啟用'}
                  </button>
                  <button onClick={() => void postJson(`/api/routines/${r.id}/run`, {}).then(refresh)}>立刻跑</button>
                </div>
              </article>
            );
          })}
        </main>
      )}

      {tab === 'approvals' && (
        <main className="panel">
          <h2>批准佇列</h2>
          <p className="hint">寄信、留言、合併、列印等對外動作，先經你批准才會真的執行。</p>
          {state.approvals.filter((a) => a.status === 'pending').length === 0 && <p>目前沒有待批准項目。</p>}
          {state.approvals.filter((a) => a.status === 'pending').map((a) => {
            const task = state.tasks.find((t) => t.id === a.taskId);
            if (!task) return null;
            const employee = state.employees.find((e) => e.id === task.employeeId);
            return (
              <article key={a.id} className="card row">
                <div>
                  <h3>{task.title}</h3>
                  <p>{employee?.name} · {task.prompt}</p>
                </div>
                <div className="actions">
                  <button className="primary" onClick={() => void postJson(`/api/tasks/${task.id}/approve`, {}).then(refresh)}>批准執行</button>
                  <button onClick={() => void postJson(`/api/tasks/${task.id}/reject`, {}).then(refresh)}>拒絕</button>
                </div>
              </article>
            );
          })}
          <h3>最近紀錄</h3>
          <ul className="audit">
            {state.audit.slice(0, 30).map((entry) => (
              <li key={entry.id}><small>{new Date(entry.at).toLocaleString()}</small> {entry.detail}</li>
            ))}
          </ul>
        </main>
      )}

      {tab === 'models' && <ModelsPanel state={state} onChanged={refresh} />}
      {tab === 'settings' && <SettingsPanel state={state} onChanged={refresh} />}
    </div>
  );
}

function EmployeeCard({ state, employee, deptOf, modelName, onChanged, onClose }: {
  state: OfficeState;
  employee: Employee;
  deptOf: (e: Employee) => Department | undefined;
  modelName: (id: string | null) => string;
  onChanged: () => Promise<void>;
  onClose: () => void;
}) {
  const dept = deptOf(employee);
  const manager = state.employees.find((e) => e.id === employee.managerId);
  const currentTask = state.tasks.find((t) => t.id === employee.currentTaskId);
  return (
    <div className="card">
      <div className="row">
        <h3>{employee.name} · {employee.title}</h3>
        <button className="link" onClick={onClose}>關閉</button>
      </div>
      <p>{dept?.name}（{dept?.floor}F）· 主管：{manager?.name ?? 'Santino'} · 狀態：{STATUS_LABEL[employee.status]}</p>
      <p>目前任務：{currentTask?.title ?? '無'}</p>
      <label>
        預設 model
        <select
          value={employee.defaultModelId}
          onChange={(e) => void patchJson(`/api/employees/${employee.id}`, { defaultModelId: e.target.value }).then(onChanged)}
        >
          {state.models.map((m) => (
            <option key={m.id} value={m.id}>{m.name}{m.internal ? '（內部）' : ''}</option>
          ))}
        </select>
      </label>
      <p><small>備援：{employee.fallbackModelIds.map(modelName).join('、') || '無'}。完整設定在「組織設定」。</small></p>
    </div>
  );
}

function TaskForm({ state, onChanged }: { state: OfficeState; onChanged: () => Promise<void> }) {
  const [title, setTitle] = useState('');
  const [employeeId, setEmployeeId] = useState(state.employees[0]?.id ?? '');
  const [modelOverrideId, setModelOverrideId] = useState('');
  const [outward, setOutward] = useState(false);
  const [confidential, setConfidential] = useState(false);
  const [message, setMessage] = useState('');
  const submit = async () => {
    if (!title.trim()) return;
    try {
      await postJson('/api/tasks', {
        title, prompt: title, employeeId, outward, confidential,
        modelOverrideId: modelOverrideId || null,
      });
      setTitle('');
      setMessage(outward ? '已送出，等你批准後執行。' : '已派工。');
      await onChanged();
    } catch (err) {
      setMessage(String(err instanceof Error ? err.message : err));
    }
  };
  return (
    <div className="card">
      <h3>派工</h3>
      <input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="任務內容，例如：整理今天的新聞重點" />
      <label>員工
        <select value={employeeId} onChange={(e) => setEmployeeId(e.target.value)}>
          {state.employees.map((e) => <option key={e.id} value={e.id}>{e.name} · {e.title}</option>)}
        </select>
      </label>
      <label>指定 model（不選用員工預設）
        <select value={modelOverrideId} onChange={(e) => setModelOverrideId(e.target.value)}>
          <option value="">員工預設</option>
          {state.models.map((m) => <option key={m.id} value={m.id}>{m.name}{m.internal ? '（內部）' : ''}</option>)}
        </select>
      </label>
      <label className="check"><input type="checkbox" checked={outward} onChange={(e) => setOutward(e.target.checked)} /> 對外動作（需批准）</label>
      <label className="check"><input type="checkbox" checked={confidential} onChange={(e) => setConfidential(e.target.checked)} /> 機密（只准內部 model）</label>
      <button className="primary" onClick={() => void submit()}>派工</button>
      {message && <p className="hint">{message}</p>}
    </div>
  );
}

function TaskList({ state, modelName }: { state: OfficeState; modelName: (id: string | null) => string }) {
  if (state.tasks.length === 0) return <p>還沒有任務，從上面派第一件工。</p>;
  return (
    <div>
      {state.tasks.slice(0, 50).map((task) => {
        const employee = state.employees.find((e) => e.id === task.employeeId);
        return (
          <article key={task.id} className="card">
            <div className="row">
              <h3>{task.title}</h3>
              <span className={`pill ${task.status}`}>{TASK_LABEL[task.status]}</span>
            </div>
            <p>{employee?.name} · model：{modelName(task.modelUsedId ?? task.modelOverrideId)}
              {task.source === 'routine' ? ' · routine 派工' : ''}{task.confidential ? ' · 機密' : ''}</p>
            {task.result && <pre>{task.result}</pre>}
            {task.error && <p className="error">{task.error}</p>}
          </article>
        );
      })}
    </div>
  );
}

function OrgTree({ state, managerId, depth, onPick, modelName }: {
  state: OfficeState;
  managerId: string | null;
  depth: number;
  onPick: (e: Employee) => void;
  modelName: (id: string | null) => string;
}) {
  const reports = state.employees.filter((e) => e.managerId === managerId);
  return (
    <ul className="org" style={{ marginLeft: depth * 28 }}>
      {depth === 0 && (
        <li>
          <div className="org-node boss"><strong>Santino</strong><span>老闆</span></div>
          <OrgTree state={state} managerId={null} depth={1} onPick={onPick} modelName={modelName} />
        </li>
      )}
      {depth > 0 && reports.map((employee) => {
        const dept = state.departments.find((d) => d.id === employee.departmentId);
        return (
          <li key={employee.id}>
            <button className="org-node" onClick={() => onPick(employee)}>
              <span className={`dot ${employee.status}`} />
              <strong>{employee.name}</strong>
              <span>{employee.title} · {dept?.name} {dept?.floor}F · {modelName(employee.defaultModelId)}</span>
            </button>
            <OrgTree state={state} managerId={employee.id} depth={depth + 1} onPick={onPick} modelName={modelName} />
          </li>
        );
      })}
    </ul>
  );
}

function ModelsPanel({ state, onChanged }: { state: OfficeState; onChanged: () => Promise<void> }) {
  return (
    <main className="panel">
      <h2>Model 目錄</h2>
      <p className="hint">
        Adapter 是轉接頭：一種 runtime 一個 adapter，裡面可選不同 model。
        Endpoint 與金鑰只存本機（data/ 與環境變數），不會進 GitHub repo。
      </p>
      {state.models.map((model) => (
        <article key={model.id} className="card">
          <div className="row">
            <h3>{model.name}</h3>
            <span className="pill">{model.adapter}{model.internal ? ' · 內部' : ''}</span>
          </div>
          <div className="grid2">
            <label>Model 名稱
              <input
                defaultValue={model.model}
                placeholder="例如 opus / 公司 model 名稱"
                onBlur={(e) => void patchJson(`/api/models/${model.id}`, { model: e.target.value }).then(onChanged)}
              />
            </label>
            {model.adapter === 'openai-compatible' && (
              <>
                <label>Endpoint（本機設定）
                  <input
                    defaultValue={model.endpoint ?? ''}
                    placeholder="http://localhost:11434/v1"
                    onBlur={(e) => void patchJson(`/api/models/${model.id}`, { endpoint: e.target.value }).then(onChanged)}
                  />
                </label>
                <label>金鑰環境變數名稱
                  <input
                    defaultValue={model.apiKeyEnv ?? ''}
                    placeholder="INTERNAL_MODEL_API_KEY"
                    onBlur={(e) => void patchJson(`/api/models/${model.id}`, { apiKeyEnv: e.target.value }).then(onChanged)}
                  />
                </label>
              </>
            )}
          </div>
        </article>
      ))}
    </main>
  );
}

function SettingsPanel({ state, onChanged }: { state: OfficeState; onChanged: () => Promise<void> }) {
  const [message, setMessage] = useState('');
  const floors = [...new Set(state.departments.map((d) => d.floor))].sort((a, b) => a - b);
  const nextFloor = (floors[floors.length - 1] ?? 0) + 1;

  const run = async (fn: () => Promise<unknown>, ok: string) => {
    try {
      await fn();
      setMessage(ok);
      await onChanged();
    } catch (err) {
      setMessage(String(err instanceof Error ? err.message : err));
    }
  };

  const exportConfig = async () => {
    const res = await fetch('/api/config/export');
    const data = await res.json();
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'agent-quarter-config.json';
    a.click();
    URL.revokeObjectURL(url);
  };

  const importConfig = async (file: File) => {
    const text = await file.text();
    await run(() => postJson('/api/config/import', JSON.parse(text)), '組織設定已匯入。');
  };

  return (
    <main className="panel">
      <h2>組織設定</h2>
      <p className="hint">
        幾層樓、幾個部門、誰在哪個部門，都在這裡設定，存進本機 data/，組織圖和 3D 辦公室即時反映。
        樓層由部門的樓層欄位決定：把部門設到新的樓層數字，就等於開新樓層。
      </p>
      {message && <p className="banner">{message}</p>}
      <div className="actions">
        <button onClick={() => void exportConfig()}>匯出組織設定 JSON</button>
        <label className="button-like">
          匯入組織設定 JSON
          <input
            type="file" accept="application/json" hidden
            onChange={(e) => { const f = e.target.files?.[0]; if (f) void importConfig(f); }}
          />
        </label>
      </div>

      <h3>部門（{state.departments.length} 個 · {floors.length} 層樓）</h3>
      {state.departments.map((dept) => (
        <DepartmentEditor key={dept.id} state={state} dept={dept} run={run} />
      ))}
      <NewDepartment nextFloor={nextFloor} run={run} />

      <h3>員工（{state.employees.length} 位）</h3>
      {state.employees.map((employee) => (
        <EmployeeEditor key={employee.id} state={state} employee={employee} run={run} />
      ))}
      <NewEmployee state={state} run={run} />
    </main>
  );
}

type RunFn = (fn: () => Promise<unknown>, ok: string) => Promise<void>;

function DepartmentEditor({ state, dept, run }: { state: OfficeState; dept: Department; run: RunFn }) {
  const members = state.employees.filter((e) => e.departmentId === dept.id);
  const [name, setName] = useState(dept.name);
  const [floor, setFloor] = useState(dept.floor);
  const [description, setDescription] = useState(dept.description);
  const [confidential, setConfidential] = useState(dept.confidentialOnlyInternal);
  useEffect(() => { setName(dept.name); setFloor(dept.floor); setDescription(dept.description); setConfidential(dept.confidentialOnlyInternal); }, [dept]);
  return (
    <article className="card">
      <div className="grid3">
        <label>部門名稱<input value={name} onChange={(e) => setName(e.target.value)} /></label>
        <label>樓層<input type="number" min={1} value={floor} onChange={(e) => setFloor(Number(e.target.value))} /></label>
        <label>說明<input value={description} onChange={(e) => setDescription(e.target.value)} /></label>
      </div>
      <p className="hint">成員：{members.map((m) => m.name).join('、') || '無'}</p>
      <label className="check">
        <input type="checkbox" checked={confidential} onChange={(e) => setConfidential(e.target.checked)} />
        機密部門（只准內部 model）
      </label>
      <div className="actions">
        <button className="primary" onClick={() => void run(
          () => patchJson(`/api/departments/${dept.id}`, { name, floor, description, confidentialOnlyInternal: confidential }),
          `${name} 已更新（${floor}F）。`,
        )}>儲存</button>
        <button onClick={() => void run(
          () => fetch(`/api/departments/${dept.id}`, { method: 'DELETE' }).then(async (r) => {
            if (!r.ok) throw new Error(((await r.json()) as { error: string }).error);
          }),
          `${dept.name} 已刪除。`,
        )}>刪除部門</button>
      </div>
    </article>
  );
}

function NewDepartment({ nextFloor, run }: { nextFloor: number; run: RunFn }) {
  const [name, setName] = useState('');
  const [floor, setFloor] = useState(nextFloor);
  useEffect(() => setFloor(nextFloor), [nextFloor]);
  return (
    <article className="card dashed">
      <h4>新增部門</h4>
      <div className="grid3">
        <label>部門名稱<input value={name} onChange={(e) => setName(e.target.value)} placeholder="例如：法務部" /></label>
        <label>樓層（填新數字＝開新樓層）<input type="number" min={1} value={floor} onChange={(e) => setFloor(Number(e.target.value))} /></label>
      </div>
      <button className="primary" disabled={!name.trim()} onClick={() => void run(
        () => postJson('/api/departments', { name, floor }),
        `${name} 已建立（${floor}F）。`,
      ).then(() => setName(''))}>新增部門</button>
    </article>
  );
}

function EmployeeEditor({ state, employee, run }: { state: OfficeState; employee: Employee; run: RunFn }) {
  const [name, setName] = useState(employee.name);
  const [title, setTitle] = useState(employee.title);
  const [departmentId, setDepartmentId] = useState(employee.departmentId);
  const [managerId, setManagerId] = useState(employee.managerId ?? '');
  const [defaultModelId, setDefaultModelId] = useState(employee.defaultModelId);
  const [workspace, setWorkspace] = useState(employee.workspace);
  const [allowed, setAllowed] = useState<string[]>(employee.allowedModelIds);
  const [fallback, setFallback] = useState<string[]>(employee.fallbackModelIds);
  useEffect(() => {
    setName(employee.name); setTitle(employee.title); setDepartmentId(employee.departmentId);
    setManagerId(employee.managerId ?? ''); setDefaultModelId(employee.defaultModelId);
    setWorkspace(employee.workspace); setAllowed(employee.allowedModelIds); setFallback(employee.fallbackModelIds);
  }, [employee]);

  const toggle = (list: string[], setList: (v: string[]) => void, id: string) =>
    setList(list.includes(id) ? list.filter((x) => x !== id) : [...list, id]);

  return (
    <article className="card">
      <div className="grid3">
        <label>姓名<input value={name} onChange={(e) => setName(e.target.value)} /></label>
        <label>職稱<input value={title} onChange={(e) => setTitle(e.target.value)} /></label>
        <label>部門
          <select value={departmentId} onChange={(e) => setDepartmentId(e.target.value)}>
            {state.departments.map((d) => <option key={d.id} value={d.id}>{d.name}（{d.floor}F）</option>)}
          </select>
        </label>
        <label>主管（匯報線）
          <select value={managerId} onChange={(e) => setManagerId(e.target.value)}>
            <option value="">Santino（老闆）</option>
            {state.employees.filter((e) => e.id !== employee.id).map((e) => (
              <option key={e.id} value={e.id}>{e.name} · {e.title}</option>
            ))}
          </select>
        </label>
        <label>預設 model
          <select value={defaultModelId} onChange={(e) => setDefaultModelId(e.target.value)}>
            {state.models.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}
          </select>
        </label>
        <label>工作目錄（留空用預設）
          <input value={workspace} onChange={(e) => setWorkspace(e.target.value)} placeholder="需在 config.local.json workspaces 允許清單內" />
        </label>
      </div>
      <div className="grid2">
        <fieldset>
          <legend>允許使用的 model</legend>
          {state.models.map((m) => (
            <label key={m.id} className="check">
              <input type="checkbox" checked={allowed.includes(m.id)} onChange={() => toggle(allowed, setAllowed, m.id)} /> {m.name}
            </label>
          ))}
        </fieldset>
        <fieldset>
          <legend>備援 model（主力失敗時依序切換）</legend>
          {state.models.map((m) => (
            <label key={m.id} className="check">
              <input type="checkbox" checked={fallback.includes(m.id)} onChange={() => toggle(fallback, setFallback, m.id)} /> {m.name}
            </label>
          ))}
        </fieldset>
      </div>
      <div className="actions">
        <button className="primary" onClick={() => void run(
          () => patchJson(`/api/employees/${employee.id}`, {
            name, title, departmentId, managerId: managerId || null,
            defaultModelId, workspace, allowedModelIds: allowed, fallbackModelIds: fallback,
          }),
          `${name} 已更新。`,
        )}>儲存</button>
        <button onClick={() => void run(
          () => fetch(`/api/employees/${employee.id}`, { method: 'DELETE' }).then(async (r) => {
            if (!r.ok) throw new Error(((await r.json()) as { error: string }).error);
          }),
          `${employee.name} 已刪除，下屬已改向其主管匯報。`,
        )}>刪除員工</button>
      </div>
    </article>
  );
}

function NewEmployee({ state, run }: { state: OfficeState; run: RunFn }) {
  const [name, setName] = useState('');
  const [title, setTitle] = useState('');
  const [departmentId, setDepartmentId] = useState(state.departments[0]?.id ?? '');
  const [managerId, setManagerId] = useState('');
  const [defaultModelId, setDefaultModelId] = useState('mock');
  return (
    <article className="card dashed">
      <h4>新增員工</h4>
      <div className="grid3">
        <label>姓名<input value={name} onChange={(e) => setName(e.target.value)} placeholder="例如：小法" /></label>
        <label>職稱<input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="法務專員" /></label>
        <label>部門
          <select value={departmentId} onChange={(e) => setDepartmentId(e.target.value)}>
            {state.departments.map((d) => <option key={d.id} value={d.id}>{d.name}（{d.floor}F）</option>)}
          </select>
        </label>
        <label>主管
          <select value={managerId} onChange={(e) => setManagerId(e.target.value)}>
            <option value="">Santino（老闆）</option>
            {state.employees.map((e) => <option key={e.id} value={e.id}>{e.name} · {e.title}</option>)}
          </select>
        </label>
        <label>預設 model
          <select value={defaultModelId} onChange={(e) => setDefaultModelId(e.target.value)}>
            {state.models.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}
          </select>
        </label>
      </div>
      <button className="primary" disabled={!name.trim() || !departmentId} onClick={() => void run(
        () => postJson('/api/employees', {
          name, title: title || '專員', departmentId,
          managerId: managerId || null, defaultModelId,
        }),
        `${name} 已加入。`,
      ).then(() => { setName(''); setTitle(''); })}>新增員工</button>
    </article>
  );
}
