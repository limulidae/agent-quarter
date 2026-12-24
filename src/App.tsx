import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import type { Department, Employee, OfficeState, Task } from '../shared/types';
import { deleteJson, fetchExport, fetchState, patchJson, postJson, subscribeState } from './api';
import { initialLocale, MESSAGES, type Locale, type Messages } from './i18n';
import Office3D from './Office3D';

type Tab = 'office' | 'org' | 'tasks' | 'routines' | 'approvals' | 'models' | 'settings';

const LocaleContext = createContext<Messages>(MESSAGES.en);
const useT = () => useContext(LocaleContext);

function statusLabel(t: Messages, status: Employee['status']): string {
  return {
    idle: t.statusIdle,
    working: t.statusWorking,
    waiting: t.statusWaiting,
    error: t.statusError,
  }[status];
}

function taskLabel(t: Messages, status: Task['status']): string {
  return {
    queued: t.taskQueued,
    awaiting_approval: t.taskAwaiting,
    running: t.taskRunning,
    done: t.taskDone,
    failed: t.taskFailed,
    rejected: t.taskRejected,
    interrupted: t.taskInterrupted,
    needs_verification: t.taskNeedsVerification,
  }[status];
}

export default function App() {
  const [locale, setLocale] = useState<Locale>(initialLocale);
  const t = MESSAGES[locale];
  const [state, setState] = useState<OfficeState | null>(null);
  const [error, setError] = useState('');
  const [live, setLive] = useState(false);
  const [tab, setTab] = useState<Tab>('office');
  const [floor, setFloor] = useState<number | 'all'>('all');
  const [selectedId, setSelectedId] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      setState(await fetchState());
      setError('');
    } catch (err) {
      setError(`${t.connectError}：${String(err)}`);
    }
  }, [t]);

  // Live updates over WebSocket; slow polling only while disconnected.
  // Applying pushed state never resets the 3D camera (Office3D keeps its
  // scene) or form drafts (editors hold local state, see below).
  useEffect(() => {
    // Initial state arrives as the first WebSocket frame; refresh() is the
    // fallback if the socket cannot connect (see polling effect below).
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void refresh();
    return subscribeState((next) => {
      setState(next);
      setError('');
    }, setLive);
  }, [refresh]);

  useEffect(() => {
    if (live) return;
    const timer = setInterval(() => void refresh(), 15_000);
    return () => clearInterval(timer);
  }, [live, refresh]);

  const floors = useMemo(
    () => (state ? [...new Set(state.departments.map((d) => d.floor))].sort((a, b) => a - b) : []),
    [state],
  );
  const pendingApprovals = state?.approvals.filter((a) => a.status === 'pending').length ?? 0;
  const selected = state?.employees.find((e) => e.id === selectedId) ?? null;

  const switchLocale = (next: Locale) => {
    setLocale(next);
    localStorage.setItem('aq-locale', next);
  };

  if (!state) {
    return (
      <div className="loading">
        {t.loading}
        {error && <p className="error">{error}</p>}
      </div>
    );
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
    <LocaleContext.Provider value={t}>
      <div className="app">
        <header>
          <div>
            <h1>Agent Quarter</h1>
            <p>{t.subtitle(state.departments.length, floors.length, state.employees.length)}</p>
          </div>
          <nav>
            {(
              [
                ['office', t.tabOffice],
                ['org', t.tabOrg],
                ['tasks', t.tabTasks],
                ['routines', t.tabRoutines],
                ['approvals', `${t.tabApprovals}${pendingApprovals ? ` (${pendingApprovals})` : ''}`],
                ['models', t.tabModels],
                ['settings', t.tabSettings],
              ] as [Tab, string][]
            ).map(([key, label]) => (
              <button key={key} className={tab === key ? 'active' : ''} onClick={() => setTab(key)}>
                {label}
              </button>
            ))}
            <span className={`pill ${live ? 'done' : 'failed'}`} title="WebSocket">
              {live ? t.liveConnected : t.liveDisconnected}
            </span>
            <select
              aria-label="Language"
              value={locale}
              onChange={(e) => switchLocale(e.target.value as Locale)}
            >
              <option value="en">English</option>
              <option value="zh-TW">繁體中文</option>
            </select>
          </nav>
        </header>
        {error && <p className="error banner">{error}</p>}

        {tab === 'office' && (
          <main className="office-layout">
            <section className="office-main">
              <div className="floor-switcher">
                <button className={floor === 'all' ? 'active' : ''} onClick={() => setFloor('all')}>
                  {t.allFloors}
                </button>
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
                <span className="hint">{t.officeHint}</span>
              </div>
              <Office3D state={state} floor={floor} selectedId={selectedId} onSelect={setSelectedId} />
              <div className="dept-cards">
                {state.departments
                  .filter((d) => floor === 'all' || d.floor === floor)
                  .map((d) => (
                    <article key={d.id} className="card" style={{ borderTopColor: d.color }}>
                      <h3>
                        {d.name} <small>{d.floor}F</small>
                      </h3>
                      <p>{d.description}</p>
                      <ul>
                        {state.employees
                          .filter((e) => e.departmentId === d.id)
                          .map((e) => (
                            <li key={e.id}>
                              <button className="link" onClick={() => setSelectedId(e.id)}>
                                <span className={`dot ${e.status}`} />
                                {e.name} · {e.title}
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
                  state={state}
                  employee={selected}
                  deptOf={deptOf}
                  modelName={modelName}
                  onChanged={refresh}
                  onClose={() => setSelectedId(null)}
                />
              ) : (
                <div className="card">
                  <h3>{t.boss}</h3>
                  <p>{t.bossHint}</p>
                  <p>
                    {t.pendingCount(pendingApprovals)} ·{' '}
                    {t.runningCount(state.tasks.filter((x) => x.status === 'running').length)}
                  </p>
                </div>
              )}
              <TaskForm state={state} onChanged={refresh} />
            </aside>
          </main>
        )}

        {tab === 'org' && (
          <main className="panel">
            <h2>{t.orgChart}</h2>
            <OrgTree state={state} managerId={null} depth={0} onPick={jumpToEmployee} modelName={modelName} />
          </main>
        )}

        {tab === 'tasks' && (
          <main className="panel">
            <h2>{t.taskBoard}</h2>
            <TaskForm state={state} onChanged={refresh} />
            <TaskList state={state} modelName={modelName} />
          </main>
        )}

        {tab === 'routines' && (
          <main className="panel">
            <h2>{t.routines}</h2>
            <p className="hint">{t.routinesHint}</p>
            {state.routines.map((r) => {
              const employee = state.employees.find((e) => e.id === r.employeeId);
              return (
                <article key={r.id} className="card row">
                  <div>
                    <h3>{r.name}</h3>
                    <p>
                      {employee?.name} · cron <code>{r.cron}</code>
                      {r.outward ? ` · ${t.outwardApproval}` : ''}
                    </p>
                    <p>{r.prompt}</p>
                    {r.lastRunAt && (
                      <small>
                        {t.lastRun}：{new Date(r.lastRunAt).toLocaleString()}
                      </small>
                    )}
                  </div>
                  <div className="actions">
                    <button onClick={() => void postJson(`/api/routines/${r.id}/toggle`, {}).then(refresh)}>
                      {r.enabled ? t.disable : t.enable}
                    </button>
                    <button onClick={() => void postJson(`/api/routines/${r.id}/run`, {}).then(refresh)}>
                      {t.runNow}
                    </button>
                  </div>
                </article>
              );
            })}
          </main>
        )}

        {tab === 'approvals' && (
          <main className="panel">
            <h2>{t.approvalQueue}</h2>
            <p className="hint">{t.approvalHint}</p>
            {state.approvals.filter((a) => a.status === 'pending').length === 0 && <p>{t.noApprovals}</p>}
            {state.approvals
              .filter((a) => a.status === 'pending')
              .map((a) => {
                const task = state.tasks.find((x) => x.id === a.taskId);
                if (!task) return null;
                const employee = state.employees.find((e) => e.id === task.employeeId);
                return (
                  <article key={a.id} className="card">
                    <div className="row">
                      <h3>{task.title}</h3>
                      {task.draftIsMock && <span className="pill failed">{t.mockTag}</span>}
                    </div>
                    <p>
                      {t.draftBy}：{employee?.name} · {modelName(task.draftModelUsedId)}
                    </p>
                    <p className="hint">{task.prompt}</p>
                    <h4>{t.draft}</h4>
                    {task.draft ? <pre>{task.draft}</pre> : <p className="error">{t.taskRunning}…</p>}
                    <div className="actions">
                      <button
                        className="primary"
                        disabled={!task.draft}
                        onClick={() => void postJson(`/api/tasks/${task.id}/approve`, {}).then(refresh)}
                      >
                        {t.approveDraft}
                      </button>
                      <button onClick={() => void postJson(`/api/tasks/${task.id}/reject`, {}).then(refresh)}>
                        {t.reject}
                      </button>
                    </div>
                  </article>
                );
              })}
            <h3>{t.recentLog}</h3>
            <ul className="audit">
              {state.audit.slice(0, 30).map((entry) => (
                <li key={entry.id}>
                  <small>{new Date(entry.at).toLocaleString()}</small> {entry.detail}
                </li>
              ))}
            </ul>
          </main>
        )}

        {tab === 'models' && <ModelsPanel state={state} onChanged={refresh} />}
        {tab === 'settings' && <SettingsPanel state={state} onChanged={refresh} />}
      </div>
    </LocaleContext.Provider>
  );
}

function EmployeeCard({
  state,
  employee,
  deptOf,
  modelName,
  onChanged,
  onClose,
}: {
  state: OfficeState;
  employee: Employee;
  deptOf: (e: Employee) => Department | undefined;
  modelName: (id: string | null) => string;
  onChanged: () => Promise<void>;
  onClose: () => void;
}) {
  const t = useT();
  const dept = deptOf(employee);
  const manager = state.employees.find((e) => e.id === employee.managerId);
  const currentTask = state.tasks.find((x) => x.id === employee.currentTaskId);
  return (
    <div className="card">
      <div className="row">
        <h3>
          {employee.name} · {employee.title}
        </h3>
        <button className="link" onClick={onClose}>
          {t.close}
        </button>
      </div>
      <p>
        {dept?.name}（{dept?.floor}F）· {t.manager}：{manager?.name ?? t.boss} · {t.status}：
        {statusLabel(t, employee.status)}
      </p>
      <p>
        {t.currentTask}：{currentTask?.title ?? t.none}
      </p>
      <label>
        {t.defaultModel}
        <select
          value={employee.defaultModelId}
          onChange={(e) =>
            void patchJson(`/api/employees/${employee.id}`, { defaultModelId: e.target.value }).then(
              onChanged,
            )
          }
        >
          {state.models.map((m) => (
            <option key={m.id} value={m.id}>
              {m.name}
              {m.internal ? ` (${t.internal})` : ''}
            </option>
          ))}
        </select>
      </label>
      <p>
        <small>
          {t.fallback}：{employee.fallbackModelIds.map(modelName).join(', ') || t.none}。{t.fullSettings}
        </small>
      </p>
    </div>
  );
}

function TaskForm({ state, onChanged }: { state: OfficeState; onChanged: () => Promise<void> }) {
  const t = useT();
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
        title,
        prompt: title,
        employeeId,
        outward,
        confidential,
        modelOverrideId: modelOverrideId || null,
      });
      setTitle('');
      setMessage(outward ? t.dispatchedApproval : t.dispatched);
      await onChanged();
    } catch (err) {
      setMessage(String(err instanceof Error ? err.message : err));
    }
  };
  return (
    <div className="card">
      <h3>{t.dispatch}</h3>
      <input value={title} onChange={(e) => setTitle(e.target.value)} placeholder={t.taskPlaceholder} />
      <label>
        {t.employee}
        <select value={employeeId} onChange={(e) => setEmployeeId(e.target.value)}>
          {state.employees.map((e) => (
            <option key={e.id} value={e.id}>
              {e.name} · {e.title}
            </option>
          ))}
        </select>
      </label>
      <label>
        {t.modelOverride}
        <select value={modelOverrideId} onChange={(e) => setModelOverrideId(e.target.value)}>
          <option value="">{t.defaultModel}</option>
          {state.models.map((m) => (
            <option key={m.id} value={m.id}>
              {m.name}
              {m.internal ? ` (${t.internal})` : ''}
            </option>
          ))}
        </select>
      </label>
      <label className="check">
        <input type="checkbox" checked={outward} onChange={(e) => setOutward(e.target.checked)} /> {t.outward}
      </label>
      <label className="check">
        <input type="checkbox" checked={confidential} onChange={(e) => setConfidential(e.target.checked)} />{' '}
        {t.confidential}
      </label>
      <button className="primary" onClick={() => void submit()}>
        {t.dispatch}
      </button>
      {message && <p className="hint">{message}</p>}
    </div>
  );
}

function TaskList({ state, modelName }: { state: OfficeState; modelName: (id: string | null) => string }) {
  const t = useT();
  if (state.tasks.length === 0) return <p>{t.noTasks}</p>;
  return (
    <div>
      {state.tasks.slice(0, 50).map((task) => {
        const employee = state.employees.find((e) => e.id === task.employeeId);
        return (
          <article key={task.id} className="card">
            <div className="row">
              <h3>{task.title}</h3>
              <span className={`pill ${task.status}`}>{taskLabel(t, task.status)}</span>
            </div>
            <p>
              {employee?.name} · {modelName(task.modelUsedId ?? task.modelOverrideId)}
              {task.outward ? ` · ${task.phase === 'draft' ? t.phaseDraft : t.phaseExecute}` : ''}
              {task.source === 'routine' ? ` · ${t.routineDispatch}` : ''}
              {task.confidential ? ` · ${t.confidentialTag}` : ''}
              {task.resultIsMock || task.draftIsMock ? ` · ${t.mockTag}` : ''}
            </p>
            {task.draft && (
              <>
                <h4>{t.draft}</h4>
                <pre>{task.draft}</pre>
              </>
            )}
            {task.result && (
              <>
                <h4>{t.result}</h4>
                <pre>{task.result}</pre>
              </>
            )}
            {task.error && <p className="error">{task.error}</p>}
          </article>
        );
      })}
    </div>
  );
}

function OrgTree({
  state,
  managerId,
  depth,
  onPick,
  modelName,
}: {
  state: OfficeState;
  managerId: string | null;
  depth: number;
  onPick: (e: Employee) => void;
  modelName: (id: string | null) => string;
}) {
  const t = useT();
  const reports = state.employees.filter((e) => e.managerId === managerId);
  return (
    <ul className="org" style={{ marginLeft: depth * 28 }}>
      {depth === 0 && (
        <li>
          <div className="org-node boss">
            <strong>{t.boss}</strong>
            <span>{t.owner}</span>
          </div>
          <OrgTree state={state} managerId={null} depth={1} onPick={onPick} modelName={modelName} />
        </li>
      )}
      {depth > 0 &&
        reports.map((employee) => {
          const dept = state.departments.find((d) => d.id === employee.departmentId);
          return (
            <li key={employee.id}>
              <button className="org-node" onClick={() => onPick(employee)}>
                <span className={`dot ${employee.status}`} />
                <strong>{employee.name}</strong>
                <span>
                  {employee.title} · {dept?.name} {dept?.floor}F · {modelName(employee.defaultModelId)}
                </span>
              </button>
              <OrgTree
                state={state}
                managerId={employee.id}
                depth={depth + 1}
                onPick={onPick}
                modelName={modelName}
              />
            </li>
          );
        })}
    </ul>
  );
}

/**
 * Text field with a local draft: live state pushes never overwrite what the
 * user is typing. Saves on blur when changed.
 */
function DraftInput({
  initial,
  placeholder,
  onSave,
}: {
  initial: string;
  placeholder?: string;
  onSave: (value: string) => void;
}) {
  const [value, setValue] = useState(initial);
  return (
    <input
      value={value}
      placeholder={placeholder}
      onChange={(e) => setValue(e.target.value)}
      onBlur={() => {
        if (value !== initial) onSave(value);
      }}
    />
  );
}

function ModelsPanel({ state, onChanged }: { state: OfficeState; onChanged: () => Promise<void> }) {
  const t = useT();
  const [message, setMessage] = useState('');
  const save = async (fn: () => Promise<unknown>) => {
    try {
      await fn();
      setMessage('');
      await onChanged();
    } catch (err) {
      setMessage(String(err instanceof Error ? err.message : err));
    }
  };
  return (
    <main className="panel">
      <h2>{t.modelCatalog}</h2>
      <p className="hint">{t.modelHint}</p>
      {message && <p className="error banner">{message}</p>}
      {state.models.map((model) => (
        <article key={model.id} className="card">
          <div className="row">
            <h3>{model.name}</h3>
            <span className="pill">
              {model.adapter}
              {model.internal ? ` · ${t.internal}` : ''}
            </span>
          </div>
          {model.internal && model.adapter !== 'mock' && !model.model.trim() && (
            <p className="error">{t.internalUnconfigured}</p>
          )}
          <div className="grid2">
            <label>
              {t.modelName}
              <DraftInput
                initial={model.model}
                placeholder={t.modelNamePlaceholder}
                onSave={(v) => void save(() => patchJson(`/api/models/${model.id}`, { model: v }))}
              />
            </label>
            {model.adapter === 'openai-compatible' && (
              <>
                <label>
                  {t.endpoint}
                  <DraftInput
                    initial={model.endpoint ?? ''}
                    placeholder="http://localhost:11434/v1"
                    onSave={(v) => void save(() => patchJson(`/api/models/${model.id}`, { endpoint: v }))}
                  />
                </label>
                <label>
                  {t.keyEnv}
                  <DraftInput
                    initial={model.apiKeyEnv ?? ''}
                    placeholder="INTERNAL_MODEL_API_KEY"
                    onSave={(v) => void save(() => patchJson(`/api/models/${model.id}`, { apiKeyEnv: v }))}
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
  const t = useT();
  const [message, setMessage] = useState('');
  // Bumped after config import so every editor remounts with imported data;
  // otherwise local drafts keep pre-import values and Save would overwrite
  // the imported configuration with stale data.
  const [configVersion, setConfigVersion] = useState(0);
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
    let data: unknown;
    try {
      data = await fetchExport();
    } catch (err) {
      setMessage(String(err instanceof Error ? err.message : err));
      return;
    }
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
    await run(async () => {
      await postJson('/api/config/import', JSON.parse(text));
      setConfigVersion((v) => v + 1);
    }, t.imported);
  };

  return (
    <main className="panel">
      <h2>{t.orgSettings}</h2>
      <p className="hint">{t.orgHint}</p>
      {message && <p className="banner">{message}</p>}
      <div className="actions">
        <button onClick={() => void exportConfig()}>{t.exportConfig}</button>
        <label className="button-like">
          {t.importConfig}
          <input
            type="file"
            accept="application/json"
            hidden
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) void importConfig(f);
            }}
          />
        </label>
      </div>

      <h3>{t.departments(state.departments.length, floors.length)}</h3>
      {state.departments.map((dept) => (
        <DepartmentEditor key={`${configVersion}:${dept.id}`} state={state} dept={dept} run={run} />
      ))}
      <NewDepartment key={`new-dept-${configVersion}`} nextFloor={nextFloor} run={run} />

      <h3>{t.employees(state.employees.length)}</h3>
      {state.employees.map((employee) => (
        <EmployeeEditor key={`${configVersion}:${employee.id}`} state={state} employee={employee} run={run} />
      ))}
      <NewEmployee key={`new-emp-${configVersion}`} state={state} run={run} />
    </main>
  );
}

type RunFn = (fn: () => Promise<unknown>, ok: string) => Promise<void>;

/**
 * Editors hold local draft state initialized from props and deliberately do
 * NOT re-sync from props on live pushes — unsaved typing survives refreshes.
 * After Save, local state already matches the server.
 */
function DepartmentEditor({ state, dept, run }: { state: OfficeState; dept: Department; run: RunFn }) {
  const t = useT();
  const members = state.employees.filter((e) => e.departmentId === dept.id);
  const [name, setName] = useState(dept.name);
  const [floor, setFloor] = useState(dept.floor);
  const [description, setDescription] = useState(dept.description);
  const [confidential, setConfidential] = useState(dept.confidentialOnlyInternal);
  return (
    <article className="card">
      <div className="grid3">
        <label>
          {t.deptName}
          <input value={name} onChange={(e) => setName(e.target.value)} />
        </label>
        <label>
          {t.floor}
          <input type="number" min={1} value={floor} onChange={(e) => setFloor(Number(e.target.value))} />
        </label>
        <label>
          {t.description}
          <input value={description} onChange={(e) => setDescription(e.target.value)} />
        </label>
      </div>
      <p className="hint">
        {t.members}：{members.map((m) => m.name).join(', ') || t.none}
      </p>
      <label className="check">
        <input type="checkbox" checked={confidential} onChange={(e) => setConfidential(e.target.checked)} />
        {t.confidentialDept}
      </label>
      <div className="actions">
        <button
          className="primary"
          onClick={() =>
            void run(
              () =>
                patchJson(`/api/departments/${dept.id}`, {
                  name,
                  floor,
                  description,
                  confidentialOnlyInternal: confidential,
                }),
              t.deptUpdated(name, floor),
            )
          }
        >
          {t.save}
        </button>
        <button
          onClick={() => void run(() => deleteJson(`/api/departments/${dept.id}`), t.deptDeleted(dept.name))}
        >
          {t.deleteDept}
        </button>
      </div>
    </article>
  );
}

function NewDepartment({ nextFloor, run }: { nextFloor: number; run: RunFn }) {
  const t = useT();
  const [name, setName] = useState('');
  const [floor, setFloor] = useState(nextFloor);
  return (
    <article className="card dashed">
      <h4>{t.newDept}</h4>
      <div className="grid3">
        <label>
          {t.deptName}
          <input value={name} onChange={(e) => setName(e.target.value)} placeholder={t.newDeptPlaceholder} />
        </label>
        <label>
          {t.floorNewHint}
          <input type="number" min={1} value={floor} onChange={(e) => setFloor(Number(e.target.value))} />
        </label>
      </div>
      <button
        className="primary"
        disabled={!name.trim()}
        onClick={() =>
          void run(() => postJson('/api/departments', { name, floor }), t.deptCreated(name, floor)).then(() =>
            setName(''),
          )
        }
      >
        {t.addDept}
      </button>
    </article>
  );
}

function EmployeeEditor({ state, employee, run }: { state: OfficeState; employee: Employee; run: RunFn }) {
  const t = useT();
  const [name, setName] = useState(employee.name);
  const [title, setTitle] = useState(employee.title);
  const [departmentId, setDepartmentId] = useState(employee.departmentId);
  const [managerId, setManagerId] = useState(employee.managerId ?? '');
  const [defaultModelId, setDefaultModelId] = useState(employee.defaultModelId);
  const [workspace, setWorkspace] = useState(employee.workspace);
  const [allowed, setAllowed] = useState<string[]>(employee.allowedModelIds);
  const [fallback, setFallback] = useState<string[]>(employee.fallbackModelIds);

  const toggle = (list: string[], setList: (v: string[]) => void, id: string) =>
    setList(list.includes(id) ? list.filter((x) => x !== id) : [...list, id]);

  return (
    <article className="card">
      <div className="grid3">
        <label>
          {t.name}
          <input value={name} onChange={(e) => setName(e.target.value)} />
        </label>
        <label>
          {t.title}
          <input value={title} onChange={(e) => setTitle(e.target.value)} />
        </label>
        <label>
          {t.department}
          <select value={departmentId} onChange={(e) => setDepartmentId(e.target.value)}>
            {state.departments.map((d) => (
              <option key={d.id} value={d.id}>
                {d.name}（{d.floor}F）
              </option>
            ))}
          </select>
        </label>
        <label>
          {t.managerLine}
          <select value={managerId} onChange={(e) => setManagerId(e.target.value)}>
            <option value="">{t.boss}</option>
            {state.employees
              .filter((e) => e.id !== employee.id)
              .map((e) => (
                <option key={e.id} value={e.id}>
                  {e.name} · {e.title}
                </option>
              ))}
          </select>
        </label>
        <label>
          {t.defaultModel}
          <select value={defaultModelId} onChange={(e) => setDefaultModelId(e.target.value)}>
            {state.models.map((m) => (
              <option key={m.id} value={m.id}>
                {m.name}
              </option>
            ))}
          </select>
        </label>
        <label>
          {t.workspace}
          <input
            value={workspace}
            onChange={(e) => setWorkspace(e.target.value)}
            placeholder={t.workspacePlaceholder}
          />
        </label>
      </div>
      <div className="grid2">
        <fieldset>
          <legend>{t.allowedModels}</legend>
          {state.models.map((m) => (
            <label key={m.id} className="check">
              <input
                type="checkbox"
                checked={allowed.includes(m.id)}
                onChange={() => toggle(allowed, setAllowed, m.id)}
              />{' '}
              {m.name}
            </label>
          ))}
        </fieldset>
        <fieldset>
          <legend>{t.fallbackModels}</legend>
          {state.models.map((m) => (
            <label key={m.id} className="check">
              <input
                type="checkbox"
                checked={fallback.includes(m.id)}
                onChange={() => toggle(fallback, setFallback, m.id)}
              />{' '}
              {m.name}
            </label>
          ))}
        </fieldset>
      </div>
      <div className="actions">
        <button
          className="primary"
          onClick={() =>
            void run(
              () =>
                patchJson(`/api/employees/${employee.id}`, {
                  name,
                  title,
                  departmentId,
                  managerId: managerId || null,
                  defaultModelId,
                  workspace,
                  allowedModelIds: allowed,
                  fallbackModelIds: fallback,
                }),
              t.employeeUpdated(name),
            )
          }
        >
          {t.save}
        </button>
        <button
          onClick={() =>
            void run(() => deleteJson(`/api/employees/${employee.id}`), t.employeeDeleted(employee.name))
          }
        >
          {t.deleteEmployee}
        </button>
      </div>
    </article>
  );
}

function NewEmployee({ state, run }: { state: OfficeState; run: RunFn }) {
  const t = useT();
  const [name, setName] = useState('');
  const [title, setTitle] = useState('');
  const [departmentId, setDepartmentId] = useState(state.departments[0]?.id ?? '');
  const [managerId, setManagerId] = useState('');
  const [defaultModelId, setDefaultModelId] = useState('mock');
  return (
    <article className="card dashed">
      <h4>{t.newEmployee}</h4>
      <div className="grid3">
        <label>
          {t.name}
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={t.newEmployeeNamePlaceholder}
          />
        </label>
        <label>
          {t.title}
          <input
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder={t.newEmployeeTitlePlaceholder}
          />
        </label>
        <label>
          {t.department}
          <select value={departmentId} onChange={(e) => setDepartmentId(e.target.value)}>
            {state.departments.map((d) => (
              <option key={d.id} value={d.id}>
                {d.name}（{d.floor}F）
              </option>
            ))}
          </select>
        </label>
        <label>
          {t.manager}
          <select value={managerId} onChange={(e) => setManagerId(e.target.value)}>
            <option value="">{t.boss}</option>
            {state.employees.map((e) => (
              <option key={e.id} value={e.id}>
                {e.name} · {e.title}
              </option>
            ))}
          </select>
        </label>
        <label>
          {t.defaultModel}
          <select value={defaultModelId} onChange={(e) => setDefaultModelId(e.target.value)}>
            {state.models.map((m) => (
              <option key={m.id} value={m.id}>
                {m.name}
              </option>
            ))}
          </select>
        </label>
      </div>
      <button
        className="primary"
        disabled={!name.trim() || !departmentId}
        onClick={() =>
          void run(
            () =>
              postJson('/api/employees', {
                name,
                title: title || t.specialist,
                departmentId,
                managerId: managerId || null,
                defaultModelId,
              }),
            t.employeeCreated(name),
          ).then(() => {
            setName('');
            setTitle('');
          })
        }
      >
        {t.addEmployee}
      </button>
    </article>
  );
}
