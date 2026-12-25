import {
  cloneElement,
  createContext,
  Fragment,
  isValidElement,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
} from 'react';
import type { Department, Employee, OfficeState, Task } from '../shared/types';
import {
  deleteJson,
  fetchExport,
  fetchSetupStatus,
  fetchState,
  patchJson,
  postJson,
  subscribeState,
  type SetupStatus,
} from './api';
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
  const [setup, setSetup] = useState<SetupStatus | null>(null);
  const [wizardOpen, setWizardOpen] = useState(false);
  const refreshSetup = useCallback(async () => {
    try {
      const status = await fetchSetupStatus();
      setSetup(status);
      if (!status.configured && !localStorage.getItem('aq-setup-skipped')) setWizardOpen(true);
    } catch {
      /* older server without setup API: stay in the office */
    }
  }, []);
  useEffect(() => {
    // First-run check: show the setup wizard when no AI service is set up.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void refreshSetup();
  }, [refreshSetup]);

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
          <div className="brand">
            <h1>Agent Quarter</h1>
            <p>{t.subtitle(state.departments.length, floors.length, state.employees.length)}</p>
            <div className="stat-pills">
              <span className="stat-pill">🏢 {t.statFloors(floors.length)}</span>
              <span className="stat-pill">🧩 {t.statDepartments(state.departments.length)}</span>
              <span className="stat-pill">👥 {t.statEmployees(state.employees.length)}</span>
              <span className="stat-pill working">
                <span className="dot working" />
                {t.statWorking(state.employees.filter((e) => e.status === 'working').length)}
              </span>
              <button
                className={`stat-pill pending${pendingApprovals > 0 ? ' alert' : ''}`}
                onClick={() => setTab('approvals')}
              >
                ⏳ {t.statPending(pendingApprovals)}
              </button>
            </div>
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
        {setup?.demo && (
          <div className="demo-banner">
            <span>🎭 {t.demoBanner}</span>
            <button className="primary small" onClick={() => setWizardOpen(true)}>
              {t.demoBannerAction}
            </button>
          </div>
        )}
        {wizardOpen && (
          <SetupWizard
            setup={setup}
            hasCompany={Boolean(setup?.companyCreated && state.employees.length > 0)}
            existingInstall={Boolean(setup?.existingInstall)}
            onClose={() => setWizardOpen(false)}
            onDone={async () => {
              localStorage.removeItem('aq-setup-skipped');
              await refreshSetup();
              await refresh();
            }}
          />
        )}

        {tab === 'office' && (
          <main className="office-layout">
            <section className="office-main">
              <div className="floor-cards">
                <button
                  className={`floor-card whole${floor === 'all' ? ' active' : ''}`}
                  onClick={() => setFloor('all')}
                >
                  <span className="floor-card-title">🏢 {t.allFloors}</span>
                  <span className="floor-card-meta">
                    {t.statFloors(floors.length)} · {t.statDepartments(state.departments.length)} ·{' '}
                    {t.floorWorking(state.employees.filter((e) => e.status === 'working').length)}
                  </span>
                  <span className="floor-card-dots">
                    {state.departments.map((d) => (
                      <span key={d.id} className="dept-dot" style={{ background: d.color }} title={d.name} />
                    ))}
                  </span>
                </button>
                {floors.map((f) => {
                  const floorDepts = state.departments.filter((d) => d.floor === f);
                  const floorEmployees = state.employees.filter((e) => deptOf(e)?.floor === f);
                  const working = floorEmployees.filter((e) => e.status === 'working').length;
                  const waiting = floorEmployees.filter((e) => e.status === 'waiting').length;
                  return (
                    <button
                      key={f}
                      className={`floor-card${floor === f ? ' active' : ''}`}
                      onClick={() => setFloor(f)}
                    >
                      <span className="floor-card-title">
                        {f}F{waiting > 0 && <span className="badge">{waiting}</span>}
                      </span>
                      <span className="floor-card-meta">{floorDepts.map((d) => d.name).join(' · ')}</span>
                      <span className="floor-card-meta">
                        {t.floorWorking(working)}
                        {waiting > 0 ? ` · ${t.floorWaiting(waiting)}` : ''}
                      </span>
                      <span className="floor-card-dots">
                        {floorDepts.map((d) => (
                          <span
                            key={d.id}
                            className="dept-dot"
                            style={{ background: d.color }}
                            title={d.name}
                          />
                        ))}
                      </span>
                    </button>
                  );
                })}
              </div>
              <div className="office-tools">
                <EmployeeSearch state={state} onPick={jumpToEmployee} />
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
          <main className="panel org-panel">
            <h2>{t.orgChart}</h2>
            <OrgChart state={state} onPick={jumpToEmployee} modelName={modelName} />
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
                    {task.error && <p className="error">{task.error}</p>}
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
            {state.tasks.filter((x) => x.status === 'needs_verification' && x.outward && x.draft).length >
              0 && (
              <>
                <h3>{t.needsVerificationQueue}</h3>
                <p className="hint">{t.approveAgainHint}</p>
                {state.tasks
                  .filter((x) => x.status === 'needs_verification' && x.outward && x.draft)
                  .map((task) => (
                    <article key={task.id} className="card">
                      <div className="row">
                        <h3>{task.title}</h3>
                        <span className={`pill ${task.status}`}>{taskLabel(t, task.status)}</span>
                      </div>
                      {task.error && <p className="error">{task.error}</p>}
                      <h4>{t.draft}</h4>
                      <pre>{task.draft}</pre>
                      <div className="actions">
                        <button
                          className="primary"
                          onClick={() =>
                            void postJson(`/api/tasks/${task.id}/retry-approval`, {}).then(refresh)
                          }
                        >
                          {t.approveAgain}
                        </button>
                      </div>
                    </article>
                  ))}
              </>
            )}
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

        {tab === 'models' && (
          <AiServicePanel
            state={state}
            setup={setup}
            onChanged={refresh}
            onOpenWizard={() => setWizardOpen(true)}
            onSetupChanged={refreshSetup}
          />
        )}
        {tab === 'settings' && <SettingsPanel state={state} onChanged={refresh} />}
      </div>
    </LocaleContext.Provider>
  );
}

function EmployeeSearch({ state, onPick }: { state: OfficeState; onPick: (employee: Employee) => void }) {
  const t = useT();
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState(false);
  const q = query.trim().toLowerCase();
  const results = q
    ? state.employees
        .filter((e) => {
          const dept = state.departments.find((d) => d.id === e.departmentId);
          return `${e.name} ${e.title} ${dept?.name ?? ''}`.toLowerCase().includes(q);
        })
        .slice(0, 6)
    : [];
  const pick = (employee: Employee) => {
    onPick(employee);
    setQuery('');
    setOpen(false);
  };
  return (
    <div className="employee-search">
      <input
        type="search"
        value={query}
        onChange={(e) => {
          setQuery(e.target.value);
          setOpen(true);
        }}
        onFocus={() => setOpen(true)}
        onBlur={() => setTimeout(() => setOpen(false), 150)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && results[0]) pick(results[0]);
          if (e.key === 'Escape') setOpen(false);
        }}
        placeholder={t.searchSeat}
        aria-label={t.searchSeat}
      />
      {open && results.length > 0 && (
        <ul className="search-results">
          {results.map((employee) => {
            const dept = state.departments.find((d) => d.id === employee.departmentId);
            return (
              <li key={employee.id}>
                <button onMouseDown={(e) => e.preventDefault()} onClick={() => pick(employee)}>
                  <span className={`dot ${employee.status}`} />
                  <strong>{employee.name}</strong>
                  <span>
                    {employee.title} · {dept?.name} {dept ? `${dept.floor}F` : ''}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </div>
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
            {task.status === 'needs_verification' && task.outward && task.draft && (
              <div className="actions">
                <button
                  className="primary"
                  onClick={() => void postJson(`/api/tasks/${task.id}/retry-approval`, {})}
                >
                  {t.approveAgain}
                </button>
                <span className="hint">{t.approveAgainHint}</span>
              </div>
            )}
          </article>
        );
      })}
    </div>
  );
}

const ORG_NODE_W = 232;
const ORG_NODE_H = 100;
const ORG_H_GAP = 26;
const ORG_V_GAP = 56;
const BOSS_ID = '__boss__';

interface OrgNodeLayout {
  id: string;
  employee: Employee | null; // null = boss root
  x: number;
  y: number;
  childIds: string[];
  subtreeReports: number;
}

/**
 * Real tree org chart: boss root at top center, elbow connectors down to
 * chief of staff, department leads, and staff. Layout assigns each subtree
 * a horizontal slot proportional to its leaf count; the viewport supports
 * drag-to-pan, wheel/button zoom, fit-to-view, collapse/expand, and
 * search highlighting. Clicking a card jumps to the employee's 3D seat.
 */
function OrgChart({
  state,
  onPick,
  modelName,
}: {
  state: OfficeState;
  onPick: (e: Employee) => void;
  modelName: (id: string | null) => string;
}) {
  const t = useT();
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const [query, setQuery] = useState('');
  const [transform, setTransform] = useState({ x: 0, y: 0, scale: 1 });
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<{
    startX: number;
    startY: number;
    origX: number;
    origY: number;
    moved: boolean;
  } | null>(null);
  const fittedRef = useRef(false);

  const { nodes, edges, width, height } = useMemo(() => {
    const byId = new Map(state.employees.map((e) => [e.id, e]));
    const children = new Map<string, Employee[]>();
    for (const e of state.employees) {
      const parent = e.managerId && byId.has(e.managerId) && e.managerId !== e.id ? e.managerId : BOSS_ID;
      const list = children.get(parent) ?? [];
      list.push(e);
      children.set(parent, list);
    }
    for (const list of children.values()) {
      list.sort((a, b) => Number(b.isLead) - Number(a.isLead) || a.name.localeCompare(b.name));
    }
    // Anyone unreachable from the boss (reporting loop in old/imported
    // data) is re-attached under the boss so nobody disappears.
    const reachable = new Set<string>([BOSS_ID]);
    const walk = (id: string) => {
      for (const c of children.get(id) ?? []) {
        if (!reachable.has(c.id)) {
          reachable.add(c.id);
          walk(c.id);
        }
      }
    };
    walk(BOSS_ID);
    for (const e of state.employees) {
      if (!reachable.has(e.id)) {
        const old = children.get(e.managerId ?? '');
        if (old)
          children.set(
            e.managerId ?? '',
            old.filter((x) => x.id !== e.id),
          );
        const list = children.get(BOSS_ID) ?? [];
        list.push(e);
        children.set(BOSS_ID, list);
        reachable.add(e.id);
        walk(e.id);
      }
    }
    const reportCount = (id: string, seen = new Set<string>()): number =>
      (children.get(id) ?? []).reduce(
        (sum, c) => (seen.has(c.id) ? sum : (seen.add(c.id), sum + 1 + reportCount(c.id, seen))),
        0,
      );

    const layout = new Map<string, OrgNodeLayout>();
    const edgeList: { from: string; to: string }[] = [];
    const depthTracker = { max: 0 };

    // Returns subtree width in px; positions node centered over children.
    const place = (id: string, employee: Employee | null, left: number, depth: number): number => {
      depthTracker.max = Math.max(depthTracker.max, depth);
      const kids = collapsed.has(id) ? [] : (children.get(id) ?? []);
      let subtreeWidth = ORG_NODE_W;
      const childCenters: number[] = [];
      if (kids.length > 0) {
        let cursor = left;
        for (const kid of kids) {
          const w = place(kid.id, kid, cursor, depth + 1);
          const kidNode = layout.get(kid.id);
          if (kidNode) childCenters.push(kidNode.x + ORG_NODE_W / 2);
          edgeList.push({ from: id, to: kid.id });
          cursor += w + ORG_H_GAP;
        }
        subtreeWidth = Math.max(ORG_NODE_W, cursor - ORG_H_GAP - left);
      }
      const center =
        childCenters.length > 0
          ? (childCenters[0] + childCenters[childCenters.length - 1]) / 2
          : left + subtreeWidth / 2;
      layout.set(id, {
        id,
        employee,
        x: center - ORG_NODE_W / 2,
        y: depth * (ORG_NODE_H + ORG_V_GAP),
        childIds: (children.get(id) ?? []).map((c) => c.id),
        subtreeReports: reportCount(id),
      });
      return subtreeWidth;
    };

    const totalWidth = place(BOSS_ID, null, 0, 0);
    return {
      nodes: [...layout.values()],
      edges: edgeList,
      width: totalWidth,
      height: (depthTracker.max + 1) * ORG_NODE_H + depthTracker.max * ORG_V_GAP,
    };
  }, [state.employees, collapsed]);

  const nodeById = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes]);

  const fit = useCallback(() => {
    const vp = viewportRef.current;
    if (!vp) return;
    const scale = Math.min(
      1,
      (vp.clientWidth - 32) / Math.max(width, 1),
      (vp.clientHeight - 32) / Math.max(height, 1),
    );
    setTransform({
      scale: Math.max(scale, 0.15),
      x: (vp.clientWidth - width * scale) / 2,
      y: 16,
    });
  }, [width, height]);

  // Initial view: fit, but never below a readable scale — a wide org
  // starts centered on the boss at readable size and pans, instead of
  // shrinking every card to illegible. The Fit button still fits all.
  useEffect(() => {
    if (!fittedRef.current && width > 0) {
      fittedRef.current = true;
      const vp = viewportRef.current;
      if (!vp) return;
      const fitScale = Math.min(
        1,
        (vp.clientWidth - 32) / Math.max(width, 1),
        (vp.clientHeight - 32) / Math.max(height, 1),
      );
      const scale = Math.max(fitScale, 0.72);
      setTransform({
        scale,
        x: (vp.clientWidth - width * scale) / 2,
        y: 16,
      });
    }
  }, [width, height]);

  const zoomBy = (factor: number) => {
    const vp = viewportRef.current;
    if (!vp) return;
    setTransform((prev) => {
      const scale = Math.min(1.6, Math.max(0.15, prev.scale * factor));
      const cx = vp.clientWidth / 2;
      const cy = vp.clientHeight / 2;
      return {
        scale,
        x: cx - ((cx - prev.x) / prev.scale) * scale,
        y: cy - ((cy - prev.y) / prev.scale) * scale,
      };
    });
  };

  const centerOn = useCallback((node: OrgNodeLayout) => {
    const vp = viewportRef.current;
    if (!vp) return;
    setTransform((prev) => ({
      ...prev,
      x: vp.clientWidth / 2 - (node.x + ORG_NODE_W / 2) * prev.scale,
      y: vp.clientHeight / 2 - (node.y + ORG_NODE_H / 2) * prev.scale,
    }));
  }, []);

  const q = query.trim().toLowerCase();
  const matches = useMemo(() => {
    if (!q) return null;
    const set = new Set<string>();
    for (const e of state.employees) {
      const dept = state.departments.find((d) => d.id === e.departmentId);
      if (`${e.name} ${e.title} ${dept?.name ?? ''}`.toLowerCase().includes(q)) set.add(e.id);
    }
    return set;
  }, [q, state.employees, state.departments]);

  const onSearchEnter = () => {
    if (!matches || matches.size === 0) return;
    const first = nodes.find((n) => matches.has(n.id));
    if (first) centerOn(first);
  };

  const toggleCollapse = (id: string) =>
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  return (
    <div className="org-chart-wrap">
      <div className="org-toolbar">
        <input
          className="search-input"
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') onSearchEnter();
          }}
          placeholder={t.searchEmployee}
          aria-label={t.searchEmployee}
        />
        {matches && <span className="hint">{t.matchesCount(matches.size)}</span>}
        <span className="toolbar-spacer" />
        <span className="hint org-hint">{t.orgChartHint}</span>
        <div className="zoom-controls">
          <button onClick={() => zoomBy(1 / 1.2)} aria-label={t.zoomOut} title={t.zoomOut}>
            −
          </button>
          <span className="zoom-level">{Math.round(transform.scale * 100)}%</span>
          <button onClick={() => zoomBy(1.2)} aria-label={t.zoomIn} title={t.zoomIn}>
            +
          </button>
          <button onClick={fit}>{t.fitView}</button>
        </div>
      </div>
      <div
        ref={viewportRef}
        className="org-viewport"
        onPointerDown={(e) => {
          dragRef.current = {
            startX: e.clientX,
            startY: e.clientY,
            origX: transform.x,
            origY: transform.y,
            moved: false,
          };
          // Do NOT capture yet: capturing on pointerdown retargets the
          // subsequent click to the viewport and card clicks never fire.
        }}
        onPointerMove={(e) => {
          const drag = dragRef.current;
          if (!drag) return;
          const dx = e.clientX - drag.startX;
          const dy = e.clientY - drag.startY;
          if (Math.abs(dx) + Math.abs(dy) > 4 && !drag.moved) {
            drag.moved = true;
            (e.currentTarget as HTMLDivElement).setPointerCapture(e.pointerId);
          }
          if (drag.moved) setTransform((prev) => ({ ...prev, x: drag.origX + dx, y: drag.origY + dy }));
        }}
        onPointerUp={() => {
          // Keep `moved` readable by the click handler that fires next.
          setTimeout(() => {
            dragRef.current = null;
          }, 0);
        }}
        onWheel={(e) => {
          const vp = viewportRef.current;
          if (!vp) return;
          const rect = vp.getBoundingClientRect();
          const px = e.clientX - rect.left;
          const py = e.clientY - rect.top;
          setTransform((prev) => {
            const scale = Math.min(1.6, Math.max(0.15, prev.scale * (e.deltaY < 0 ? 1.1 : 1 / 1.1)));
            return {
              scale,
              x: px - ((px - prev.x) / prev.scale) * scale,
              y: py - ((py - prev.y) / prev.scale) * scale,
            };
          });
        }}
      >
        <div
          className="org-canvas"
          style={{
            width,
            height,
            transform: `translate(${transform.x}px, ${transform.y}px) scale(${transform.scale})`,
          }}
        >
          <svg className="org-edges" width={width} height={height} aria-hidden="true">
            {edges.map((edge) => {
              const from = nodeById.get(edge.from);
              const to = nodeById.get(edge.to);
              if (!from || !to) return null;
              const x1 = from.x + ORG_NODE_W / 2;
              const y1 = from.y + ORG_NODE_H;
              const x2 = to.x + ORG_NODE_W / 2;
              const y2 = to.y;
              const midY = y1 + ORG_V_GAP / 2;
              return (
                <path
                  key={`${edge.from}-${edge.to}`}
                  d={`M ${x1} ${y1} V ${midY} H ${x2} V ${y2}`}
                  fill="none"
                  stroke="#b9c4ae"
                  strokeWidth={2}
                />
              );
            })}
          </svg>
          {nodes.map((node) => {
            const employee = node.employee;
            if (!employee) {
              return (
                <div
                  key={node.id}
                  className="org-card boss-card"
                  style={{ left: node.x, top: node.y, width: ORG_NODE_W, height: ORG_NODE_H }}
                >
                  <span className="org-avatar boss-avatar">{t.boss.slice(0, 1)}</span>
                  <div className="org-card-main">
                    <strong>{t.boss}</strong>
                    <span>{t.owner}</span>
                    <small>{t.reportsCount(node.subtreeReports)}</small>
                  </div>
                  {node.childIds.length > 0 && (
                    <button
                      className="collapse-btn"
                      aria-label={collapsed.has(node.id) ? t.expandTeam : t.collapseTeam}
                      title={collapsed.has(node.id) ? t.expandTeam : t.collapseTeam}
                      onClick={(e) => {
                        e.stopPropagation();
                        toggleCollapse(node.id);
                      }}
                      onPointerDown={(e) => e.stopPropagation()}
                    >
                      {collapsed.has(node.id) ? `+${node.subtreeReports}` : '−'}
                    </button>
                  )}
                </div>
              );
            }
            const dept = state.departments.find((d) => d.id === employee.departmentId);
            const dimmed = matches !== null && !matches.has(employee.id);
            const highlighted = matches !== null && matches.has(employee.id);
            return (
              <div
                key={node.id}
                className={`org-card${employee.isLead ? ' lead-card' : ''}${dimmed ? ' dimmed' : ''}${highlighted ? ' highlighted' : ''}`}
                style={{
                  left: node.x,
                  top: node.y,
                  width: ORG_NODE_W,
                  height: ORG_NODE_H,
                  borderTopColor: dept?.color ?? 'var(--line)',
                }}
                role="button"
                tabIndex={0}
                onClick={() => {
                  if (!dragRef.current?.moved) onPick(employee);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    onPick(employee);
                  }
                }}
              >
                <span className="org-avatar" style={{ background: employee.color }}>
                  {employee.name.slice(0, 1)}
                  <span
                    className={`dot org-status ${employee.status}`}
                    title={statusLabel(t, employee.status)}
                  />
                </span>
                <div className="org-card-main">
                  <strong>
                    {employee.name}
                    {employee.isLead && <span className="lead-badge">{t.lead}</span>}
                  </strong>
                  <span>{employee.title}</span>
                  <small>
                    <span className="dept-dot" style={{ background: dept?.color ?? '#ccc' }} />
                    {dept?.name ?? '—'} {dept ? `${dept.floor}F` : ''} · {modelName(employee.defaultModelId)}
                  </small>
                </div>
                {node.childIds.length > 0 && (
                  <button
                    className="collapse-btn"
                    aria-label={collapsed.has(node.id) ? t.expandTeam : t.collapseTeam}
                    title={collapsed.has(node.id) ? t.expandTeam : t.collapseTeam}
                    onClick={(e) => {
                      e.stopPropagation();
                      toggleCollapse(node.id);
                    }}
                    onPointerDown={(e) => e.stopPropagation()}
                  >
                    {collapsed.has(node.id) ? `+${node.subtreeReports}` : '−'}
                  </button>
                )}
              </div>
            );
          })}
        </div>
      </div>
    </div>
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

type RunFn = (fn: () => Promise<unknown>, ok: string) => Promise<boolean>;

type DrawerState = { kind: 'department' | 'employee'; id: string | null } | null;

const EMPLOYEE_PAGE_SIZE = 10;

function SettingsPanel({ state, onChanged }: { state: OfficeState; onChanged: () => Promise<void> }) {
  const t = useT();
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null);
  // Bumped after config import so any open editor remounts with imported
  // data; otherwise local drafts keep pre-import values and Save would
  // overwrite the imported configuration with stale data.
  const [configVersion, setConfigVersion] = useState(0);
  const [drawer, setDrawer] = useState<DrawerState>(null);
  const [deptQuery, setDeptQuery] = useState('');
  const [deptFloor, setDeptFloor] = useState<number | 'all'>('all');
  const [empQuery, setEmpQuery] = useState('');
  const [empDept, setEmpDept] = useState<string>('all');
  const [empPage, setEmpPage] = useState(0);

  const floors = useMemo(
    () => [...new Set(state.departments.map((d) => d.floor))].sort((a, b) => a - b),
    [state.departments],
  );
  const nextFloor = (floors[floors.length - 1] ?? 0) + 1;
  const deptById = useMemo(() => new Map(state.departments.map((d) => [d.id, d])), [state.departments]);
  const empById = useMemo(() => new Map(state.employees.map((e) => [e.id, e])), [state.employees]);
  const modelName = useCallback(
    (id: string | null) => state.models.find((m) => m.id === id)?.name ?? id ?? '—',
    [state.models],
  );

  const run: RunFn = async (fn, ok) => {
    try {
      await fn();
      setMessage({ text: ok, error: false });
      await onChanged();
      return true;
    } catch (err) {
      setMessage({ text: String(err instanceof Error ? err.message : err), error: true });
      return false;
    }
  };

  const exportConfig = async () => {
    let data: unknown;
    try {
      data = await fetchExport();
    } catch (err) {
      setMessage({ text: String(err instanceof Error ? err.message : err), error: true });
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

  const visibleDepartments = useMemo(() => {
    const q = deptQuery.trim().toLowerCase();
    return state.departments
      .filter((d) => deptFloor === 'all' || d.floor === deptFloor)
      .filter((d) => {
        if (!q) return true;
        const memberNames = state.employees
          .filter((e) => e.departmentId === d.id)
          .map((e) => e.name)
          .join(' ');
        return `${d.name} ${d.description} ${memberNames}`.toLowerCase().includes(q);
      })
      .sort((a, b) => a.floor - b.floor || a.name.localeCompare(b.name));
  }, [state.departments, state.employees, deptQuery, deptFloor]);

  const visibleEmployees = useMemo(() => {
    const q = empQuery.trim().toLowerCase();
    return state.employees
      .filter((e) => empDept === 'all' || e.departmentId === empDept)
      .filter((e) => {
        if (!q) return true;
        const dept = deptById.get(e.departmentId);
        const manager = e.managerId ? empById.get(e.managerId) : undefined;
        return `${e.name} ${e.title} ${dept?.name ?? ''} ${manager?.name ?? ''} ${modelName(e.defaultModelId)}`
          .toLowerCase()
          .includes(q);
      })
      .sort((a, b) => {
        const da = deptById.get(a.departmentId);
        const db = deptById.get(b.departmentId);
        return (
          (da?.floor ?? 0) - (db?.floor ?? 0) ||
          (da?.name ?? '').localeCompare(db?.name ?? '') ||
          a.name.localeCompare(b.name)
        );
      });
  }, [state.employees, empQuery, empDept, deptById, empById, modelName]);

  const pageCount = Math.max(1, Math.ceil(visibleEmployees.length / EMPLOYEE_PAGE_SIZE));
  const page = Math.min(empPage, pageCount - 1);
  const pageEmployees = visibleEmployees.slice(page * EMPLOYEE_PAGE_SIZE, (page + 1) * EMPLOYEE_PAGE_SIZE);

  const drawerDept = drawer?.kind === 'department' && drawer.id ? (deptById.get(drawer.id) ?? null) : null;
  const drawerEmployee = drawer?.kind === 'employee' && drawer.id ? (empById.get(drawer.id) ?? null) : null;

  return (
    <main className="panel settings-panel">
      <div className="settings-head">
        <div>
          <h2>{t.orgSettings}</h2>
          <p className="hint">{t.orgHint}</p>
        </div>
      </div>
      {message && !drawer && (
        <p className={message.error ? 'error banner' : 'banner'} role={message.error ? 'alert' : undefined}>
          {message.text}
        </p>
      )}

      <div className="settings-toolbar">
        <button className="primary" onClick={() => setDrawer({ kind: 'department', id: null })}>
          + {t.addDept}
        </button>
        <button className="primary" onClick={() => setDrawer({ kind: 'employee', id: null })}>
          + {t.addEmployee}
        </button>
        <span className="toolbar-spacer" />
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
              e.target.value = '';
            }}
          />
        </label>
      </div>

      <section aria-label={t.departments(state.departments.length, floors.length)}>
        <div className="section-head">
          <h3>{t.departments(state.departments.length, floors.length)}</h3>
          <div className="filter-row">
            <div className="chip-row" role="group" aria-label={t.floor}>
              <button
                className={deptFloor === 'all' ? 'chip active' : 'chip'}
                onClick={() => setDeptFloor('all')}
              >
                {t.allFloorsFilter}
              </button>
              {floors.map((f) => (
                <button
                  key={f}
                  className={deptFloor === f ? 'chip active' : 'chip'}
                  onClick={() => setDeptFloor(f)}
                >
                  {f}F
                </button>
              ))}
            </div>
            <input
              className="search-input"
              type="search"
              value={deptQuery}
              onChange={(e) => setDeptQuery(e.target.value)}
              placeholder={t.searchDepartments}
              aria-label={t.searchDepartments}
            />
          </div>
        </div>
        {visibleDepartments.length === 0 ? (
          <p className="hint empty-state">{t.noDepartmentsMatch}</p>
        ) : (
          <div className="dept-grid">
            {visibleDepartments.map((dept) => {
              const members = state.employees.filter((e) => e.departmentId === dept.id);
              return (
                <article
                  key={dept.id}
                  className="dept-tile"
                  style={{ borderTopColor: dept.color }}
                  onClick={() => setDrawer({ kind: 'department', id: dept.id })}
                >
                  <div className="row">
                    <strong className="dept-tile-name">{dept.name}</strong>
                    <span className="floor-badge">{dept.floor}F</span>
                  </div>
                  <p className="dept-tile-desc">{dept.description || '—'}</p>
                  <div className="dept-tile-meta">
                    <span>{t.memberCount(members.length)}</span>
                    {dept.confidentialOnlyInternal && (
                      <span className="pill awaiting_approval">{t.confidentialBadge}</span>
                    )}
                  </div>
                  <p className="dept-tile-members">{members.map((m) => m.name).join(', ') || t.none}</p>
                  <button
                    className="tile-edit"
                    onClick={(e) => {
                      e.stopPropagation();
                      setDrawer({ kind: 'department', id: dept.id });
                    }}
                  >
                    {t.edit}
                  </button>
                </article>
              );
            })}
          </div>
        )}
      </section>

      <section aria-label={t.employees(state.employees.length)}>
        <div className="section-head">
          <h3>{t.employees(state.employees.length)}</h3>
          <div className="filter-row">
            <select
              className="filter-select"
              value={empDept}
              onChange={(e) => {
                setEmpDept(e.target.value);
                setEmpPage(0);
              }}
              aria-label={t.department}
            >
              <option value="all">{t.allDepartments}</option>
              {state.departments.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.name}（{d.floor}F）
                </option>
              ))}
            </select>
            <input
              className="search-input"
              type="search"
              value={empQuery}
              onChange={(e) => {
                setEmpQuery(e.target.value);
                setEmpPage(0);
              }}
              placeholder={t.searchEmployees}
              aria-label={t.searchEmployees}
            />
          </div>
        </div>
        {visibleEmployees.length === 0 ? (
          <p className="hint empty-state">{t.noEmployeesMatch}</p>
        ) : (
          <>
            <div className="table-card">
              <table className="emp-table">
                <thead>
                  <tr>
                    <th>{t.name}</th>
                    <th className="col-title">{t.title}</th>
                    <th>{t.department}</th>
                    <th className="col-manager">{t.manager}</th>
                    <th className="col-model">{t.model}</th>
                    <th>{t.status}</th>
                    <th className="col-actions">
                      <span className="sr-only">{t.actions}</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {pageEmployees.map((employee, i) => {
                    const dept = deptById.get(employee.departmentId);
                    const manager = employee.managerId ? empById.get(employee.managerId) : undefined;
                    const prevDeptId = i > 0 ? pageEmployees[i - 1].departmentId : null;
                    return (
                      <Fragment key={employee.id}>
                        {employee.departmentId !== prevDeptId && (
                          <tr key={`group-${employee.departmentId}-${page}`} className="group-row">
                            <td colSpan={7}>
                              {dept?.name ?? '—'} <span className="floor-badge">{dept?.floor}F</span>
                            </td>
                          </tr>
                        )}
                        <tr
                          className="emp-row"
                          onClick={() => setDrawer({ kind: 'employee', id: employee.id })}
                        >
                          <td className="emp-name">
                            <span className={`dot ${employee.status}`} />
                            {employee.name}
                          </td>
                          <td className="col-title">{employee.title}</td>
                          <td>
                            {dept?.name ?? '—'} <small>{dept ? `${dept.floor}F` : ''}</small>
                          </td>
                          <td className="col-manager">{manager?.name ?? t.boss}</td>
                          <td className="col-model">{modelName(employee.defaultModelId)}</td>
                          <td>
                            <span
                              className={`pill ${employee.status === 'waiting' ? 'awaiting_approval' : employee.status}`}
                            >
                              {statusLabel(t, employee.status)}
                            </span>
                          </td>
                          <td className="col-actions">
                            <button
                              className="tile-edit"
                              onClick={(e) => {
                                e.stopPropagation();
                                setDrawer({ kind: 'employee', id: employee.id });
                              }}
                            >
                              {t.edit}
                            </button>
                          </td>
                        </tr>
                      </Fragment>
                    );
                  })}
                </tbody>
              </table>
            </div>
            {pageCount > 1 && (
              <div className="pagination">
                <button disabled={page === 0} onClick={() => setEmpPage(page - 1)}>
                  {t.previousPage}
                </button>
                <span className="hint">{t.pageInfo(page + 1, pageCount, visibleEmployees.length)}</span>
                <button disabled={page >= pageCount - 1} onClick={() => setEmpPage(page + 1)}>
                  {t.nextPage}
                </button>
              </div>
            )}
          </>
        )}
      </section>

      {drawer?.kind === 'department' && (
        <Drawer
          title={drawerDept ? `${t.editDepartment} · ${drawerDept.name}` : t.newDept}
          onClose={() => setDrawer(null)}
        >
          <DepartmentForm
            key={`${configVersion}:dept:${drawer.id ?? 'new'}`}
            state={state}
            dept={drawerDept}
            nextFloor={nextFloor}
            run={run}
            error={message?.error ? message.text : ''}
            onDone={() => setDrawer(null)}
            onCancel={() => setDrawer(null)}
          />
        </Drawer>
      )}
      {drawer?.kind === 'employee' && (
        <Drawer
          title={drawerEmployee ? `${t.editEmployee} · ${drawerEmployee.name}` : t.newEmployee}
          onClose={() => setDrawer(null)}
        >
          <EmployeeForm
            key={`${configVersion}:emp:${drawer.id ?? 'new'}`}
            state={state}
            employee={drawerEmployee}
            run={run}
            error={message?.error ? message.text : ''}
            onDone={() => setDrawer(null)}
            onCancel={() => setDrawer(null)}
          />
        </Drawer>
      )}
    </main>
  );
}

function Drawer({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  const t = useT();
  const [dirty, setDirty] = useState(false);
  const backdropPressRef = useRef(false);
  const requestClose = useCallback(() => {
    if (dirty && !window.confirm(t.discardConfirm)) return;
    onClose();
  }, [dirty, onClose, t]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // IME composition Esc (cancel candidate) must not close the drawer.
      if (e.key === 'Escape' && !e.isComposing && e.keyCode !== 229) requestClose();
    };
    document.addEventListener('keydown', onKey);
    document.body.style.overflow = 'hidden';
    return () => {
      document.removeEventListener('keydown', onKey);
      document.body.style.overflow = '';
    };
  }, [requestClose]);
  return (
    <div
      className="drawer-overlay"
      onMouseDown={(e) => {
        backdropPressRef.current = e.target === e.currentTarget;
      }}
      onClick={(e) => {
        // Only a press that STARTED on the backdrop closes; releasing a
        // text selection over the backdrop must not discard edits.
        if (backdropPressRef.current && e.target === e.currentTarget) requestClose();
        backdropPressRef.current = false;
      }}
    >
      <aside
        className="drawer"
        role="dialog"
        aria-modal="true"
        aria-label={title}
        onInput={() => setDirty(true)}
        onChange={() => setDirty(true)}
      >
        <div className="drawer-head">
          <h3>{title}</h3>
          <button className="link drawer-close" onClick={requestClose} aria-label={t.close}>
            ✕
          </button>
        </div>
        {isValidElement(children)
          ? cloneElement(children as ReactElement<{ onCancel?: () => void }>, { onCancel: requestClose })
          : children}
      </aside>
    </div>
  );
}

/**
 * Drawer forms hold local draft state initialized once when opened and
 * deliberately do NOT re-sync from props on live WebSocket pushes —
 * unsaved typing survives state updates. Config import bumps
 * configVersion in the parent, remounting the form with imported data.
 */
function DepartmentForm({
  state,
  dept,
  nextFloor,
  run,
  error,
  onDone,
  onCancel,
}: {
  state: OfficeState;
  dept: Department | null;
  nextFloor: number;
  run: RunFn;
  error: string;
  onDone: () => void;
  onCancel: () => void;
}) {
  const t = useT();
  const members = dept ? state.employees.filter((e) => e.departmentId === dept.id) : [];
  const [name, setName] = useState(dept?.name ?? '');
  const [floor, setFloor] = useState(dept?.floor ?? nextFloor);
  const [description, setDescription] = useState(dept?.description ?? '');
  const [confidential, setConfidential] = useState(dept?.confidentialOnlyInternal ?? false);
  const [busy, setBusy] = useState(false);

  const save = async () => {
    if (!name.trim() || busy) return;
    setBusy(true);
    const ok = dept
      ? await run(
          () =>
            patchJson(`/api/departments/${dept.id}`, {
              name,
              floor,
              description,
              confidentialOnlyInternal: confidential,
            }),
          t.deptUpdated(name, floor),
        )
      : await run(
          () =>
            postJson('/api/departments', {
              name,
              floor,
              description,
              confidentialOnlyInternal: confidential,
            }),
          t.deptCreated(name, floor),
        );
    setBusy(false);
    if (ok) onDone();
  };

  const remove = async () => {
    if (!dept || busy) return;
    setBusy(true);
    const ok = await run(() => deleteJson(`/api/departments/${dept.id}`), t.deptDeleted(dept.name));
    setBusy(false);
    if (ok) onDone();
  };

  return (
    <form
      className="drawer-form"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <div className="drawer-body">
        {error && (
          <p className="error banner" role="alert">
            {error}
          </p>
        )}
        <label>
          {t.deptName}
          <input
            autoFocus
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={t.newDeptPlaceholder}
          />
        </label>
        <label>
          {dept ? t.floor : t.floorNewHint}
          <input type="number" min={1} value={floor} onChange={(e) => setFloor(Number(e.target.value))} />
        </label>
        <label>
          {t.description}
          <textarea rows={3} value={description} onChange={(e) => setDescription(e.target.value)} />
        </label>
        <label className="check">
          <input type="checkbox" checked={confidential} onChange={(e) => setConfidential(e.target.checked)} />
          {t.confidentialDept}
        </label>
        {dept && (
          <p className="hint">
            {t.members}（{members.length}）：{members.map((m) => m.name).join(', ') || t.none}
          </p>
        )}
      </div>
      <div className="drawer-foot">
        {dept && (
          <button type="button" className="danger" disabled={busy} onClick={() => void remove()}>
            {t.deleteDept}
          </button>
        )}
        <span className="toolbar-spacer" />
        <button type="button" disabled={busy} onClick={onCancel}>
          {t.cancel}
        </button>
        <button type="submit" className="primary" disabled={!name.trim() || busy}>
          {dept ? t.save : t.addDept}
        </button>
      </div>
    </form>
  );
}

function EmployeeForm({
  state,
  employee,
  run,
  error,
  onDone,
  onCancel,
}: {
  state: OfficeState;
  employee: Employee | null;
  run: RunFn;
  error: string;
  onDone: () => void;
  onCancel: () => void;
}) {
  const t = useT();
  const [name, setName] = useState(employee?.name ?? '');
  const [title, setTitle] = useState(employee?.title ?? '');
  const [departmentId, setDepartmentId] = useState(employee?.departmentId ?? state.departments[0]?.id ?? '');
  const [managerId, setManagerId] = useState(employee?.managerId ?? '');
  const [defaultModelId, setDefaultModelId] = useState(employee?.defaultModelId ?? 'mock');
  const [workspace, setWorkspace] = useState(employee?.workspace ?? '');
  const [allowed, setAllowed] = useState<string[]>(
    employee?.allowedModelIds ?? state.models.map((m) => m.id),
  );
  const [fallback, setFallback] = useState<string[]>(employee?.fallbackModelIds ?? []);
  const [busy, setBusy] = useState(false);

  const toggle = (list: string[], setList: (v: string[]) => void, id: string) =>
    setList(list.includes(id) ? list.filter((x) => x !== id) : [...list, id]);

  const save = async () => {
    if (!name.trim() || !departmentId || busy) return;
    setBusy(true);
    const payload = {
      name,
      title: title || t.specialist,
      departmentId,
      managerId: managerId || null,
      defaultModelId,
      workspace,
      allowedModelIds: allowed,
      fallbackModelIds: fallback,
    };
    const ok = employee
      ? await run(() => patchJson(`/api/employees/${employee.id}`, payload), t.employeeUpdated(name))
      : await run(() => postJson('/api/employees', payload), t.employeeCreated(name));
    setBusy(false);
    if (ok) onDone();
  };

  const remove = async () => {
    if (!employee || busy) return;
    setBusy(true);
    const ok = await run(() => deleteJson(`/api/employees/${employee.id}`), t.employeeDeleted(employee.name));
    setBusy(false);
    if (ok) onDone();
  };

  return (
    <form
      className="drawer-form"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <div className="drawer-body">
        {error && (
          <p className="error banner" role="alert">
            {error}
          </p>
        )}
        <div className="grid2">
          <label>
            {t.name}
            <input
              autoFocus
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
            {t.managerLine}
            <select value={managerId} onChange={(e) => setManagerId(e.target.value)}>
              <option value="">{t.boss}</option>
              {state.employees
                .filter((e) => {
                  if (e.id === employee?.id) return false;
                  // Exclude own descendants: choosing one creates a loop.
                  // The seen set guards against loops already in saved data
                  // from older versions, which would otherwise hang the
                  // form forever (#21).
                  const byId = new Map(state.employees.map((x) => [x.id, x]));
                  const seen = new Set<string>();
                  let cur: Employee | undefined = e;
                  while (cur?.managerId && !seen.has(cur.id)) {
                    seen.add(cur.id);
                    if (cur.managerId === employee?.id) return false;
                    cur = byId.get(cur.managerId);
                  }
                  return true;
                })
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
                  {m.internal ? ` (${t.internal})` : ''}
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
            <div className="check-grid">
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
            </div>
          </fieldset>
          <fieldset>
            <legend>{t.fallbackModels}</legend>
            <div className="check-grid">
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
            </div>
          </fieldset>
        </div>
      </div>
      <div className="drawer-foot">
        {employee && (
          <button type="button" className="danger" disabled={busy} onClick={() => void remove()}>
            {t.deleteEmployee}
          </button>
        )}
        <span className="toolbar-spacer" />
        <button type="button" disabled={busy} onClick={onCancel}>
          {t.cancel}
        </button>
        <button type="submit" className="primary" disabled={!name.trim() || !departmentId || busy}>
          {employee ? t.save : t.addEmployee}
        </button>
      </div>
    </form>
  );
}

type ProviderId = 'openai' | 'anthropic' | 'gemini' | 'openrouter' | 'custom' | 'cli' | 'demo';
type TemplateId = 'solo' | 'small-business' | 'newsroom' | 'software' | 'blank';

const PROVIDERS: {
  id: ProviderId;
  labelKey: keyof Messages;
  icon: string;
  models: string[];
  keyUrl?: string;
}[] = [
  {
    id: 'openai',
    labelKey: 'provOpenai',
    icon: '◎',
    models: ['gpt-4o-mini', 'gpt-4o', 'gpt-4.1-mini'],
    keyUrl: 'https://platform.openai.com/api-keys',
  },
  {
    id: 'anthropic',
    labelKey: 'provAnthropic',
    icon: '✳',
    models: ['claude-sonnet-4-5', 'claude-haiku-4-5', 'claude-opus-4-5'],
    keyUrl: 'https://console.anthropic.com/settings/keys',
  },
  {
    id: 'gemini',
    labelKey: 'provGemini',
    icon: '✦',
    models: ['gemini-2.5-flash', 'gemini-2.5-pro'],
    keyUrl: 'https://aistudio.google.com/apikey',
  },
  {
    id: 'openrouter',
    labelKey: 'provOpenrouter',
    icon: '⇄',
    models: ['openai/gpt-4o-mini', 'anthropic/claude-sonnet-4.5', 'google/gemini-2.5-flash'],
    keyUrl: 'https://openrouter.ai/keys',
  },
  { id: 'custom', labelKey: 'provCustom', icon: '⌂', models: [''] },
  { id: 'cli', labelKey: 'provCli', icon: '▣', models: [] },
  { id: 'demo', labelKey: 'provDemo', icon: '🎭', models: [] },
];

function OfficeIllustration() {
  return (
    <svg className="wiz-art" viewBox="0 0 320 190" role="img" aria-label="Agent Quarter office">
      <defs>
        <linearGradient id="wizSky" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#dff0e2" />
          <stop offset="1" stopColor="#fdf6e3" />
        </linearGradient>
      </defs>
      <rect width="320" height="190" rx="18" fill="url(#wizSky)" />
      <circle cx="272" cy="34" r="16" fill="#ffd98a" />
      <ellipse cx="160" cy="176" rx="140" ry="12" fill="#cfe3c8" />
      {[0, 1, 2].map((f) => (
        <g key={f}>
          <rect x="62" y={128 - f * 42} width="196" height="9" rx="3" fill="#b98a5e" />
          <rect x="66" y={96 - f * 42} width="188" height="32" rx="4" fill="#ffffff" opacity="0.55" />
          {[0, 1, 2, 3].map((i) => {
            const x = 86 + i * 46;
            const y = 128 - f * 42;
            const shirts = ['#e07856', '#5b8dd9', '#63b08a', '#e5b84f'];
            const hairs = ['#4a3226', '#222222', '#8a5a2b', '#c94f4f'];
            return (
              <g key={i}>
                <rect x={x - 13} y={y - 8} width="26" height="5" rx="2" fill="#d9b48c" />
                <rect x={x - 7} y={y - 20} width="14" height="13" rx="5" fill={shirts[(i + f) % 4]} />
                <circle cx={x} cy={y - 27} r="7.5" fill="#f6cfa8" />
                <path d={`M ${x - 7.5} ${y - 27} a 7.5 7.5 0 0 1 15 0 z`} fill={hairs[(i + f) % 4]} />
                <rect x={x + 8} y={y - 19} width="11" height="8" rx="1.5" fill="#33526b" />
              </g>
            );
          })}
        </g>
      ))}
      <rect x="56" y="34" width="8" height="104" rx="3" fill="#8a6844" />
      <rect x="256" y="34" width="8" height="104" rx="3" fill="#8a6844" />
      <path d="M48 40 L160 14 L272 40 L258 40 L160 22 L62 40 Z" fill="#3f6b4f" />
      <circle cx="38" cy="150" r="15" fill="#7fb069" />
      <rect x="35" y="160" width="6" height="16" fill="#8a6844" />
      <circle cx="288" cy="146" r="18" fill="#95c184" />
      <rect x="285" y="158" width="6" height="18" fill="#8a6844" />
    </svg>
  );
}

function SetupWizard({
  setup,
  hasCompany,
  existingInstall,
  onClose,
  onDone,
}: {
  setup: SetupStatus | null;
  hasCompany: boolean;
  existingInstall: boolean;
  onClose: () => void;
  onDone: () => Promise<void>;
}) {
  // Changing service/key on an existing setup must never flow into the
  // create-company template step.
  const changeMode = Boolean(setup?.configured && !setup.demo);
  const t = useT();
  const saved = (() => {
    try {
      return JSON.parse(localStorage.getItem('aq-wizard') ?? '{}') as Record<string, string>;
    } catch {
      return {};
    }
  })();
  const [step, setStep] = useState(changeMode ? 2 : Number(saved.step ?? 1) || 1);
  const [provider, setProvider] = useState<ProviderId>(
    changeMode && setup?.provider
      ? (setup.provider as ProviderId)
      : (saved.provider as ProviderId) || 'openai',
  );
  const [apiKey, setApiKey] = useState('');
  const [model, setModel] = useState((changeMode && setup?.model) || saved.model || 'gpt-4o-mini');
  const [baseUrl, setBaseUrl] = useState((changeMode && setup?.baseUrl) || saved.baseUrl || '');
  const [cliKind, setCliKind] = useState(saved.cliKind ?? 'claude-code');
  const [companyName, setCompanyName] = useState(saved.companyName ?? '');
  const [template, setTemplate] = useState<TemplateId>((saved.template as TemplateId) || 'small-business');
  const [confirmReplace, setConfirmReplace] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [testOk, setTestOk] = useState(false);

  const persist = (patch: Record<string, string>) => {
    const next = {
      step: String(step),
      provider,
      model,
      baseUrl,
      cliKind,
      companyName,
      template,
      ...patch,
    };
    localStorage.setItem('aq-wizard', JSON.stringify(next));
  };
  const go = (next: number) => {
    setStep(next);
    setMessage('');
    persist({ step: String(next) });
  };
  const pickProvider = (id: ProviderId) => {
    setProvider(id);
    setTestOk(false);
    const def = PROVIDERS.find((p) => p.id === id);
    if (def?.models[0]) setModel(def.models[0]);
    persist({ provider: id, model: def?.models[0] ?? model });
  };
  const needsKey = ['openai', 'anthropic', 'gemini', 'openrouter', 'custom'].includes(provider);
  const savedKeyForProvider = Boolean(setup?.keyMasked && setup.provider === provider);
  const keyRequired = needsKey && provider !== 'custom' && !savedKeyForProvider;
  const payload = () => ({
    provider,
    ...(needsKey ? { apiKey: apiKey.trim(), model: model.trim() } : {}),
    ...(provider === 'custom' ? { baseUrl: baseUrl.trim() } : {}),
    ...(provider === 'cli' ? { cliKind } : {}),
  });
  const test = async () => {
    if (keyRequired && !apiKey.trim()) return setMessage(t.wizKeyRequired);
    setBusy(true);
    setMessage('');
    try {
      const res = await postJson<{ ok: boolean; error?: string }>('/api/setup/test', payload());
      if (res.ok) {
        setTestOk(true);
        setMessage(t.wizTestOk);
      } else {
        setTestOk(false);
        setMessage(res.error ?? t.wizErrorGeneric);
      }
    } catch (err) {
      setMessage(err instanceof Error ? err.message : t.wizErrorGeneric);
    } finally {
      setBusy(false);
    }
  };
  const save = async () => {
    if (keyRequired && !apiKey.trim()) return setMessage(t.wizKeyRequired);
    setBusy(true);
    setMessage('');
    try {
      await postJson('/api/setup/save', payload());
      setApiKey('');
      if (changeMode || hasCompany) {
        // Key/service change only: company untouched, no template step.
        setMessage(t.wizChangeSaved);
        await onDone();
        onClose();
        return;
      }
      go(3);
    } catch (err) {
      setMessage(err instanceof Error ? err.message : t.wizErrorGeneric);
    } finally {
      setBusy(false);
    }
  };
  const createCompany = async () => {
    setBusy(true);
    setMessage('');
    try {
      await postJson('/api/setup/apply-template', {
        companyName: companyName.trim(),
        template,
        confirmReplace: hasCompany ? confirmReplace : undefined,
      });
      go(4);
    } catch (err) {
      setMessage(err instanceof Error ? err.message : t.wizErrorGeneric);
    } finally {
      setBusy(false);
    }
  };
  const finish = async () => {
    localStorage.removeItem('aq-wizard');
    await onDone();
    onClose();
  };
  const skip = async () => {
    if (!setup?.configured && !existingInstall) {
      // True first run only: skipping enables real demo mode server-side
      // (mock-only dispatch), so seed employees never run real agents.
      // On an existing install (including pre-wizard legacy data) closing
      // or skipping changes nothing — demo requires an explicit choice,
      // and the server refuses demo-via-skip there too (#22).
      try {
        await postJson('/api/setup/save', { provider: 'demo', fromSkip: true });
        await onDone();
      } catch {
        /* offline: still close */
      }
    }
    localStorage.setItem('aq-setup-skipped', '1');
    onClose();
  };
  const current = PROVIDERS.find((p) => p.id === provider);
  const templates: { id: TemplateId; icon: string; name: string; desc: string }[] = [
    { id: 'solo', icon: '🌱', name: t.tplSolo, desc: t.tplSoloDesc },
    { id: 'small-business', icon: '🏪', name: t.tplSmall, desc: t.tplSmallDesc },
    { id: 'newsroom', icon: '📰', name: t.tplNews, desc: t.tplNewsDesc },
    { id: 'software', icon: '💻', name: t.tplSoftware, desc: t.tplSoftwareDesc },
    { id: 'blank', icon: '⬜', name: t.tplBlank, desc: t.tplBlankDesc },
  ];

  return (
    <div className="wiz-overlay" role="dialog" aria-modal="true">
      <div className="wiz-card">
        <div className="wiz-head">
          <span className="wiz-logo">🏢 Agent Quarter</span>
          <span className="hint">{t.wizStep(Math.min(step, 4), 4)}</span>
          <button className="link" onClick={() => void skip()} aria-label={t.close}>
            ✕
          </button>
        </div>
        <div className="wiz-progress">
          {[1, 2, 3, 4].map((n) => (
            <span key={n} className={n <= step ? 'on' : ''} />
          ))}
        </div>

        {step === 1 && (
          <div className="wiz-body center">
            <OfficeIllustration />
            <h2>{t.wizWelcomeTitle}</h2>
            <p>{t.wizWelcomeBody}</p>
            <ol className="wiz-points">
              {t.wizWelcomePoints.map((point) => (
                <li key={point}>{point}</li>
              ))}
            </ol>
            <button className="primary big" onClick={() => go(2)}>
              {t.wizStart}
            </button>
            <button className="link" onClick={() => void skip()}>
              {existingInstall ? t.wizSkipExisting : t.wizSkip}
            </button>
          </div>
        )}

        {step === 2 && (
          <div className="wiz-body">
            <h2>{t.wizChooseTitle}</h2>
            <p className="hint">{t.wizChooseBody}</p>
            <div className="wiz-providers">
              {PROVIDERS.map((p) => (
                <button
                  key={p.id}
                  className={`wiz-provider${provider === p.id ? ' active' : ''}`}
                  onClick={() => pickProvider(p.id)}
                >
                  <span className="wiz-provider-icon">{p.icon}</span>
                  {String(t[p.labelKey])}
                </button>
              ))}
            </div>
            {needsKey && (
              <>
                <label>
                  {provider === 'custom' ? t.wizKeyOptional : t.wizKeyLabel}
                  <input
                    type="password"
                    autoComplete="off"
                    value={apiKey}
                    onChange={(e) => {
                      setApiKey(e.target.value);
                      setTestOk(false);
                    }}
                    placeholder={
                      savedKeyForProvider && setup?.keyMasked
                        ? t.wizKeySaved(setup.keyMasked)
                        : t.wizKeyPlaceholder
                    }
                  />
                </label>
                <p className="hint">
                  {current?.keyUrl && (
                    <a href={current.keyUrl} target="_blank" rel="noreferrer">
                      {t.wizKeyWhere}
                    </a>
                  )}{' '}
                  {t.wizKeyPrivacy}
                </p>
                {provider === 'custom' && (
                  <label>
                    {t.wizBaseUrlLabel}
                    <input
                      value={baseUrl}
                      onChange={(e) => setBaseUrl(e.target.value)}
                      placeholder="http://localhost:11434/v1"
                    />
                  </label>
                )}
                <label>
                  {t.wizModelLabel}
                  <input
                    value={model}
                    onChange={(e) => setModel(e.target.value)}
                    list="aq-model-suggestions"
                  />
                  <datalist id="aq-model-suggestions">
                    {(current?.models ?? []).filter(Boolean).map((m) => (
                      <option key={m} value={m} />
                    ))}
                  </datalist>
                  <small className="hint">{t.wizModelHint}</small>
                </label>
              </>
            )}
            {provider === 'cli' && (
              <>
                <p className="hint">{t.wizCliBody}</p>
                <label>
                  {t.wizCliPick}
                  <select value={cliKind} onChange={(e) => setCliKind(e.target.value)}>
                    <option value="claude-code">Claude Code</option>
                    <option value="cursor">Cursor</option>
                    <option value="antigravity">Antigravity</option>
                    <option value="gemini">Gemini CLI</option>
                    <option value="opencode">OpenCode</option>
                  </select>
                </label>
              </>
            )}
            {provider === 'demo' && <p className="hint">{t.wizDemoBody}</p>}
            {message && <p className={testOk ? 'success' : 'error'}>{message}</p>}
            <div className="wiz-actions">
              <button onClick={() => go(1)}>{t.wizBack}</button>
              {needsKey && (
                <button disabled={busy} onClick={() => void test()}>
                  {busy ? t.wizTesting : t.wizTest}
                </button>
              )}
              <button className="primary" disabled={busy} onClick={() => void save()}>
                {t.wizSaveContinue}
              </button>
            </div>
          </div>
        )}

        {step === 3 && (
          <div className="wiz-body">
            <h2>{t.wizCompanyTitle}</h2>
            <label>
              {t.wizCompanyLabel}
              <input
                value={companyName}
                onChange={(e) => {
                  setCompanyName(e.target.value);
                  persist({ companyName: e.target.value });
                }}
                placeholder={t.wizCompanyPlaceholder}
              />
            </label>
            <h3>{t.wizTemplateTitle}</h3>
            <p className="hint">{t.wizTemplateHint}</p>
            <div className="wiz-templates">
              {templates.map((tpl) => (
                <button
                  key={tpl.id}
                  className={`wiz-template${template === tpl.id ? ' active' : ''}`}
                  onClick={() => {
                    setTemplate(tpl.id);
                    persist({ template: tpl.id });
                  }}
                >
                  <span className="wiz-provider-icon">{tpl.icon}</span>
                  <strong>{tpl.name}</strong>
                  <small>{tpl.desc}</small>
                </button>
              ))}
            </div>
            {hasCompany && (
              <>
                <p className="error">{t.wizReplaceWarning}</p>
                <label className="check">
                  <input
                    type="checkbox"
                    checked={confirmReplace}
                    onChange={(e) => setConfirmReplace(e.target.checked)}
                  />{' '}
                  {t.wizReplaceConfirm}
                </label>
              </>
            )}
            {message && <p className="error">{message}</p>}
            <div className="wiz-actions">
              <button onClick={() => go(2)}>{t.wizBack}</button>
              <button
                className="primary"
                disabled={busy || (hasCompany && !confirmReplace)}
                onClick={() => void createCompany()}
              >
                {t.wizCreateCompany}
              </button>
            </div>
          </div>
        )}

        {step >= 4 && (
          <div className="wiz-body center">
            <OfficeIllustration />
            <h2>{t.wizDoneTitle}</h2>
            <p>{t.wizDoneBody}</p>
            <button className="primary big" onClick={() => void finish()}>
              {t.wizDoneButton}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

function AiServicePanel({
  state,
  setup,
  onChanged,
  onOpenWizard,
  onSetupChanged,
}: {
  state: OfficeState;
  setup: SetupStatus | null;
  onChanged: () => Promise<void>;
  onOpenWizard: () => void;
  onSetupChanged: () => Promise<void>;
}) {
  const t = useT();
  const [message, setMessage] = useState('');
  const removeKey = async () => {
    try {
      await deleteJson('/api/setup/key');
      await onSetupChanged();
      await onChanged();
    } catch (err) {
      setMessage(err instanceof Error ? err.message : t.wizErrorGeneric);
    }
  };
  return (
    <main className="panel">
      <h2>{t.aiService}</h2>
      <p className="hint">{t.aiServiceHint}</p>
      <article className="card ai-card">
        {setup?.configured && !setup.demo ? (
          <>
            <h3>✅ {t.aiCurrent(setup.provider ?? '', setup.model ?? '')}</h3>
            {setup.keyMasked && <p>{t.aiKeySaved(setup.keyMasked)}</p>}
          </>
        ) : setup?.demo ? (
          <h3>🎭 {t.aiDemoNow}</h3>
        ) : (
          <h3>{t.aiNotSetUp}</h3>
        )}
        {message && <p className="error">{message}</p>}
        <div className="actions">
          <button className="primary" onClick={onOpenWizard}>
            {setup?.configured ? t.aiChangeButton : t.aiSetUpButton}
          </button>
          {setup?.keyMasked && <button onClick={() => void removeKey()}>{t.aiRemoveKey}</button>}
        </div>
      </article>
      <details className="advanced">
        <summary>{t.advancedSettings}</summary>
        <ModelsPanel state={state} onChanged={onChanged} />
      </details>
    </main>
  );
}
