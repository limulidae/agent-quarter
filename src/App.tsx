import {
  cloneElement,
  createContext,
  Fragment,
  isValidElement,
  lazy,
  Suspense,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import type {
  AdapterKind,
  Approval,
  Department,
  Employee,
  ModelConfig,
  OfficeState,
  Routine,
  Task,
} from '../shared/types';
import {
  cronToPicker,
  describeCron,
  cronHasNextRun,
  isValidCron,
  pickerToCron,
  type ScheduleFrequency,
  type SchedulePicker,
} from '../shared/schedule';
import { ancestorsOf, buildOrgChildren, focusedSubtreeIds, reportCount, BOSS_ID } from '../shared/orgFocus';
import {
  deleteJson,
  fetchExport,
  fetchScheduleInfo,
  fetchSetupStatus,
  type ScheduleInfo,
  fetchState,
  fetchTask,
  fetchTasksPage,
  patchJson,
  postJson,
  refreshServiceModels,
  saveTokenAndReload,
  subscribeState,
  type SetupStatus,
} from './api';
import { initialLocale, MESSAGES, type Locale, type Messages } from './i18n';
// three.js is most of the bundle; load the 3D office as its own chunk so
// first paint (and every non-office tab) does not wait on it.
const loadOffice3D = () => import('./Office3D');
const Office3D = lazy(loadOffice3D);
import { Icon } from './Icon';
import { SubscriptionsPanel, categoryLabel, groupBrains, statusText, useServices } from './Services';
import {
  SERVICES,
  filterCatalog,
  serviceIdFromSentinel,
  suggestModelAlternatives,
  type ServiceCategory,
  type ServiceId,
} from '../shared/services';
import {
  DEFAULT_THEME,
  THEME_PRESETS,
  themeFromState,
  validateTheme,
  type OfficeTheme,
} from '../shared/theme';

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
    closed: t.taskClosed,
    interrupted: t.taskInterrupted,
    needs_verification: t.taskNeedsVerification,
  }[status];
}

export default function App() {
  const [locale, setLocale] = useState<Locale>(initialLocale);
  const t = MESSAGES[locale];
  const [state, setState] = useState<OfficeState | null>(null);
  const [error, setError] = useState('');
  const [needsToken, setNeedsToken] = useState(false);
  const [tokenInput, setTokenInput] = useState('');
  const [live, setLive] = useState(false);
  const [tab, setTab] = useState<Tab>('office');
  const [floor, setFloor] = useState<number | 'all'>('all');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [setup, setSetup] = useState<SetupStatus | null>(null);
  const [wizardOpen, setWizardOpen] = useState(false);
  const [themeOpen, setThemeOpen] = useState(false);
  const [officeReady, setOfficeReady] = useState(false);
  useEffect(() => {
    if (tab !== 'office' || officeReady) return;
    let live = true;
    void loadOffice3D().then(() => {
      if (live) setOfficeReady(true);
    });
    return () => {
      live = false;
    };
  }, [tab, officeReady]);
  const [notice, setNotice] = useState('');
  const [dark, setDark] = useState<boolean>(() => {
    const saved = localStorage.getItem('aq-dark');
    if (saved !== null) return saved === '1';
    return window.matchMedia?.('(prefers-color-scheme: dark)').matches ?? false;
  });
  const [paletteOpen, setPaletteOpen] = useState(false);
  // One-shot actions from the command palette into a panel that owns the
  // editor (new task / new routine / open a task). The nonce makes a
  // repeated identical action fire again.
  const [panelAction, setPanelAction] = useState<{
    kind: 'new-task' | 'new-routine' | 'focus-task';
    taskId?: string;
    nonce: number;
  } | null>(null);
  const firePanelAction = (kind: 'new-task' | 'new-routine' | 'focus-task', taskId?: string) => {
    setTab(kind === 'new-routine' ? 'routines' : 'tasks');
    setPanelAction({ kind, taskId, nonce: Date.now() });
    setPaletteOpen(false);
  };
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(''), 6000);
    return () => clearTimeout(timer);
  }, [notice]);
  useEffect(() => {
    document.documentElement.dataset.theme = dark ? 'dark' : 'light';
    localStorage.setItem('aq-dark', dark ? '1' : '0');
  }, [dark]);
  useEffect(() => {
    // Keep the document language/title in step with the UI language:
    // screen readers, browser translation and the tab title must not
    // claim zh-Hant while the interface is in English (or vice versa).
    document.documentElement.lang = locale === 'zh-TW' ? 'zh-Hant' : 'en';
    document.title = t.docTitle;
  }, [locale, t]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setPaletteOpen((open) => !open);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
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

  const turnOffDemo = useCallback(async () => {
    try {
      await postJson('/api/services/disconnect', { id: 'demo' });
      // Server confirmed demo is off: drop the banner now, then resync.
      setSetup((prev) => (prev ? { ...prev, demo: false } : prev));
      await refreshSetup();
    } catch (err) {
      setError(String(err instanceof Error ? err.message : err));
    }
  }, [refreshSetup]);

  const refresh = useCallback(async () => {
    try {
      setState(await fetchState());
      setError('');
    } catch (err) {
      // #64: a 401 with no state means AQ_TOKEN is set and this page
      // arrived without it — show the token gate, not a dead skeleton.
      if ((err as { status?: number })?.status === 401 || String(err).includes('401')) setNeedsToken(true);
      setError(`${t.connectError}：${String(err)}`);
    }
  }, [t]);

  // Live updates over WebSocket; slow polling only while disconnected.
  // Applying pushed state never resets the 3D camera (Office3D keeps its
  // scene) or form drafts (editors hold local state, see below).
  useEffect(() => {
    // Initial state arrives as the first WebSocket frame. Fetching
    // /api/state as well would download and parse the same state
    // twice on every page load, so refresh() is only the fallback:
    // when the socket drops (a 401 there shows the token gate) or
    // when no frame arrives promptly.
    let gotFrame = false;
    const fallback = setTimeout(() => {
      if (!gotFrame) void refresh();
    }, 1500);
    const unsubscribe = subscribeState(
      (next) => {
        gotFrame = true;
        setState(next);
        setError('');
      },
      (connected) => {
        setLive(connected);
        if (!connected) void refresh();
      },
    );
    return () => {
      clearTimeout(fallback);
      unsubscribe();
    };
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
  const navRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    navRef.current?.querySelector('button.active')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    // Also once state first loads (nav may not exist on the first render).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, Boolean(state)]);
  const pendingApprovals = state?.approvals.filter((a) => a.status === 'pending').length ?? 0;
  const selected = state?.employees.find((e) => e.id === selectedId) ?? null;

  const switchLocale = (next: Locale) => {
    setLocale(next);
    localStorage.setItem('aq-locale', next);
  };

  if (!state && needsToken) {
    return (
      <div className="loading">
        <form
          className="token-gate"
          onSubmit={(e) => {
            e.preventDefault();
            if (tokenInput.trim()) saveTokenAndReload(tokenInput);
          }}
        >
          <p className="token-gate-brand">
            <span className="brand-mark" aria-hidden="true">
              <Icon name="building" size={22} />
            </span>
            Agent Quarter
          </p>
          <h1>{t.tokenTitle}</h1>
          <p className="hint">{t.tokenHint}</p>
          <input
            type="password"
            autoFocus
            value={tokenInput}
            onChange={(e) => setTokenInput(e.target.value)}
            placeholder={t.tokenPlaceholder}
            aria-label={t.tokenPlaceholder}
            autoComplete="off"
          />
          <button type="submit" className="primary" disabled={!tokenInput.trim()}>
            {t.tokenSubmit}
          </button>
        </form>
      </div>
    );
  }

  if (!state) {
    return (
      <div className="loading" role="status" aria-label={t.loading}>
        <div className="skeleton-shell" aria-hidden="true">
          <div className="skeleton-bar wide" />
          <div className="skeleton-row">
            <div className="skeleton-card" />
            <div className="skeleton-card" />
            <div className="skeleton-card" />
            <div className="skeleton-card" />
          </div>
          <div className="skeleton-stage">
            <span className="skeleton-building" />
          </div>
        </div>
        <p className="loading-text">{t.loading}</p>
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
        <header className="topbar">
          <div className="brand">
            <span className="brand-mark" aria-hidden="true">
              <Icon name="building" size={22} />
            </span>
            <div className="brand-text">
              <h1>Agent Quarter</h1>
              <p>
                {t.subtitle(state.departments.length, floors.length, state.employees.length)} ·{' '}
                {t.statWorking(state.employees.filter((e) => e.status === 'working').length)}
              </p>
            </div>
          </div>
          <nav ref={navRef}>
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
          </nav>
          <div className="header-side">
            {/* Only when something actually waits: a bare "0" pill explains
                nothing, and the Approvals tab is right there. */}
            {pendingApprovals > 0 && (
              <button
                className="stat-pill pending alert"
                aria-label={t.statPending(pendingApprovals)}
                title={t.statPending(pendingApprovals)}
                onClick={() => setTab('approvals')}
              >
                <span className="pending-full">
                  <Icon name="clock" /> {t.statPending(pendingApprovals)}
                </span>
                <span className="pending-short">
                  <Icon name="clock" /> {pendingApprovals}
                </span>
              </button>
            )}
            <span className={`pill ${live ? 'done' : 'failed'}`} title="WebSocket">
              {live ? t.liveConnected : t.liveDisconnected}
            </span>
            <button type="button" className="ghost palette-btn" onClick={() => setPaletteOpen(true)}>
              {t.paletteOpen}
            </button>
            <button
              type="button"
              className="ghost"
              aria-pressed={dark}
              aria-label={dark ? t.themeToggleLight : t.themeToggleDark}
              onClick={() => setDark(!dark)}
            >
              <Icon name={dark ? 'sun' : 'moon'} />{' '}
              <span className="theme-label">{dark ? t.themeToggleLight : t.themeToggleDark}</span>
            </button>
            <select
              aria-label="Language"
              value={locale}
              onChange={(e) => switchLocale(e.target.value as Locale)}
            >
              <option value="en">English</option>
              <option value="zh-TW">繁體中文</option>
            </select>
          </div>
        </header>
        {error && (
          <p className="error banner" role="alert">
            {error}{' '}
            <button type="button" className="ghost small" onClick={() => setError('')}>
              ✕
            </button>
          </p>
        )}
        {notice && (
          <div className="toast" role="status">
            <Icon name="check" size={18} />
            <span>{notice}</span>
            <button type="button" className="ghost small" onClick={() => setNotice('')} aria-label={t.close}>
              ✕
            </button>
          </div>
        )}
        {state.meta?.saveError && (
          <p className="error banner" role="alert">
            {t.saveErrorBanner}
          </p>
        )}
        {setup?.demo && (
          <div className="demo-banner">
            <span>
              <Icon name="mask" /> {setup.hasRealService ? t.demoBannerReal : t.demoBanner}
            </span>
            {setup.hasRealService ? (
              <button className="primary small" onClick={() => void turnOffDemo()}>
                {t.demoBannerTurnOff}
              </button>
            ) : (
              <button className="primary small" onClick={() => setWizardOpen(true)}>
                {t.demoBannerAction}
              </button>
            )}
          </div>
        )}
        <nav className="bottom-nav" aria-label="Primary">
          {(
            [
              ['office', 'building', t.tabOffice, t.tabOfficeShort],
              ['org', 'seat', t.tabOrg, t.tabOrgShort],
              ['tasks', 'clipboard', t.tabTasks, t.tabTasksShort],
              ['approvals', 'hand', t.tabApprovals, t.tabApprovalsShort],
              ['models', 'brain', t.tabModels, t.tabModelsShort],
              ['routines', 'telescope', t.tabRoutines, t.tabRoutinesShort],
              ['settings', 'gear', t.tabSettings, t.tabSettingsShort],
            ] as [Tab, string, string, string][]
          ).map(([key, icon, label, shortLabel]) => (
            <button
              key={key}
              className={tab === key ? 'active' : ''}
              onClick={() => setTab(key)}
              aria-label={label}
              aria-current={tab === key ? 'page' : undefined}
            >
              <Icon name={icon} size={21} />
              <span>{shortLabel}</span>
              {key === 'approvals' && pendingApprovals > 0 && (
                <span className="bottom-badge">{pendingApprovals}</span>
              )}
            </button>
          ))}
        </nav>
        {wizardOpen && setup && (
          <SetupWizard
            setup={setup}
            hasCompany={Boolean(setup?.companyCreated && state.employees.length > 0)}
            existingInstall={Boolean(setup?.existingInstall)}
            onClose={() => setWizardOpen(false)}
            canSample={state.models.some((m) => m.adapter === 'mock') && state.employees.length > 0}
            onSampleTask={async () => {
              const mock = state.models.find((m) => m.adapter === 'mock');
              const employee = state.employees[0];
              setWizardOpen(false);
              setTab('office');
              setFloor('all');
              if (mock && employee) {
                setSelectedId(employee.id);
                try {
                  await postJson('/api/tasks', {
                    title: t.wizSampleTitle,
                    prompt: t.wizSampleTitle,
                    employeeId: employee.id,
                    outward: false,
                    confidential: false,
                    modelOverrideId: mock.id,
                  });
                  setNotice(t.dispatched);
                } catch (err) {
                  setError(String(err instanceof Error ? err.message : err));
                }
                await refresh();
              }
            }}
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
                  <span className="floor-card-title">
                    <Icon name="building" /> {t.allFloors}
                  </span>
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
                      <span className="floor-card-meta" title={floorDepts.map((d) => d.name).join(' · ')}>
                        {floorDepts.map((d) => d.name).join(' · ')}
                      </span>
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
                <button type="button" className="ghost theme-open" onClick={() => setThemeOpen(true)}>
                  <Icon name="palette" /> {t.themeStudio}
                </button>
                <button
                  type="button"
                  className="ghost"
                  disabled={!officeReady}
                  title={officeReady ? undefined : t.loadingOffice}
                  onClick={() => window.dispatchEvent(new CustomEvent('aq-snapshot'))}
                >
                  <Icon name="camera" /> {t.shareSnapshot}
                </button>
                <span className="hint office-hint-desktop">{t.officeHint}</span>
                <span className="hint office-hint-touch">{t.officeGestureHint}</span>
              </div>
              <Suspense
                fallback={
                  <div className="office3d office-loading" role="status" aria-label={t.loadingOffice}>
                    <span className="office-loading-mark" aria-hidden="true" />
                    <span>{t.loadingOffice}</span>
                  </div>
                }
              >
                <Office3D state={state} floor={floor} selectedId={selectedId} onSelect={setSelectedId} />
              </Suspense>
              <div className="dept-strip" aria-label={t.departments(state.departments.length, floors.length)}>
                {state.departments
                  .filter((d) => floor === 'all' || d.floor === floor)
                  .map((d) => {
                    const members = state.employees.filter((e) => e.departmentId === d.id);
                    const working = members.filter((e) => e.status === 'working').length;
                    return (
                      <button
                        key={d.id}
                        className="dept-chip"
                        style={{ borderTopColor: d.color }}
                        title={d.description}
                        onClick={() => setFloor(d.floor)}
                      >
                        <span className="dept-chip-name">
                          <span className="dept-dot" style={{ background: d.color }} /> {d.name}
                          <span className="floor-badge">{d.floor}F</span>
                        </span>
                        <span className="dept-chip-meta">
                          {members.map((m) => m.name).join(' · ') || t.none}
                          {working > 0 ? ` · ${t.floorWorking(working)}` : ''}
                        </span>
                      </button>
                    );
                  })}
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
              <TaskForm state={state} onChanged={refresh} selectedEmployeeId={selectedId} />
            </aside>
          </main>
        )}

        {themeOpen && (
          <ThemeStudio
            state={state}
            locale={locale}
            onClose={() => setThemeOpen(false)}
            onError={setError}
            onNotice={setNotice}
          />
        )}
        {tab === 'org' && (
          <main className="panel wide-panel">
            <h2>{t.orgChart}</h2>
            <OrgChart state={state} onPick={jumpToEmployee} modelName={modelName} />
          </main>
        )}

        {tab === 'tasks' && (
          <TasksPanel state={state} modelName={modelName} onChanged={refresh} panelAction={panelAction} />
        )}

        {tab === 'routines' && <RoutinesPanel state={state} onChanged={refresh} panelAction={panelAction} />}

        {tab === 'approvals' && (
          <ApprovalsPanel
            state={state}
            modelName={modelName}
            onChanged={refresh}
            demoMode={Boolean(setup?.demo)}
            hasRealService={Boolean(setup?.hasRealService)}
            draftCapableAdapters={
              setup?.draftCapableAdapters ?? ['claude-code', 'cursor', 'openai-compatible']
            }
            onTurnOffDemo={() => void turnOffDemo()}
            onOpenServices={() => setTab('models')}
          />
        )}

        {tab === 'models' && (
          <AiServicePanel
            state={state}
            locale={locale}
            setup={setup}
            onChanged={refresh}
            onOpenWizard={() => setWizardOpen(true)}
            onSetupChanged={refreshSetup}
          />
        )}
        {tab === 'settings' && <SettingsPanel state={state} onChanged={refresh} />}
        {paletteOpen && (
          <CommandPalette
            state={state}
            locale={locale}
            onClose={() => setPaletteOpen(false)}
            onTab={(next) => {
              setTab(next);
              setPaletteOpen(false);
            }}
            onEmployee={(employee) => {
              jumpToEmployee(employee);
              setPaletteOpen(false);
            }}
            onDepartment={(dept) => {
              setFloor(dept.floor);
              setTab('office');
              setPaletteOpen(false);
            }}
            onAction={firePanelAction}
            dark={dark}
            onToggleDark={() => {
              setDark(!dark);
              setPaletteOpen(false);
            }}
            onTheme={() => {
              setThemeOpen(true);
              setPaletteOpen(false);
            }}
            onSwitchLanguage={() => {
              switchLocale(locale === 'zh-TW' ? 'en' : 'zh-TW');
              setPaletteOpen(false);
            }}
          />
        )}
      </div>
    </LocaleContext.Provider>
  );
}

function CommandPalette({
  state,
  locale,
  onClose,
  onTab,
  onEmployee,
  onDepartment,
  onAction,
  dark,
  onToggleDark,
  onTheme,
  onSwitchLanguage,
}: {
  state: OfficeState;
  locale: Locale;
  onClose: () => void;
  onTab: (tab: Tab) => void;
  onEmployee: (employee: Employee) => void;
  onDepartment: (dept: Department) => void;
  onAction: (kind: 'new-task' | 'new-routine' | 'focus-task', taskId?: string) => void;
  dark: boolean;
  onToggleDark: () => void;
  onTheme: () => void;
  onSwitchLanguage: () => void;
}) {
  const t = useT();
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    inputRef.current?.focus();
  }, []);
  // Task search goes to the server so it covers the whole history
  // (including archived tasks), not just the pushed slice. Local
  // matches render instantly; server results merge in when they land.
  const [serverResult, setServerResult] = useState<{ query: string; tasks: Task[] }>({
    query: '',
    tasks: [],
  });
  useEffect(() => {
    const needle = query.trim();
    if (needle.length < 2) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      fetchTasksPage({ q: needle, limit: 8 })
        .then((page) => {
          if (!cancelled) setServerResult({ query: needle, tasks: page.tasks });
        })
        .catch(() => {
          /* local matches still show */
        });
    }, 200);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [query]);
  const q = query.trim().toLowerCase();
  const match = (text: string) => !q || text.toLowerCase().includes(q);
  const taskItems = (() => {
    const byId = new Map<string, Task>();
    for (const task of state.tasks) if (match(task.title)) byId.set(task.id, task);
    const serverTasks = serverResult.query === query.trim() ? serverResult.tasks : [];
    for (const task of serverTasks) if (!byId.has(task.id)) byId.set(task.id, task);
    return [...byId.values()].slice(0, 8);
  })();
  const items: { kind: string; label: string; detail: string; run: () => void }[] = [
    // Actions first: the palette is for doing, not only jumping.
    ...(
      [
        [t.newTask.replace(/^[+＋]\s*/, ''), () => onAction('new-task')],
        [t.newRoutine, () => onAction('new-routine')],
        [t.svcAddService.replace(/^[+＋]\s*/, ''), () => onTab('models')],
        [t.themeStudio, onTheme],
        [dark ? t.paletteLightMode : t.paletteDarkMode, onToggleDark],
        [t.paletteLanguage, onSwitchLanguage],
      ] as [string, () => void][]
    )
      .filter(([label]) => match(label))
      .map(([label, run]) => ({ kind: t.paletteAction, label, detail: '', run })),
    ...(
      [
        ['office', t.tabOffice],
        ['org', t.tabOrg],
        ['tasks', t.tabTasks],
        ['routines', t.tabRoutines],
        ['approvals', t.tabApprovals],
        ['models', t.tabModels],
        ['settings', t.tabSettings],
      ] as [Tab, string][]
    )
      .filter(([, label]) => match(label))
      .map(([key, label]) => ({ kind: t.palettePage, label, detail: '', run: () => onTab(key) })),
    ...state.employees
      .filter((e) => match(`${e.name} ${e.title}`))
      .map((e) => ({
        kind: t.paletteEmployee,
        label: e.name,
        detail: e.title,
        run: () => onEmployee(e),
      })),
    ...state.departments
      .filter((d) => match(d.name))
      .map((d) => ({
        kind: t.paletteDept,
        label: d.name,
        detail: `${d.floor}F`,
        run: () => onDepartment(d),
      })),
    ...taskItems.map((task) => ({
      kind: t.paletteTask,
      label: task.title,
      detail: taskLabel(t, task.status),
      run: () => onAction('focus-task', task.id),
    })),
    ...filterCatalog(SERVICES, query, 'all').map((def) => ({
      kind: t.paletteService,
      label: locale === 'zh-TW' && def.nameZh ? def.nameZh : def.name,
      detail: locale === 'zh-TW' ? def.descZh : def.descEn,
      run: () => onTab('models'),
    })),
  ].slice(0, 14);
  const runActive = () => items[Math.min(active, items.length - 1)]?.run();
  return (
    <div className="palette-overlay" onClick={onClose}>
      <div
        className="palette-card"
        role="dialog"
        aria-modal="true"
        aria-label={t.paletteOpen}
        onClick={(e) => e.stopPropagation()}
      >
        <input
          ref={inputRef}
          className="palette-input"
          value={query}
          placeholder={t.svcPalettePlaceholder}
          aria-label={t.svcPalettePlaceholder}
          onChange={(e) => {
            setQuery(e.target.value);
            setActive(0);
          }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.keyCode === 229) return;
            if (e.key === 'Escape') onClose();
            else if (e.key === 'ArrowDown') {
              e.preventDefault();
              setActive((a) => Math.min(a + 1, items.length - 1));
            } else if (e.key === 'ArrowUp') {
              e.preventDefault();
              setActive((a) => Math.max(a - 1, 0));
            } else if (e.key === 'Enter') runActive();
          }}
        />
        <div className="palette-list" role="listbox">
          {items.length === 0 && <p className="hint">{t.svcPaletteEmpty}</p>}
          {items.map((item, i) => (
            <button
              key={`${item.kind}-${item.label}-${i}`}
              type="button"
              role="option"
              aria-selected={i === active}
              className={i === active ? 'palette-item active' : 'palette-item'}
              onMouseEnter={() => setActive(i)}
              onClick={item.run}
            >
              <span className="palette-kind">{item.kind}</span>
              <strong>{item.label}</strong>
              <small>{item.detail}</small>
            </button>
          ))}
        </div>
      </div>
    </div>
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
          if (e.nativeEvent.isComposing || e.keyCode === 229) return;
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
          value={state.models.some((m) => m.id === employee.defaultModelId) ? employee.defaultModelId : ''}
          onChange={(e) =>
            void patchJson(`/api/employees/${employee.id}`, { defaultModelId: e.target.value }).then(
              onChanged,
            )
          }
        >
          {!state.models.some((m) => m.id === employee.defaultModelId) && (
            <option value="" disabled>
              {employee.defaultModelId}
            </option>
          )}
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

function TaskForm({
  state,
  onChanged,
  hideTitle,
  selectedEmployeeId,
}: {
  state: OfficeState;
  onChanged: () => Promise<void>;
  hideTitle?: boolean;
  /** Employee clicked/searched in the office: the form follows them. */
  selectedEmployeeId?: string | null;
}) {
  const t = useT();
  const [title, setTitle] = useState('');
  const [employeeId, setEmployeeId] = useState(state.employees[0]?.id ?? '');
  const [modelOverrideId, setModelOverrideId] = useState('');
  const [outward, setOutward] = useState(false);
  const [confidential, setConfidential] = useState(false);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  // Clicking an employee in the office must aim the form at them —
  // otherwise the task silently goes to whoever was first in the list.
  const [prevSelected, setPrevSelected] = useState(selectedEmployeeId);
  if (selectedEmployeeId !== prevSelected) {
    setPrevSelected(selectedEmployeeId);
    if (selectedEmployeeId && state.employees.some((e) => e.id === selectedEmployeeId)) {
      setEmployeeId(selectedEmployeeId);
    }
  }
  // Reconcile stale choices after deletions/imports instead of
  // submitting an id the server no longer knows.
  const effectiveEmployeeId = state.employees.some((e) => e.id === employeeId)
    ? employeeId
    : (state.employees[0]?.id ?? '');
  const effectiveModelOverrideId = state.models.some((m) => m.id === modelOverrideId) ? modelOverrideId : '';
  const submit = async () => {
    if (busy) return;
    if (!title.trim()) {
      setMessage(t.taskTitleRequired);
      return;
    }
    setBusy(true);
    try {
      await postJson('/api/tasks', {
        title,
        prompt: title,
        employeeId: effectiveEmployeeId,
        outward,
        confidential,
        modelOverrideId: effectiveModelOverrideId || null,
      });
      setTitle('');
      setMessage(outward ? t.dispatchedApproval : t.dispatched);
      await onChanged();
    } catch (err) {
      setMessage(String(err instanceof Error ? err.message : err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="card">
      {!hideTitle && <h3>{t.dispatch}</h3>}
      <input value={title} onChange={(e) => setTitle(e.target.value)} placeholder={t.taskPlaceholder} />
      <label>
        {t.employee}
        <select
          value={effectiveEmployeeId}
          title={state.employees.find((e) => e.id === effectiveEmployeeId)?.title}
          onChange={(e) => setEmployeeId(e.target.value)}
        >
          {state.employees.map((e) => (
            <option key={e.id} value={e.id}>
              {e.name} · {e.title}
            </option>
          ))}
        </select>
      </label>
      <details className="more-options">
        <summary>
          {t.moreOptions}
          {(outward || confidential || modelOverrideId) && <span className="badge">•</span>}
        </summary>
        <label>
          {t.modelOverride}
          <select value={effectiveModelOverrideId} onChange={(e) => setModelOverrideId(e.target.value)}>
            <option value="">{t.defaultModel}</option>
            {state.models.map((m) => (
              <option key={m.id} value={m.id}>
                {m.name}
                {m.internal ? ` (${t.internal})` : ''}
              </option>
            ))}
          </select>
        </label>
        <div className="chip-toggles">
          <button
            type="button"
            className={outward ? 'segment active' : 'segment'}
            aria-pressed={outward}
            onClick={() => setOutward(!outward)}
          >
            <Icon name="send" /> {t.outward}
          </button>
          <button
            type="button"
            className={confidential ? 'segment active' : 'segment'}
            aria-pressed={confidential}
            onClick={() => setConfidential(!confidential)}
          >
            <Icon name="lock" /> {t.confidential}
          </button>
        </div>
      </details>
      <button className="primary" disabled={busy} onClick={() => void submit()}>
        {t.dispatch}
      </button>
      {message && <p className="hint">{message}</p>}
    </div>
  );
}

// Focused person and their direct reports get roomy cards; the second
// level is slightly narrower so a wide team fits without shrinking text.
const ORG_NODE_W = 228;
const ORG_NODE_W_LEAF = 206;
// Tall enough for name + 2-line title + 2-line dept/model plus the
// collapse pill straddling the bottom edge without covering text.
const ORG_NODE_H = 136;
const ORG_H_GAP = 18;
const ORG_V_GAP = 42;
const orgNodeWidth = (depth: number) => (depth >= 2 ? ORG_NODE_W_LEAF : ORG_NODE_W);

interface OrgNodeLayout {
  id: string;
  employee: Employee | null; // null = boss root
  x: number;
  y: number;
  w: number;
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
  const [focusId, setFocusId] = useState<string>(BOSS_ID);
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

  const children = useMemo(() => buildOrgChildren(state.employees), [state.employees]);
  const effectiveFocus =
    focusId === BOSS_ID || state.employees.some((e) => e.id === focusId) ? focusId : BOSS_ID;
  const breadcrumb = useMemo(
    () => (effectiveFocus === BOSS_ID ? [BOSS_ID] : ancestorsOf(state.employees, children, effectiveFocus)),
    [state.employees, children, effectiveFocus],
  );
  const focusOn = useCallback((id: string) => {
    setFocusId(id);
    setCollapsed(new Set());
    fittedRef.current = false;
  }, []);

  const { nodes, edges, width, height } = useMemo(() => {
    const visible = focusedSubtreeIds(children, effectiveFocus, 2);
    const layout = new Map<string, OrgNodeLayout>();
    const edgeList: { from: string; to: string }[] = [];
    const depthTracker = { max: 0 };
    const place = (id: string, employee: Employee | null, left: number, depth: number): number => {
      depthTracker.max = Math.max(depthTracker.max, depth);
      const allKids = children.get(id) ?? [];
      const kids = collapsed.has(id) || depth >= 2 ? [] : allKids.filter((k) => visible.has(k.id));
      const nodeW = orgNodeWidth(depth);
      let subtreeWidth = nodeW;
      const childCenters: number[] = [];
      if (kids.length > 0) {
        let cursor = left;
        for (const kid of kids) {
          const w = place(kid.id, kid, cursor, depth + 1);
          const kidNode = layout.get(kid.id);
          if (kidNode) childCenters.push(kidNode.x + kidNode.w / 2);
          edgeList.push({ from: id, to: kid.id });
          cursor += w + ORG_H_GAP;
        }
        subtreeWidth = Math.max(nodeW, cursor - ORG_H_GAP - left);
      }
      const center =
        childCenters.length > 0
          ? (childCenters[0] + childCenters[childCenters.length - 1]) / 2
          : left + subtreeWidth / 2;
      layout.set(id, {
        id,
        employee,
        x: center - nodeW / 2,
        y: depth * (ORG_NODE_H + ORG_V_GAP),
        w: nodeW,
        childIds: allKids.map((c) => c.id),
        subtreeReports: reportCount(children, id),
      });
      return subtreeWidth;
    };
    const focusEmployee =
      effectiveFocus === BOSS_ID ? null : (state.employees.find((e) => e.id === effectiveFocus) ?? null);
    const totalWidth = place(effectiveFocus, focusEmployee, 0, 0);
    return {
      nodes: [...layout.values()],
      edges: edgeList,
      width: totalWidth,
      height: (depthTracker.max + 1) * ORG_NODE_H + depthTracker.max * ORG_V_GAP,
    };
  }, [state.employees, children, collapsed, effectiveFocus]);

  const nodeById = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes]);

  // Readable-first framing: never shrink cards below a legible size to
  // fit the whole subtree. On phones the focused node sits centered at
  // a readable scale and the rest is a swipe away (focus mode: one
  // node + two levels, pan to explore, tap to drill).
  const frameReadable = useCallback(() => {
    const vp = viewportRef.current;
    if (!vp) return;
    const fitScale = Math.min(
      1,
      (vp.clientWidth - 32) / Math.max(width, 1),
      (vp.clientHeight - 32) / Math.max(height, 1),
    );
    // Desktop floor is 0.75: at 0.52 a drilled-in wide team fit the
    // width but card text was unreadable and the lower third of the
    // viewport sat empty. Pan (already supported) beats shrinking.
    const minReadable = vp.clientWidth <= 760 ? 0.85 : 0.75;
    const scale = Math.max(Math.min(fitScale, 1), minReadable);
    const focusNode = nodes.find((n) => n.id === effectiveFocus);
    const focusCenter = focusNode ? focusNode.x + focusNode.w / 2 : width / 2;
    setTransform({
      scale,
      x: scale <= fitScale ? (vp.clientWidth - width * scale) / 2 : vp.clientWidth / 2 - focusCenter * scale,
      // Center vertically when the scaled tree is shorter than the
      // viewport instead of pinning it to the top over empty space.
      y: height * scale <= vp.clientHeight - 36 ? Math.max(18, (vp.clientHeight - height * scale) / 2) : 18,
    });
  }, [width, height, nodes, effectiveFocus]);

  const fit = frameReadable;

  useEffect(() => {
    if (!fittedRef.current && width > 0) {
      fittedRef.current = true;
      frameReadable();
    }
  }, [width, height, frameReadable]);

  // Rotating/resizing before the user pans or zooms re-frames the chart;
  // otherwise a desktop framing strands the focus off-screen on a phone.
  const interactedRef = useRef(false);
  useEffect(() => {
    interactedRef.current = false;
  }, [effectiveFocus]);
  useEffect(() => {
    const onResize = () => {
      if (!interactedRef.current) frameReadable();
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [frameReadable]);

  const zoomBy = (factor: number) => {
    interactedRef.current = true;
    const vp = viewportRef.current;
    if (!vp) return;
    setTransform((prev) => {
      const scale = Math.min(1.6, Math.max(vp.clientWidth <= 760 ? 0.6 : 0.3, prev.scale * factor));
      const cx = vp.clientWidth / 2;
      const cy = vp.clientHeight / 2;
      return {
        scale,
        x: cx - ((cx - prev.x) / prev.scale) * scale,
        y: cy - ((cy - prev.y) / prev.scale) * scale,
      };
    });
  };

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
    const first = state.employees.find((e) => matches.has(e.id));
    if (first) focusOn(first.id);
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
      <div className="org-breadcrumb" aria-label={t.orgChart}>
        {breadcrumb.map((id, i) => {
          const person = id === BOSS_ID ? null : state.employees.find((e) => e.id === id);
          const label = id === BOSS_ID ? t.boss : (person?.name ?? id);
          const isLast = i === breadcrumb.length - 1;
          return (
            <span key={id} className="crumb-wrap">
              {i > 0 && <span className="crumb-sep">›</span>}
              <button
                className={`crumb${isLast ? ' crumb-current' : ''}`}
                disabled={isLast}
                onClick={() => focusOn(id)}
              >
                {label}
              </button>
            </span>
          );
        })}
        <span className="toolbar-spacer" />
        {effectiveFocus !== BOSS_ID && (
          <>
            <button onClick={() => focusOn(breadcrumb[breadcrumb.length - 2] ?? BOSS_ID)}>
              {t.orgUpLevel}
            </button>
            <button onClick={() => focusOn(BOSS_ID)}>{t.orgBackToBoss}</button>
          </>
        )}
        <span className="hint org-focus-hint">{t.orgFocusHint}</span>
        <span className="hint org-mobile-hint">{t.orgMobileHint}</span>
        <input
          className="search-input"
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.keyCode === 229) return;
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
          if (drag.moved) {
            interactedRef.current = true;
            setTransform((prev) => ({ ...prev, x: drag.origX + dx, y: drag.origY + dy }));
          }
        }}
        onPointerUp={() => {
          // Keep `moved` readable by the click handler that fires next.
          setTimeout(() => {
            dragRef.current = null;
          }, 0);
        }}
        onWheel={(e) => {
          interactedRef.current = true;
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
              const x1 = from.x + from.w / 2;
              const y1 = from.y + ORG_NODE_H;
              const x2 = to.x + to.w / 2;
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
                  style={{ left: node.x, top: node.y, width: node.w, height: ORG_NODE_H }}
                >
                  <span className="org-avatar boss-avatar">{t.boss.slice(0, 1)}</span>
                  <div className="org-card-main">
                    <strong>{t.boss}</strong>
                    <span>{t.owner}</span>
                    <small>
                      {t.subtitle(
                        state.departments.length,
                        new Set(state.departments.map((d) => d.floor)).size,
                        state.employees.length,
                      )}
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
                  width: node.w,
                  height: ORG_NODE_H,
                  borderTopColor: dept?.color ?? 'var(--line)',
                }}
                role="button"
                tabIndex={0}
                title={`${employee.name} — ${employee.title} · ${dept?.name ?? '—'}${dept ? ` ${dept.floor}F` : ''} · ${modelName(employee.defaultModelId)}`}
                onClick={() => {
                  if (!dragRef.current?.moved) focusOn(employee.id);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    focusOn(employee.id);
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
                  {/* Department and model on separate lines: joined, a
                      long model name ("Internal model (OpenCode)") was
                      ellipsised away on leaf cards. */}
                  <small>
                    <span className="dept-dot" style={{ background: dept?.color ?? '#ccc' }} />
                    {dept?.name ?? '—'} {dept ? `${dept.floor}F` : ''}
                  </small>
                  <small>{modelName(employee.defaultModelId)}</small>
                </div>
                <button
                  className="seat-btn"
                  aria-label={t.orgGoToSeat}
                  title={t.orgGoToSeat}
                  onClick={(e) => {
                    e.stopPropagation();
                    onPick(employee);
                  }}
                  onPointerDown={(e) => e.stopPropagation()}
                >
                  <Icon name="seat" size={17} />
                </button>
                {node.subtreeReports > node.childIds.length && (
                  <span className="hidden-reports">
                    {t.orgHiddenReports(node.subtreeReports - node.childIds.length)}
                  </span>
                )}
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

/* ------------------------------------------------------------------ */
/* Designed panels: kanban tasks, routine cards, approval queue,       */
/* model catalog grid. No endless expanded-form scroll lists: compact  */
/* cards on the page, full forms in drawers.                           */
/* ------------------------------------------------------------------ */

function EmptyArt({ kind }: { kind: string }) {
  // Small illustrated scene per empty state — a desk, a plant, a sun —
  // instead of a lone emoji on a blank panel.
  return (
    <svg className="empty-art" viewBox="0 0 220 120" role="img" aria-hidden="true">
      <ellipse cx="110" cy="106" rx="86" ry="9" className="ea-ground" />
      <circle cx="182" cy="26" r="13" className="ea-sun" />
      <rect x="26" y="34" width="58" height="52" rx="6" className="ea-window" />
      <path d="M55 34v52M26 60h58" className="ea-window-bar" />
      <circle cx="41" cy="47" r="6" className="ea-sun" />
      <rect x="104" y="72" width="72" height="7" rx="3" className="ea-desk" />
      <path d="M112 79v24M168 79v24" className="ea-leg" />
      <rect x="122" y="48" width="36" height="25" rx="3" className="ea-screen" />
      <path d="M128 57h24M128 64h16" className="ea-line" />
      <circle cx="140" cy="40" r="9" className="ea-head" />
      <path d="M131 40a9 9 0 0 1 18 0Z" className="ea-hair" />
      <path d="M128 72c1-9 6-14 12-14s11 5 12 14Z" className="ea-shirt" />
      <path d="M52 106V88" className="ea-leg" />
      <path
        d="M52 92c0-8-6-13-14-13 0 8 6 13 14 13ZM52 88c0-8 6-13 14-13 0 8-6 13-14 13Z"
        className="ea-leaf"
      />
      {kind === 'party' && (
        <>
          <path d="M96 22l3 7M118 14l1 8M140 20l-3 7" className="ea-confetti" />
          <circle cx="106" cy="34" r="2.6" className="ea-dot-a" />
          <circle cx="130" cy="30" r="2.6" className="ea-dot-b" />
        </>
      )}
      {kind === 'telescope' && <path d="m158 30 22 14-6 8-20-12Z" className="ea-scope" />}
    </svg>
  );
}

function EmptyState({
  icon,
  title,
  body,
  action,
}: {
  icon: string;
  title: string;
  body: string;
  action?: ReactNode;
}) {
  return (
    <div className="empty-state">
      <EmptyArt kind={icon} />
      <h3>{title}</h3>
      <p>{body}</p>
      {action}
    </div>
  );
}

function Avatar({ employee, size = 30 }: { employee?: Employee; size?: number }) {
  if (!employee)
    return (
      <span className="avatar" style={{ width: size, height: size }}>
        ?
      </span>
    );
  return (
    <span
      className="avatar"
      style={{ width: size, height: size, background: employee.color }}
      title={employee.name}
    >
      {employee.name.slice(0, 1)}
      <span className={`dot avatar-status ${employee.status}`} />
    </span>
  );
}

function scheduleWords(t: Messages) {
  return {
    everyHour: t.schedEveryHour,
    everyHourAt: t.schedEveryHourAt,
    dailyAt: t.schedDailyAt,
    weekdaysAt: t.schedWeekdaysAt,
    weeklyAt: t.schedWeeklyAt,
    timesDaily: t.schedTimesDaily,
    custom: t.schedCustom,
    dayNames: t.dayNames,
  };
}

const TASK_COLUMNS: {
  key: string;
  statuses: Task['status'][];
  label: (t: Messages) => string;
  icon: string;
}[] = [
  { key: 'queued', statuses: ['queued'], label: (t) => t.colQueued, icon: 'clock' },
  { key: 'running', statuses: ['running'], label: (t) => t.colRunning, icon: 'gear' },
  { key: 'awaiting', statuses: ['awaiting_approval'], label: (t) => t.colAwaiting, icon: 'hand' },
  { key: 'check', statuses: ['needs_verification'], label: (t) => t.colNeedsCheck, icon: 'search' },
  { key: 'done', statuses: ['done'], label: (t) => t.colDone, icon: 'check' },
  {
    key: 'failed',
    statuses: ['failed', 'rejected', 'closed', 'interrupted'],
    label: (t) => t.colFailed,
    icon: 'alert',
  },
];

/** Merge on-demand history pages with the pushed slice; pushed wins. */
function mergeTasks(base: Task[], fresher: Task[]): Task[] {
  const byId = new Map(base.map((task) => [task.id, task]));
  for (const task of fresher) {
    const existing = byId.get(task.id);
    // A full-text copy fetched for the detail view must not be
    // overwritten by the pushed preview of the same finished task.
    if (existing && !existing.historyTruncated && task.historyTruncated) continue;
    byId.set(task.id, task);
  }
  return [...byId.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 1000);
}

function TasksPanel({
  state,
  modelName,
  onChanged,
  panelAction,
}: {
  state: OfficeState;
  modelName: (id: string | null) => string;
  onChanged: () => Promise<void>;
  panelAction?: { kind: string; taskId?: string; nonce: number } | null;
}) {
  const t = useT();
  const [query, setQuery] = useState('');
  const [employeeId, setEmployeeId] = useState('all');
  const [composing, setComposing] = useState(false);
  const [detailId, setDetailId] = useState<string | null>(null);
  // The pushed state carries active work plus the newest finished
  // slice; older tasks arrive on demand (search / Show more) and are
  // merged in here. Counts come from the server totals, never from
  // the length of the slice on screen.
  const [extraTasks, setExtraTasks] = useState<Task[]>([]);
  const [searchIds, setSearchIds] = useState<Set<string>>(new Set());
  const [searchCounts, setSearchCounts] = useState<Record<string, number> | null>(null);
  const [searchTotal, setSearchTotal] = useState<number | null>(null);
  const [visibleLimit, setVisibleLimit] = useState<Record<string, number>>({});
  const [loadingMore, setLoadingMore] = useState<string | null>(null);
  const filtering = query.trim() !== '' || employeeId !== 'all';
  useEffect(() => {
    // Stale search counts are ignored while not filtering (see
    // columnTotal and the board note), so nothing to reset here.
    if (!filtering) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      fetchTasksPage({
        q: query.trim() || undefined,
        employeeId: employeeId === 'all' ? undefined : employeeId,
        limit: 100,
      })
        .then((page) => {
          if (cancelled) return;
          setExtraTasks((prev) => mergeTasks(prev, page.tasks));
          setSearchIds(new Set(page.tasks.map((task) => task.id)));
          setSearchCounts(page.counts);
          setSearchTotal(page.total);
        })
        .catch(() => {
          /* keep showing what is already loaded; counts stay local */
        });
    }, 250);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [filtering, query, employeeId]);
  // Command-palette actions: open the composer, or open one task's
  // detail (fetching it first when it lives only in the archive).
  const [handledNonce, setHandledNonce] = useState(0);
  if (panelAction && panelAction.nonce !== handledNonce) {
    setHandledNonce(panelAction.nonce);
    if (panelAction.kind === 'new-task') setComposing(true);
    if (panelAction.kind === 'focus-task' && panelAction.taskId) setDetailId(panelAction.taskId);
  }
  useEffect(() => {
    if (panelAction?.kind !== 'focus-task' || !panelAction.taskId) return;
    let cancelled = false;
    fetchTask(panelAction.taskId)
      .then((full) => {
        if (!cancelled) setExtraTasks((prev) => mergeTasks(prev, [full]));
      })
      .catch(() => {
        /* detail drawer stays empty rather than showing a wrong task */
      });
    return () => {
      cancelled = true;
    };
  }, [panelAction]);
  const allTasks = useMemo(() => mergeTasks(extraTasks, state.tasks), [extraTasks, state.tasks]);
  const detail = allTasks.find((x) => x.id === detailId) ?? null;
  // A finished task in the push is a text preview; fetch the full
  // text before the detail drawer presents it as the real thing.
  useEffect(() => {
    if (!detail?.historyTruncated) return;
    let cancelled = false;
    fetchTask(detail.id)
      .then((full) => {
        if (!cancelled) setExtraTasks((prev) => mergeTasks(prev, [full]));
      })
      .catch(() => {
        /* preview stays, labeled by its own truncation in the drawer */
      });
    return () => {
      cancelled = true;
    };
  }, [detail?.id, detail?.historyTruncated]);
  const employeeById = useMemo(() => new Map(state.employees.map((e) => [e.id, e])), [state.employees]);
  const departmentById = useMemo(() => new Map(state.departments.map((d) => [d.id, d])), [state.departments]);
  // Local filtering is title + employee only; full-text matching over
  // the whole history happens on the server (debounced fetch above),
  // whose results merge into allTasks.
  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return allTasks.filter((task) => {
      if (employeeId !== 'all' && task.employeeId !== employeeId) return false;
      if (!needle) return true;
      if (searchIds.has(task.id)) return true;
      return `${task.title} ${employeeById.get(task.employeeId)?.name ?? ''}`.toLowerCase().includes(needle);
    });
  }, [allTasks, employeeId, query, employeeById, searchIds]);
  const columnTotal = (col: (typeof TASK_COLUMNS)[number]): number => {
    const counts = filtering ? searchCounts : state.history?.taskCounts;
    if (counts) return col.statuses.reduce((sum, s) => sum + (counts[s] ?? 0), 0);
    return filtered.filter((x) => col.statuses.includes(x.status)).length;
  };
  const showMore = async (col: (typeof TASK_COLUMNS)[number], shownCount: number) => {
    const loadedInColumn = filtered.filter((x) => col.statuses.includes(x.status)).length;
    setVisibleLimit((prev) => ({ ...prev, [col.key]: shownCount + 30 }));
    if (loadedInColumn > shownCount || loadingMore) return;
    setLoadingMore(col.key);
    try {
      const page = await fetchTasksPage({
        q: query.trim() || undefined,
        employeeId: employeeId === 'all' ? undefined : employeeId,
        statuses: col.statuses,
        offset: loadedInColumn,
        limit: 30,
      });
      setExtraTasks((prev) => mergeTasks(prev, page.tasks));
    } catch {
      /* the button stays; a retry is one click */
    } finally {
      setLoadingMore(null);
    }
  };
  return (
    <main className="panel board-panel">
      <div className="panel-head">
        <h2>{t.taskBoard}</h2>
        <span className="toolbar-spacer" />
        <input
          className="search-input"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={t.searchTasks}
        />
        <select value={employeeId} onChange={(e) => setEmployeeId(e.target.value)} aria-label={t.employee}>
          <option value="all">{t.allEmployees}</option>
          {state.employees.map((e) => (
            <option key={e.id} value={e.id}>
              {e.name}
            </option>
          ))}
        </select>
        <button className="primary" onClick={() => setComposing(true)}>
          {t.newTask}
        </button>
      </div>
      {(state.history?.tasksTotal ?? state.tasks.length) === 0 ? (
        <EmptyState
          icon="clipboard"
          title={t.emptyTasksTitle}
          body={t.emptyTasksBody}
          action={
            <button className="primary" onClick={() => setComposing(true)}>
              {t.newTask}
            </button>
          }
        />
      ) : (
        <>
          {filtering && searchTotal !== null && searchTotal > filtered.length && (
            <p className="board-note">{t.taskSearchNote(filtered.length, searchTotal)}</p>
          )}
          {!filtering && (state.history?.tasksTotal ?? 0) > state.tasks.length && (
            <p className="board-note">{t.olderTasksNote}</p>
          )}
          <div className="kanban">
            {TASK_COLUMNS.map((col) => {
              const inColumn = filtered.filter((x) => col.statuses.includes(x.status));
              const tasks = inColumn.slice(0, visibleLimit[col.key] ?? 30);
              const total = columnTotal(col);
              return (
                <section key={col.key} className={`kanban-col col-${col.key}`}>
                  <header>
                    <Icon name={col.icon} /> {col.label(t)}
                    <span className="col-count">{total}</span>
                  </header>
                  <div className="kanban-cards">
                    {tasks.length === 0 && <p className="col-empty">{t.noTasksInColumn}</p>}
                    {tasks.map((task) => {
                      const employee = employeeById.get(task.employeeId);
                      const dept = departmentById.get(task.departmentId);
                      return (
                        <button
                          key={task.id}
                          className="task-card"
                          style={{ borderLeftColor: dept?.color ?? 'var(--line)' }}
                          onClick={() => setDetailId(task.id)}
                        >
                          <span className="task-card-title">{task.title}</span>
                          <span className="task-card-meta">
                            <Avatar employee={employee} size={20} /> {employee?.name ?? t.deletedEmployee}
                            {task.outward
                              ? ` · ${task.phase === 'draft' ? t.phaseDraft : t.phaseExecute}`
                              : ''}
                            {task.confidential ? (
                              <>
                                {' '}
                                · <Icon name="lock" size={12} />
                              </>
                            ) : (
                              ''
                            )}
                            {task.resultIsMock || task.draftIsMock ? (
                              <>
                                {' '}
                                · <Icon name="mask" size={12} />
                              </>
                            ) : (
                              ''
                            )}
                          </span>
                          <span className="task-card-meta dim">
                            {modelName(task.modelUsedId ?? task.modelOverrideId)} ·{' '}
                            {new Date(task.updatedAt).toLocaleString()}
                          </span>
                        </button>
                      );
                    })}
                    {total > tasks.length && (
                      <button
                        className="show-more"
                        disabled={loadingMore === col.key}
                        onClick={() => void showMore(col, tasks.length)}
                      >
                        {t.showMoreTasks(tasks.length, total)}
                      </button>
                    )}
                  </div>
                </section>
              );
            })}
          </div>
        </>
      )}
      {composing && (
        <Drawer title={t.dispatch} onClose={() => setComposing(false)}>
          <TaskForm
            hideTitle
            state={state}
            onChanged={async () => {
              await onChanged();
              setComposing(false);
            }}
          />
        </Drawer>
      )}
      {detail && (
        <Drawer title={t.taskDetail} onClose={() => setDetailId(null)}>
          <TaskDetail state={state} task={detail} modelName={modelName} onChanged={onChanged} />
        </Drawer>
      )}
    </main>
  );
}

function TaskDetail({
  state,
  task,
  modelName,
  onChanged,
}: {
  state: OfficeState;
  task: Task;
  modelName: (id: string | null) => string;
  onChanged: () => Promise<void>;
}) {
  const t = useT();
  const employee = state.employees.find((e) => e.id === task.employeeId);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState('');
  const act = async (fn: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(true);
    setActionError('');
    try {
      await fn();
      await onChanged();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : t.wizErrorGeneric);
    } finally {
      setBusy(false);
    }
  };
  const canCancel = task.status === 'queued' || task.status === 'awaiting_approval';
  const canRedispatch =
    ['failed', 'interrupted', 'rejected', 'closed'].includes(task.status) && !task.executeAttempted;
  return (
    <div className="drawer-body detail-body">
      <div className="row">
        <h3>{task.title}</h3>
        <span className={`pill ${task.status}`}>{taskLabel(t, task.status)}</span>
      </div>
      <p className="task-card-meta">
        <Avatar employee={employee} size={22} /> {employee?.name ?? t.deletedEmployee} ·{' '}
        {modelName(task.modelUsedId ?? task.modelOverrideId)}
        {task.outward ? ` · ${task.phase === 'draft' ? t.phaseDraft : t.phaseExecute}` : ''}
        {task.source === 'routine' ? ` · ${t.routineDispatch}` : ''}
        {task.confidential ? ` · ${t.confidentialTag}` : ''}
        {task.resultIsMock || task.draftIsMock ? ` · ${t.mockTag}` : ''}
      </p>
      <p className="hint">{task.prompt}</p>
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
      {(canCancel || canRedispatch) && (
        <div className="actions">
          {canCancel && (
            <button
              disabled={busy}
              onClick={() => void act(() => postJson(`/api/tasks/${task.id}/cancel`, {}))}
            >
              {t.cancelTask}
            </button>
          )}
          {canRedispatch && (
            <button
              className="primary"
              disabled={busy}
              onClick={() => void act(() => postJson(`/api/tasks/${task.id}/redispatch`, {}))}
            >
              {t.dispatchAgain}
            </button>
          )}
        </div>
      )}
      {task.error && <p className="error">{task.error}</p>}
      {actionError && (
        <p className="error" role="alert">
          {actionError}
        </p>
      )}
      {task.status === 'needs_verification' && task.outward && task.draft && (
        <div className="actions">
          <button
            className="primary"
            onClick={() => void postJson(`/api/tasks/${task.id}/verified-done`, {}).then(onChanged)}
          >
            {t.verifiedDone}
          </button>
          <button onClick={() => void postJson(`/api/tasks/${task.id}/retry-approval`, {}).then(onChanged)}>
            {t.approveAgain}
          </button>
          <button
            onClick={() => void postJson(`/api/tasks/${task.id}/close-without-doing`, {}).then(onChanged)}
          >
            {t.closeWithoutDoing}
          </button>
          <span className="hint">{t.approveAgainHint}</span>
        </div>
      )}
    </div>
  );
}

function RoutinesPanel({
  state,
  onChanged,
  panelAction,
}: {
  state: OfficeState;
  onChanged: () => Promise<void>;
  panelAction?: { kind: string; taskId?: string; nonce: number } | null;
}) {
  const t = useT();
  const [editing, setEditing] = useState<Routine | 'new' | null>(null);
  const [handledNonce, setHandledNonce] = useState(0);
  if (panelAction && panelAction.nonce !== handledNonce) {
    setHandledNonce(panelAction.nonce);
    if (panelAction.kind === 'new-routine') setEditing('new');
  }
  const [message, setMessage] = useState('');
  const [runningIds, setRunningIds] = useState<ReadonlySet<string>>(new Set());
  // Next runs come from the server (its time zone is when routines fire).
  const [scheduleInfo, setScheduleInfo] = useState<ScheduleInfo | null>(null);
  const routinesKey = state.routines
    .map((r) => `${r.id}:${r.cron}:${r.enabled}:${r.lastRunAt ?? ''}`)
    .join('|');
  useEffect(() => {
    let cancelled = false;
    fetchScheduleInfo()
      .then((info) => {
        if (!cancelled) setScheduleInfo(info);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [routinesKey]);
  const act = async (fn: () => Promise<unknown>) => {
    try {
      await fn();
      setMessage('');
      await onChanged();
    } catch (err) {
      setMessage(String(err instanceof Error ? err.message : err));
    }
  };
  // Run now locks while its request is in flight: a double-click must
  // not fire two runs (the server also refuses overlaps with a 409,
  // whose message lands in the banner above).
  const runNow = async (routine: Routine) => {
    if (runningIds.has(routine.id)) return;
    setRunningIds((prev) => new Set(prev).add(routine.id));
    try {
      await act(() => postJson(`/api/routines/${routine.id}/run`, {}));
    } finally {
      setRunningIds((prev) => {
        const next = new Set(prev);
        next.delete(routine.id);
        return next;
      });
    }
  };
  return (
    <main className="panel wide-panel">
      <div className="panel-head">
        <div>
          <h2>{t.routines}</h2>
          <p className="hint">{t.routinesHint}</p>
          {scheduleInfo && <p className="hint">{t.scheduleServerTz(scheduleInfo.timeZone)}</p>}
        </div>
        <span className="toolbar-spacer" />
        <button className="primary" onClick={() => setEditing('new')}>
          {t.addRoutine}
        </button>
      </div>
      {message && <p className="error banner">{message}</p>}
      {state.routines.length === 0 ? (
        <EmptyState
          icon="telescope"
          title={t.emptyRoutinesTitle}
          body={t.emptyRoutinesBody}
          action={
            <button className="primary" onClick={() => setEditing('new')}>
              {t.addRoutine}
            </button>
          }
        />
      ) : (
        <div className="card-grid">
          {state.routines.map((routine) => {
            const employee = state.employees.find((e) => e.id === routine.employeeId);
            const dept = state.departments.find((d) => d.id === employee?.departmentId);
            const nextIso = routine.enabled ? scheduleInfo?.nextRuns[routine.id] : null;
            const next = nextIso ? new Date(nextIso) : null;
            const lastTask = state.tasks.find((x) => x.routineId === routine.id);
            return (
              <article
                key={routine.id}
                className={`tile routine-tile${routine.enabled ? '' : ' tile-off'}`}
                style={{ borderTopColor: dept?.color ?? 'var(--line)' }}
              >
                <div className="row">
                  <h3>{routine.name}</h3>
                  <label className="switch" title={routine.enabled ? t.routineOn : t.routineOff}>
                    <input
                      type="checkbox"
                      checked={routine.enabled}
                      onChange={(e) =>
                        void act(() =>
                          postJson(`/api/routines/${routine.id}/toggle`, { enabled: e.target.checked }),
                        )
                      }
                    />
                    <span className="switch-track" />
                    <span className="switch-label">{routine.enabled ? t.routineOn : t.routineOff}</span>
                  </label>
                </div>
                <p className="schedule-line">
                  <Icon name="clock" size={13} /> {describeCron(routine.cron, scheduleWords(t))}
                </p>
                <p className="task-card-meta">
                  <Avatar employee={employee} size={22} /> {employee?.name ?? t.deletedEmployee}
                  {dept ? ` · ${dept.name}` : ''}
                  {routine.outward ? ` · ${t.outwardApproval}` : ''}
                </p>
                <p className="tile-desc">{routine.prompt}</p>
                <p className="tile-meta">
                  {routine.enabled && next
                    ? `${t.nextRun}: ${next.toLocaleString(undefined, scheduleInfo?.timeZone ? { timeZone: scheduleInfo.timeZone } : undefined)}`
                    : `${t.nextRun}: —`}
                  {' · '}
                  {routine.lastRunAt
                    ? `${t.lastRun}: ${new Date(routine.lastRunAt).toLocaleString()}`
                    : t.neverRun}
                  {lastTask ? ` · ${t.lastResult}: ${taskLabel(t, lastTask.status)}` : ''}
                </p>
                {(routine.missedCount ?? 0) > 0 && routine.lastMissedAt && (
                  <p className="routine-missed" role="status">
                    {t.routineMissed(
                      routine.missedCount ?? 0,
                      new Date(routine.lastMissedAt).toLocaleString(),
                    )}
                  </p>
                )}
                <div className="tile-actions">
                  <button
                    title={routine.enabled ? undefined : t.runNowOffHint}
                    disabled={runningIds.has(routine.id)}
                    onClick={() => void runNow(routine)}
                  >
                    <Icon name="play" size={13} /> {t.runNow}
                  </button>
                  <button className="tile-edit" onClick={() => setEditing(routine)}>
                    {t.edit}
                  </button>
                </div>
              </article>
            );
          })}
        </div>
      )}
      {editing && (
        <Drawer title={editing === 'new' ? t.newRoutine : t.editRoutine} onClose={() => setEditing(null)}>
          <RoutineForm
            state={state}
            serverTimeZone={scheduleInfo?.timeZone}
            routine={editing === 'new' ? null : editing}
            onDone={async () => {
              setEditing(null);
              await onChanged();
            }}
          />
        </Drawer>
      )}
    </main>
  );
}

function RoutineForm({
  state,
  routine,
  serverTimeZone,
  onDone,
  onCancel,
}: {
  state: OfficeState;
  routine: Routine | null;
  serverTimeZone?: string;
  onDone: () => void;
  onCancel?: () => void;
}) {
  const t = useT();
  const [name, setName] = useState(routine?.name ?? '');
  const [employeeId, setEmployeeId] = useState(routine?.employeeId ?? state.employees[0]?.id ?? '');
  const [title, setTitle] = useState(routine?.title ?? '');
  const [prompt, setPrompt] = useState(routine?.prompt ?? '');
  const [picker, setPicker] = useState<SchedulePicker>(() => cronToPicker(routine?.cron ?? '0 9 * * 1-5'));
  const [outward, setOutward] = useState(routine?.outward ?? false);
  const [confidential, setConfidential] = useState(routine?.confidential ?? false);
  const [enabled, setEnabled] = useState(routine?.enabled ?? false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const cron = pickerToCron(picker);
  const save = async () => {
    if (busy) return;
    if (!isValidCron(cron) || !cronHasNextRun(cron)) {
      setError(t.schedNeverRuns);
      return;
    }
    setBusy(true);
    try {
      const payload = {
        name,
        employeeId,
        title: title || name,
        prompt,
        cron,
        outward,
        confidential,
        enabled,
      };
      if (routine) await patchJson(`/api/routines/${routine.id}`, payload);
      else await postJson('/api/routines', payload);
      onDone();
    } catch (err) {
      setError(String(err instanceof Error ? err.message : err));
      setBusy(false);
    }
  };
  const remove = async () => {
    if (!routine || busy) return;
    setBusy(true);
    try {
      await deleteJson(`/api/routines/${routine.id}`);
      onDone();
    } catch (err) {
      setError(String(err instanceof Error ? err.message : err));
      setBusy(false);
    }
  };
  const frequencies: { key: ScheduleFrequency; label: string }[] = [
    { key: 'hourly', label: t.freqHourly },
    { key: 'daily', label: t.freqDaily },
    { key: 'weekdays', label: t.freqWeekdays },
    { key: 'weekly', label: t.freqWeekly },
    { key: 'custom', label: t.freqCustom },
  ];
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
          {t.routineName}
          <input autoFocus value={name} onChange={(e) => setName(e.target.value)} />
        </label>
        <label>
          {t.routineRuns}
          <select value={employeeId} onChange={(e) => setEmployeeId(e.target.value)}>
            {state.employees.map((e) => (
              <option key={e.id} value={e.id}>
                {e.name} · {e.title}
              </option>
            ))}
          </select>
        </label>
        <fieldset className="schedule-picker">
          <legend>{t.scheduleWhen}</legend>
          <div className="chip-row" role="radiogroup" aria-label={t.scheduleWhen}>
            {frequencies.map((f) => (
              <button
                key={f.key}
                type="button"
                role="radio"
                aria-checked={picker.frequency === f.key}
                className={`chip${picker.frequency === f.key ? ' chip-active' : ''}`}
                onClick={() => setPicker({ ...picker, frequency: f.key })}
              >
                {f.label}
              </button>
            ))}
          </div>
          {picker.frequency === 'hourly' && (
            <label>
              {t.scheduleMinute}
              <input
                type="number"
                min={0}
                max={59}
                value={picker.minute}
                onChange={(e) => setPicker({ ...picker, minute: Number(e.target.value) })}
              />
            </label>
          )}
          {(picker.frequency === 'daily' ||
            picker.frequency === 'weekdays' ||
            picker.frequency === 'weekly') && (
            <label>
              {t.scheduleTime}
              <input
                type="time"
                value={picker.time}
                onChange={(e) => setPicker({ ...picker, time: e.target.value || '09:00' })}
              />
            </label>
          )}
          {picker.frequency === 'weekly' && (
            <div className="chip-row" aria-label={t.freqWeekly}>
              {t.dayNames.map((day, i) => (
                <button
                  key={day}
                  type="button"
                  aria-pressed={picker.weekdays.includes(i)}
                  className={`chip chip-day${picker.weekdays.includes(i) ? ' chip-active' : ''}`}
                  onClick={() =>
                    setPicker({
                      ...picker,
                      weekdays: picker.weekdays.includes(i)
                        ? picker.weekdays.filter((d) => d !== i)
                        : [...picker.weekdays, i],
                    })
                  }
                >
                  {day}
                </button>
              ))}
            </div>
          )}
          <p className="schedule-preview">
            <Icon name="clock" size={13} /> {describeCron(cron, scheduleWords(t))}
            {serverTimeZone ? ` · ${t.scheduleServerTz(serverTimeZone)}` : ''}
          </p>
          <details className="advanced-inline">
            <summary>{t.advancedCron}</summary>
            <input
              value={picker.frequency === 'custom' ? picker.cron : cron}
              onChange={(e) => setPicker({ ...cronToPicker(e.target.value), cron: e.target.value })}
              aria-label={t.advancedCron}
            />
          </details>
        </fieldset>
        <label>
          {t.routineTaskTitle}
          <input value={title} onChange={(e) => setTitle(e.target.value)} placeholder={name} />
        </label>
        <label>
          {t.routinePrompt}
          <textarea rows={3} value={prompt} onChange={(e) => setPrompt(e.target.value)} />
        </label>
        <label className="check">
          <input type="checkbox" checked={outward} onChange={(e) => setOutward(e.target.checked)} />{' '}
          {t.outward}
        </label>
        <label className="check">
          <input type="checkbox" checked={confidential} onChange={(e) => setConfidential(e.target.checked)} />{' '}
          {t.confidential}
        </label>
        <label className="check">
          <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />{' '}
          {t.routineOn}
        </label>
      </div>
      {routine && confirmingDelete && (
        <div
          className="confirm-danger"
          role="alertdialog"
          aria-label={t.deleteRoutineConfirmTitle(routine.name)}
        >
          <h4>{t.deleteRoutineConfirmTitle(routine.name)}</h4>
          <p>{t.deleteRoutineConfirmBody}</p>
          <div className="confirm-actions">
            <button type="button" disabled={busy} onClick={() => setConfirmingDelete(false)}>
              {t.keepIt}
            </button>
            <button type="button" className="danger-solid" disabled={busy} onClick={() => void remove()}>
              {t.confirmDelete}
            </button>
          </div>
        </div>
      )}
      <div className="drawer-foot">
        {routine && !confirmingDelete && (
          <button type="button" className="danger" disabled={busy} onClick={() => setConfirmingDelete(true)}>
            {t.deleteRoutine}
          </button>
        )}
        <span className="toolbar-spacer" />
        <button type="button" disabled={busy} onClick={onCancel}>
          {t.cancel}
        </button>
        <button type="submit" className="primary" disabled={!name.trim() || busy}>
          {t.save}
        </button>
      </div>
    </form>
  );
}

function ApprovalsPanel({
  state,
  modelName,
  onChanged,
  demoMode,
  hasRealService,
  draftCapableAdapters,
  onTurnOffDemo,
  onOpenServices,
}: {
  state: OfficeState;
  modelName: (id: string | null) => string;
  onChanged: () => Promise<void>;
  demoMode: boolean;
  hasRealService: boolean;
  draftCapableAdapters: string[];
  onTurnOffDemo: () => void;
  onOpenServices: () => void;
}) {
  const t = useT();
  const [detailId, setDetailId] = useState<string | null>(null);
  const pending = state.approvals.filter((a) => a.status === 'pending');
  const needsCheck = state.tasks.filter((x) => x.status === 'needs_verification' && x.outward && x.draft);
  const detail = state.tasks.find((x) => x.id === detailId) ?? null;
  const [busyId, setBusyId] = useState<string | null>(null);
  // Long drafts render as a preview so one huge draft cannot freeze
  // the queue; approving one requires opening the full text first,
  // so approval still covers exactly what was read.
  // Keyed by the draft's content, not just the task: a re-drafted
  // long draft is new text the boss has not read, so the gate must
  // re-arm instead of inheriting the previous draft's viewing.
  const [viewedDraftKeys, setViewedDraftKeys] = useState<Set<string>>(new Set());
  const draftKey = (task: Task) => {
    const draft = task.draft ?? '';
    let hash = 2166136261;
    for (let i = 0; i < draft.length; i++) {
      hash ^= draft.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    return `${task.id}:${draft.length}:${hash >>> 0}`;
  };
  const longDraftUnviewed = (task: Task) =>
    Boolean(task.draft && task.draft.length > 4000 && !viewedDraftKeys.has(draftKey(task)));
  const [visibleApprovals, setVisibleApprovals] = useState(30);
  const [visibleNeedsCheck, setVisibleNeedsCheck] = useState(30);
  const openDetail = (task: Task) => {
    setViewedDraftKeys((prev) => new Set(prev).add(draftKey(task)));
    setDetailId(task.id);
  };
  const [actionError, setActionError] = useState('');
  // Busy lock + visible error: a double-click must not fire twice, and a
  // refused decision (e.g. the draft changed) must say so, not vanish.
  const act = async (id: string, fn: () => Promise<unknown>) => {
    if (busyId) return;
    setBusyId(id);
    setActionError('');
    try {
      await fn();
      await onChanged();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : t.wizErrorGeneric);
      await onChanged();
    } finally {
      setBusyId(null);
    }
  };
  const approvalCard = (approval: Approval) => {
    const task = state.tasks.find((x) => x.id === approval.taskId);
    if (!task) return null;
    const employee = state.employees.find((e) => e.id === task.employeeId);
    const dept = state.departments.find((d) => d.id === task.departmentId);
    // #62: "Approve — write a real draft first" is only honest when a
    // real draft will actually be written. In demo mode, or when
    // every brain this employee can use is mock / draft-blocked,
    // approving just bounces back — offer the fix instead.
    let mockFix: { label: string; onClick: () => void } | null = null;
    if (task.draftIsMock) {
      if (demoMode) {
        mockFix = hasRealService
          ? { label: t.demoBannerTurnOff, onClick: onTurnOffDemo }
          : { label: t.approveMockAddService, onClick: onOpenServices };
      } else if (employee) {
        const candidateIds = task.modelOverrideId
          ? [task.modelOverrideId]
          : [employee.defaultModelId, ...employee.fallbackModelIds];
        const candidates = candidateIds
          .map((id) => state.models.find((m) => m.id === id))
          .filter((m): m is ModelConfig => Boolean(m))
          .filter((m) => employee.allowedModelIds.includes(m.id))
          .filter((m) => !dept?.confidentialOnlyInternal || m.internal);
        const canDraftReal = candidates.some(
          (m) => m.adapter !== 'mock' && draftCapableAdapters.includes(m.adapter),
        );
        if (!canDraftReal) {
          const hasBlockedToolRuntime = candidates.some(
            (m) => m.adapter !== 'mock' && m.adapter !== 'openai-compatible',
          );
          mockFix = {
            label: hasBlockedToolRuntime ? t.approveMockBlocked : t.approveMockAddService,
            onClick: onOpenServices,
          };
        }
      }
    }
    return (
      <article key={approval.id} className="tile approval-tile" style={{ borderTopColor: dept?.color }}>
        <div className="row">
          <h3>{task.title}</h3>
          {task.draftIsMock && <span className="pill failed">{t.mockTag}</span>}
        </div>
        <p className="task-card-meta">
          <Avatar employee={employee} size={22} /> {t.draftBy}：{employee?.name ?? t.deletedEmployee} ·{' '}
          {modelName(task.draftModelUsedId)}
        </p>
        {task.error && <p className="error">{task.error}</p>}
        <p className="draft-preview">
          {task.draft ? task.draft.slice(0, 4000) : `${t.taskRunning}…`}
          {task.draft && task.draft.length > 4000 ? `\n… ${t.longDraftNote}` : ''}
        </p>
        <div className="tile-actions">
          {mockFix ? (
            // #62: no real draft can be written right now, so the
            // button leads to the fix instead of promising one.
            <button className="primary" onClick={mockFix.onClick}>
              {mockFix.label}
            </button>
          ) : (
            <button
              className="primary"
              disabled={!task.draft || busyId === approval.id || longDraftUnviewed(task)}
              title={longDraftUnviewed(task) ? t.longDraftNote : undefined}
              onClick={() =>
                void act(approval.id, () =>
                  postJson(`/api/tasks/${task.id}/approve`, { approvalId: approval.id }),
                )
              }
            >
              {task.draftIsMock ? t.approveMockDraft : t.approveDraft}
            </button>
          )}
          <button
            disabled={busyId === approval.id}
            onClick={() =>
              void act(approval.id, () =>
                postJson(`/api/tasks/${task.id}/reject`, { approvalId: approval.id }),
              )
            }
          >
            {t.reject}
          </button>
          <button className="link" onClick={() => openDetail(task)}>
            {t.viewDraft}
          </button>
        </div>
      </article>
    );
  };
  return (
    <main className="panel wide-panel">
      <div className="panel-head">
        <div>
          <h2>{t.approvalQueue}</h2>
          <p className="hint">{t.approvalHint}</p>
          {actionError && (
            <p className="error" role="alert">
              {actionError}
            </p>
          )}
        </div>
      </div>
      {pending.length === 0 && needsCheck.length === 0 ? (
        <EmptyState icon="party" title={t.approvalsEmptyTitle} body={t.approvalsEmptyBody} />
      ) : (
        <>
          {pending.length > 0 && (
            <>
              <div className="card-grid">{pending.slice(0, visibleApprovals).map(approvalCard)}</div>
              {pending.length > visibleApprovals && (
                <button className="show-more" onClick={() => setVisibleApprovals((n) => n + 30)}>
                  {t.showMoreApprovals(visibleApprovals, pending.length)}
                </button>
              )}
            </>
          )}
          {needsCheck.length > 0 && (
            <>
              <h3 className="section-title">
                <Icon name="search" /> {t.needsVerificationQueue}
              </h3>
              <p className="hint">{t.approveAgainHint}</p>
              <div className="card-grid">
                {needsCheck.slice(0, visibleNeedsCheck).map((task) => (
                  <article key={task.id} className="tile approval-tile">
                    <div className="row">
                      <h3>{task.title}</h3>
                      <span className={`pill ${task.status}`}>{taskLabel(t, task.status)}</span>
                    </div>
                    {task.error && <p className="error">{task.error}</p>}
                    <p className="draft-preview">
                      {task.draft?.slice(0, 4000)}
                      {task.draft && task.draft.length > 4000 ? `\n… ${t.longDraftNote}` : ''}
                    </p>
                    <div className="tile-actions">
                      <button
                        className="primary"
                        disabled={busyId === task.id}
                        onClick={() =>
                          void act(task.id, () => postJson(`/api/tasks/${task.id}/verified-done`, {}))
                        }
                      >
                        {t.verifiedDone}
                      </button>
                      <button
                        disabled={busyId === task.id || longDraftUnviewed(task)}
                        title={longDraftUnviewed(task) ? t.longDraftNote : undefined}
                        onClick={() =>
                          void act(task.id, () => postJson(`/api/tasks/${task.id}/retry-approval`, {}))
                        }
                      >
                        {t.approveAgain}
                      </button>
                      <button
                        disabled={busyId === task.id}
                        onClick={() =>
                          void act(task.id, () => postJson(`/api/tasks/${task.id}/close-without-doing`, {}))
                        }
                      >
                        {t.closeWithoutDoing}
                      </button>
                      <button className="link" onClick={() => openDetail(task)}>
                        {t.viewDraft}
                      </button>
                    </div>
                  </article>
                ))}
              </div>
              {needsCheck.length > visibleNeedsCheck && (
                <button className="show-more" onClick={() => setVisibleNeedsCheck((n) => n + 30)}>
                  {t.showMoreApprovals(visibleNeedsCheck, needsCheck.length)}
                </button>
              )}
            </>
          )}
        </>
      )}
      <details className="advanced">
        <summary>{t.recentLog}</summary>
        <ul className="audit">
          {state.audit.slice(0, 30).map((entry) => (
            <li key={entry.id}>
              <small>{new Date(entry.at).toLocaleString()}</small> {entry.detail}
            </li>
          ))}
        </ul>
      </details>
      {detail && (
        <Drawer title={t.taskDetail} onClose={() => setDetailId(null)}>
          <TaskDetail state={state} task={detail} modelName={modelName} onChanged={onChanged} />
        </Drawer>
      )}
    </main>
  );
}

const ADAPTERS: AdapterKind[] = [
  'mock',
  'claude-code',
  'cursor',
  'antigravity',
  'gemini',
  'opencode',
  'openai-compatible',
];

function modelConfigured(model: ModelConfig): boolean {
  if (model.adapter === 'mock') return true;
  if (model.internal && !model.model.trim()) return false;
  if (model.adapter === 'openai-compatible' && (!model.model.trim() || !(model.endpoint ?? '').trim()))
    return false;
  return true;
}

function ModelsPanel({ state, onChanged }: { state: OfficeState; onChanged: () => Promise<void> }) {
  const t = useT();
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<'all' | 'internal' | 'external' | 'unconfigured'>('all');
  const [editing, setEditing] = useState<ModelConfig | 'new' | null>(null);
  const usedBy = (id: string) => state.employees.filter((e) => e.defaultModelId === id).length;
  const models = state.models.filter((model) => {
    if (filter === 'internal' && !model.internal) return false;
    if (filter === 'external' && model.internal) return false;
    if (filter === 'unconfigured' && modelConfigured(model)) return false;
    if (!query.trim()) return true;
    return `${model.name} ${model.adapter} ${model.model}`.toLowerCase().includes(query.trim().toLowerCase());
  });
  const filters: { key: typeof filter; label: string }[] = [
    { key: 'all', label: t.filterAll },
    { key: 'internal', label: t.filterInternal },
    { key: 'external', label: t.filterExternal },
    { key: 'unconfigured', label: t.filterUnconfigured },
  ];
  return (
    <section className="models-panel">
      <div className="panel-head">
        <div>
          <h3>{t.modelCatalog}</h3>
          <p className="hint">{t.modelHint}</p>
        </div>
        <span className="toolbar-spacer" />
        <input
          className="search-input"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={t.searchModels}
        />
        <button className="primary" onClick={() => setEditing('new')}>
          {t.addModel}
        </button>
      </div>
      <div className="chip-row" role="radiogroup" aria-label={t.modelCatalog}>
        {filters.map((f) => (
          <button
            key={f.key}
            role="radio"
            aria-checked={filter === f.key}
            className={`chip${filter === f.key ? ' chip-active' : ''}`}
            onClick={() => setFilter(f.key)}
          >
            {f.label}
          </button>
        ))}
      </div>
      {models.length === 0 ? (
        <EmptyState icon="brain" title={t.emptyModelsTitle} body={t.emptyModelsBody} />
      ) : (
        <div className="card-grid">
          {models.map((model) => {
            const configured = modelConfigured(model);
            return (
              <article key={model.id} className="tile model-tile">
                <div className="row">
                  <h3>{model.name}</h3>
                  <span className={`pill ${configured ? 'done' : 'failed'}`}>
                    {configured ? (
                      <>
                        <Icon name="check" size={13} /> {t.modelConfigured}
                      </>
                    ) : (
                      <>
                        <Icon name="alert" size={13} /> {t.modelNeedsSetup}
                      </>
                    )}
                  </span>
                </div>
                <p className="tile-meta">
                  <span className="runtime-badge">{model.adapter}</span>
                  {model.internal ? (
                    <>
                      {' '}
                      <Icon name="home" size={13} /> {t.filterInternal}
                    </>
                  ) : (
                    <>
                      {' '}
                      <Icon name="cloud" size={13} /> {t.filterExternal}
                    </>
                  )}
                  {model.model ? ` · ${model.model}` : ''}
                </p>
                {!configured && <p className="error">{t.internalUnconfigured}</p>}
                <p className="tile-meta">{t.modelUsedBy(usedBy(model.id))}</p>
                <div className="tile-actions">
                  <button className="tile-edit" onClick={() => setEditing(model)}>
                    {t.edit}
                  </button>
                </div>
              </article>
            );
          })}
        </div>
      )}
      {editing && (
        <Drawer title={editing === 'new' ? t.newModel : t.editModel} onClose={() => setEditing(null)}>
          <ModelForm
            model={editing === 'new' ? null : editing}
            onDone={async () => {
              setEditing(null);
              await onChanged();
            }}
          />
        </Drawer>
      )}
    </section>
  );
}

function ModelForm({
  model,
  onDone,
  onCancel,
}: {
  model: ModelConfig | null;
  onDone: () => void;
  onCancel?: () => void;
}) {
  const t = useT();
  const [name, setName] = useState(model?.name ?? '');
  const [adapter, setAdapter] = useState<AdapterKind>(model?.adapter ?? 'openai-compatible');
  const [modelName, setModelName] = useState(model?.model ?? '');
  const [internal, setInternal] = useState(model?.internal ?? false);
  const [endpoint, setEndpoint] = useState(model?.endpoint ?? '');
  const [apiKeyEnv, setApiKeyEnv] = useState(model?.apiKeyEnv ?? '');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  // A connected API service's brain carries an AQ_SVC_* sentinel, not a
  // real env var: its key lives on the AI service page. Showing the
  // sentinel in an editable field invited breaking (or being refused
  // for keeping) it, so the field is replaced with a note and the
  // value is not sent back on save.
  const keyManaged = Boolean(model && serviceIdFromSentinel(model.apiKeyEnv));
  const save = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const payload = {
        name,
        adapter,
        model: modelName,
        internal,
        endpoint,
        apiKeyEnv: keyManaged ? undefined : apiKeyEnv || undefined,
      };
      if (model) await patchJson(`/api/models/${model.id}`, payload);
      else await postJson('/api/models', payload);
      onDone();
    } catch (err) {
      setError(String(err instanceof Error ? err.message : err));
      setBusy(false);
    }
  };
  const remove = async () => {
    if (!model || busy) return;
    setBusy(true);
    try {
      await deleteJson(`/api/models/${model.id}`);
      onDone();
    } catch (err) {
      setError(String(err instanceof Error ? err.message : err));
      setBusy(false);
    }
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
          {t.modelDisplayName}
          <input autoFocus value={name} onChange={(e) => setName(e.target.value)} />
        </label>
        <label>
          {t.modelRuntime}
          <select value={adapter} onChange={(e) => setAdapter(e.target.value as AdapterKind)}>
            {ADAPTERS.map((a) => (
              <option key={a} value={a}>
                {a}
              </option>
            ))}
          </select>
        </label>
        <label>
          {t.modelName}
          <input
            value={modelName}
            onChange={(e) => setModelName(e.target.value)}
            placeholder={t.modelNamePlaceholder}
          />
        </label>
        {adapter === 'openai-compatible' && (
          <>
            <label>
              {t.endpoint}
              <input
                value={endpoint}
                onChange={(e) => setEndpoint(e.target.value)}
                placeholder="http://localhost:11434/v1"
              />
            </label>
            {keyManaged ? (
              <p className="hint">{t.modelKeyManaged}</p>
            ) : (
              <label>
                {t.keyEnv}
                <input
                  value={apiKeyEnv}
                  onChange={(e) => setApiKeyEnv(e.target.value)}
                  placeholder="INTERNAL_MODEL_API_KEY"
                />
              </label>
            )}
          </>
        )}
        <label className="check">
          <input type="checkbox" checked={internal} onChange={(e) => setInternal(e.target.checked)} />{' '}
          {t.modelInternal}
        </label>
        {internal && adapter !== 'mock' && !modelName.trim() && (
          <p className="error">{t.internalUnconfigured}</p>
        )}
      </div>
      {model && confirmingDelete && (
        <div className="confirm-danger" role="alertdialog" aria-label={t.deleteModelConfirmTitle(model.name)}>
          <h4>{t.deleteModelConfirmTitle(model.name)}</h4>
          <p>{t.deleteModelConfirmBody}</p>
          <div className="confirm-actions">
            <button type="button" disabled={busy} onClick={() => setConfirmingDelete(false)}>
              {t.keepIt}
            </button>
            <button type="button" className="danger-solid" disabled={busy} onClick={() => void remove()}>
              {t.confirmDelete}
            </button>
          </div>
        </div>
      )}
      <div className="drawer-foot">
        {model && !confirmingDelete && (
          <button type="button" className="danger" disabled={busy} onClick={() => setConfirmingDelete(true)}>
            {t.deleteModel}
          </button>
        )}
        <span className="toolbar-spacer" />
        <button type="button" disabled={busy} onClick={onCancel}>
          {t.cancel}
        </button>
        <button type="submit" className="primary" disabled={!name.trim() || busy}>
          {t.save}
        </button>
      </div>
    </form>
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
    let parsed: { departments?: unknown[]; employees?: unknown[] };
    try {
      parsed = JSON.parse(text) as { departments?: unknown[]; employees?: unknown[] };
    } catch {
      setMessage({ text: t.importInvalidFile, error: true });
      return;
    }
    if (!Array.isArray(parsed.departments) || !Array.isArray(parsed.employees)) {
      setMessage({ text: t.importInvalidFile, error: true });
      return;
    }
    if (
      !window.confirm(
        t.importConfirm(
          parsed.departments.length,
          parsed.employees.length,
          state.departments.length,
          state.employees.length,
        ),
      )
    ) {
      return;
    }
    let note = t.imported;
    const ok = await run(async () => {
      const result = await postJson<{
        droppedRoutines?: string[];
        remappedModels?: { from: string; to: string }[];
        demotedInternalModels?: string[];
        adjustments?: string[];
        deadBrains?: string[];
      }>('/api/config/import', parsed);
      const notes = [t.imported];
      if (result.droppedRoutines?.length) {
        notes.push(t.importedDroppedRoutines(result.droppedRoutines.join(', ')));
      }
      for (const remap of result.remappedModels ?? []) {
        notes.push(t.importedRemappedModel(remap.from, remap.to));
      }
      if (result.demotedInternalModels?.length) {
        notes.push(t.importedDemotedInternal(result.demotedInternalModels.join(', ')));
      }
      if (result.adjustments?.length) {
        notes.push(t.importedAdjusted(result.adjustments.join('; ')));
      }
      if (result.deadBrains?.length) {
        notes.push(t.importedDeadBrains(result.deadBrains.join(', ')));
      }
      note = notes.join(' ');
      setConfigVersion((v) => v + 1);
    }, t.imported);
    if (ok && note !== t.imported) setMessage({ text: note, error: false });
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
    <main className="panel wide-panel settings-panel">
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
  // Portal to <body>: panels use backdrop-filter (glass), which makes
  // them the containing block for fixed descendants — a drawer rendered
  // inside a panel was confined to the panel's box and clipped.
  return createPortal(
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
    </div>,
    document.body,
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
  const [floor, setFloor] = useState<number | ''>(dept?.floor ?? Math.min(99, nextFloor));
  const floorValid = floor !== '' && Number.isInteger(floor) && floor >= 1 && floor <= 99;
  const [description, setDescription] = useState(dept?.description ?? '');
  const [confidential, setConfidential] = useState(dept?.confidentialOnlyInternal ?? false);
  const [busy, setBusy] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);

  const save = async () => {
    if (!name.trim() || busy || !floorValid) return;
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
          <input
            type="number"
            min={1}
            max={99}
            value={floor}
            onChange={(e) => setFloor(e.target.value === '' ? '' : Number(e.target.value))}
          />
          {!floorValid && <span className="hint svc-account-warn">{t.floorRangeHint}</span>}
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
      {dept && confirmingDelete && (
        <div className="confirm-danger" role="alertdialog" aria-label={t.deleteDeptConfirmTitle(dept.name)}>
          <h4>{t.deleteDeptConfirmTitle(dept.name)}</h4>
          <p>{t.deleteDeptConfirmBody(dept.name, members.length, members.map((m) => m.name).join(', '))}</p>
          <div className="confirm-actions">
            <button type="button" disabled={busy} onClick={() => setConfirmingDelete(false)}>
              {t.keepDept}
            </button>
            <button type="button" className="danger-solid" disabled={busy} onClick={() => void remove()}>
              {t.deleteDeptConfirmButton}
            </button>
          </div>
        </div>
      )}
      <div className="drawer-foot">
        {dept && !confirmingDelete && (
          <button type="button" className="danger" disabled={busy} onClick={() => setConfirmingDelete(true)}>
            {t.deleteDept}
          </button>
        )}
        <span className="toolbar-spacer" />
        <button type="button" disabled={busy} onClick={onCancel}>
          {t.cancel}
        </button>
        <button type="submit" className="primary" disabled={!name.trim() || busy || !floorValid}>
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
  const [defaultModelId, setDefaultModelId] = useState(() => {
    // Never start from a default brain that no longer exists (#50).
    const wanted = employee?.defaultModelId ?? state.defaultModelId ?? 'mock';
    if (state.models.some((m) => m.id === wanted)) return wanted;
    return state.models.find((m) => m.id === 'mock')?.id ?? state.models[0]?.id ?? wanted;
  });
  const { report: servicesReport, setReport: setServicesReport } = useServices();
  const brainGroups = groupBrains(state.models, servicesReport);
  const [modelName, setModelName] = useState(employee?.modelName ?? '');
  const [modelsRefreshing, setModelsRefreshing] = useState(false);
  const svcInfo = servicesReport?.services.find((svc) => svc.modelId === defaultModelId);
  const availableModels = svcInfo?.availableModels ?? [];
  // Subscription lineups change constantly: when this picker opens (or
  // the brain changes) and the cached list is past its TTL, re-probe the
  // account in the background. The Refresh button forces it any time.
  const autoRefreshedFor = useRef('');
  useEffect(() => {
    // #60: only an added service gets its model list probed.
    if (!svcInfo?.modelsSupported) return;
    if (!['verified', 'joined-unverified', 'test-failed'].includes(svcInfo.status)) return;
    // Server labels lists past the TTL stale; its TTL check also guards
    // this call, so opening the picker never re-probes more than needed.
    if (svcInfo.modelsUpdatedAt && !svcInfo.modelsStale && !svcInfo.modelsError) return;
    const key = `${svcInfo.id}:${svcInfo.modelsUpdatedAt ?? 'never'}`;
    if (autoRefreshedFor.current === key) return;
    autoRefreshedFor.current = key;
    setModelsRefreshing(true);
    refreshServiceModels(svcInfo.id)
      .then(setServicesReport)
      .catch(() => undefined)
      .finally(() => setModelsRefreshing(false));
  }, [svcInfo, setServicesReport]);
  const refreshModelsNow = async () => {
    if (!svcInfo?.modelsSupported || modelsRefreshing) return;
    setModelsRefreshing(true);
    try {
      setServicesReport(await refreshServiceModels(svcInfo.id, true));
    } catch {
      /* modelsError in the report carries the plain-language reason */
    } finally {
      setModelsRefreshing(false);
    }
  };
  const chosenModelMissing =
    modelName.trim() !== '' &&
    availableModels.length > 0 &&
    !availableModels.some((m) => m.id === modelName.trim());
  const brainOption = (m: ModelConfig) => (
    <option key={m.id} value={m.id}>
      {m.name}
      {m.internal ? ` (${t.internal})` : ''}
    </option>
  );
  const [workspace, setWorkspace] = useState(employee?.workspace ?? '');
  const [allowed, setAllowed] = useState<string[]>(
    employee?.allowedModelIds ?? state.models.map((m) => m.id),
  );
  const [fallback, setFallback] = useState<string[]>(employee?.fallbackModelIds ?? []);
  const [busy, setBusy] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  // Consequences named in the delete confirm, from live state: direct
  // reports move up to this employee's manager (or the boss), and
  // their enabled routines are turned off.
  const directReports = employee ? state.employees.filter((e) => e.managerId === employee.id).length : 0;
  const enabledRoutines = employee
    ? state.routines.filter((r) => r.employeeId === employee.id && r.enabled).length
    : 0;
  const managerName = employee?.managerId
    ? (state.employees.find((e) => e.id === employee.managerId)?.name ?? t.boss)
    : t.boss;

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
      modelName: modelName.trim(),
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
            <select
              value={defaultModelId}
              onChange={(e) => {
                setDefaultModelId(e.target.value);
                // A specific model belongs to one service (#58):
                // switching brains clears it instead of carrying e.g.
                // a Cursor model name onto Claude Code.
                setModelName('');
                // Choosing a default also allows it (#38).
                setAllowed((prev) => (prev.includes(e.target.value) ? prev : [...prev, e.target.value]));
              }}
            >
              {brainGroups.joined.length > 0 && (
                <optgroup label={t.brainConnectedGroup}>{brainGroups.joined.map(brainOption)}</optgroup>
              )}
              {brainGroups.other.length > 0 && (
                <optgroup label={t.brainOtherGroup}>{brainGroups.other.map(brainOption)}</optgroup>
              )}
              {brainGroups.demo.length > 0 && (
                <optgroup label={t.brainDemoGroup}>{brainGroups.demo.map(brainOption)}</optgroup>
              )}
            </select>
          </label>
          <label>
            {t.empModelName}
            {/* #59: always a text input — services with no model list
                (Claude Code, Gemini CLI) used to show a dropdown with
                only "Service default" while the hint said to type.
                A known list becomes datalist suggestions, never a
                cage: any name can still be typed. */}
            <input
              value={modelName}
              onChange={(e) => setModelName(e.target.value)}
              placeholder={t.empModelTypePlaceholder}
              aria-label={t.empModelName}
              list={availableModels.length > 0 ? 'emp-model-options' : undefined}
              autoComplete="off"
            />
            {availableModels.length > 0 && (
              <datalist id="emp-model-options">
                {availableModels.map((m) => (
                  <option key={m.id} value={m.id} label={m.label} />
                ))}
              </datalist>
            )}
            <span className="hint">{availableModels.length > 0 ? t.empModelNameHint : t.empModelNone}</span>
            {svcInfo?.modelsSupported && (
              <span className="hint svc-models-meta">
                {availableModels.length > 0 && <span>{t.svcModelsAvailable(availableModels.length)} </span>}
                {svcInfo.modelsUpdatedAt && (
                  <span>
                    {t.svcModelsUpdated(
                      new Date(svcInfo.modelsUpdatedAt).toLocaleTimeString([], {
                        hour: '2-digit',
                        minute: '2-digit',
                      }),
                    )}
                  </span>
                )}
                {svcInfo.modelsStale && <span className="svc-stale"> · {t.svcModelsStale}</span>}{' '}
                <button
                  type="button"
                  className="link"
                  disabled={modelsRefreshing}
                  onClick={() => void refreshModelsNow()}
                >
                  {modelsRefreshing ? t.svcModelsRefreshing : t.svcModelsRefresh}
                </button>
              </span>
            )}
            {svcInfo?.modelsError && <span className="hint svc-account-warn">{svcInfo.modelsError}</span>}
            {chosenModelMissing && (
              <span className="hint svc-account-warn">
                {t.empModelMissing(modelName.trim())}{' '}
                {suggestModelAlternatives(availableModels, modelName.trim()).length > 0 && (
                  <>
                    {t.empModelTryInstead}{' '}
                    {suggestModelAlternatives(availableModels, modelName.trim()).map((id) => (
                      <button key={id} type="button" className="link" onClick={() => setModelName(id)}>
                        {id}
                      </button>
                    ))}
                  </>
                )}
              </span>
            )}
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
        <fieldset>
          <legend>{t.allowedBrains}</legend>
          {(
            [
              [t.brainConnectedGroup, brainGroups.joined],
              [t.brainOtherGroup, brainGroups.other],
              [t.brainDemoGroup, brainGroups.demo],
            ] as [string, ModelConfig[]][]
          )
            .filter(([, models]) => models.length > 0)
            .map(([label, models]) => (
              <div key={label} className="brain-group">
                <p className="hint">{label}</p>
                <div className="check-grid">
                  {models.map((m) => (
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
              </div>
            ))}
        </fieldset>
        <fieldset>
          <legend>{t.fallbackChain}</legend>
          <div className="fallback-chain">
            <span className="chain-chip chain-main">
              {state.models.find((m) => m.id === defaultModelId)?.name ?? defaultModelId}
            </span>
            {fallback.map((id, i) => (
              <span key={id} className="chain-step">
                <span className="chain-arrow">→ {i + 2}</span>
                <span className="chain-chip">
                  {state.models.find((m) => m.id === id)?.name ?? id}
                  <button
                    type="button"
                    className="link"
                    aria-label={t.close}
                    onClick={() => setFallback(fallback.filter((x) => x !== id))}
                  >
                    ✕
                  </button>
                </span>
              </span>
            ))}
            <select
              value=""
              onChange={(e) => {
                if (e.target.value) setFallback([...fallback, e.target.value]);
              }}
            >
              <option value="">{t.fallbackAdd}</option>
              {[...brainGroups.joined, ...brainGroups.other]
                .filter((m) => m.id !== defaultModelId && !fallback.includes(m.id))
                .map(brainOption)}
            </select>
          </div>
        </fieldset>
      </div>
      {employee && confirmingDelete && (
        <div
          className="confirm-danger"
          role="alertdialog"
          aria-label={t.deleteEmployeeConfirmTitle(employee.name)}
        >
          <h4>{t.deleteEmployeeConfirmTitle(employee.name)}</h4>
          <p>{t.deleteEmployeeConfirmBody(employee.name, directReports, enabledRoutines, managerName)}</p>
          <div className="confirm-actions">
            <button type="button" disabled={busy} onClick={() => setConfirmingDelete(false)}>
              {t.keepIt}
            </button>
            <button type="button" className="danger-solid" disabled={busy} onClick={() => void remove()}>
              {t.confirmDelete}
            </button>
          </div>
        </div>
      )}
      <div className="drawer-foot">
        {employee && !confirmingDelete && (
          <button type="button" className="danger" disabled={busy} onClick={() => setConfirmingDelete(true)}>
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

type TemplateId = 'solo' | 'small-business' | 'newsroom' | 'software' | 'blank';

const TEMPLATE_PREVIEW: Record<string, { floors: number; people: number; accent: string }> = {
  solo: { floors: 1, people: 3, accent: '#63b08a' },
  'small-business': { floors: 2, people: 4, accent: '#e5b84f' },
  newsroom: { floors: 2, people: 4, accent: '#e07856' },
  software: { floors: 3, people: 4, accent: '#5b8dd9' },
  blank: { floors: 1, people: 1, accent: '#9db08f' },
};

function OfficeIllustration({
  template = 'software',
  companyName = '',
  celebrate = false,
}: {
  template?: string;
  companyName?: string;
  celebrate?: boolean;
}) {
  const preview = TEMPLATE_PREVIEW[template] ?? TEMPLATE_PREVIEW.software;
  const floorRows = Array.from({ length: preview.floors }, (_, i) => i);
  // Company-name sign (#57): text sits ON the sign pill, truncated with an
  // ellipsis and shrunk when needed so long or CJK names stay inside it.
  const signNameRaw = companyName.trim();
  const signName = signNameRaw.length > 14 ? `${signNameRaw.slice(0, 13)}…` : signNameRaw;
  const signTextWidth = [...signName].reduce(
    (width, ch) => width + ((ch.codePointAt(0) ?? 0) > 0x2e7f ? 13 : 7.5),
    0,
  );
  const signWidth = Math.min(190, Math.max(64, signTextWidth + 28));
  const signFontSize = signTextWidth + 28 > 190 ? Math.max(10, (13 * 162) / signTextWidth) : 13;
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
      {floorRows.map((f) => (
        <g key={f}>
          <rect x="62" y={140 - f * 40} width="196" height="9" rx="3" fill="#b98a5e" />
          <rect x="66" y={108 - f * 40} width="188" height="32" rx="4" fill="#ffffff" opacity="0.55" />
          {Array.from({ length: preview.people }, (_, i) => i).map((i) => {
            const x = 86 + i * 46;
            const y = 140 - f * 40;
            const shirts = ['#e07856', '#5b8dd9', '#63b08a', '#e5b84f'];
            const hairs = ['#4a3226', '#222222', '#8a5a2b', '#c94f4f'];
            return (
              <g key={i} className="wiz-person" style={{ animationDelay: `${(i + f) * 0.18}s` }}>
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
      <rect x="56" y="24" width="8" height="125" rx="3" fill="#8a6844" />
      <rect x="256" y="24" width="8" height="125" rx="3" fill="#8a6844" />
      {/* Roof sits above the top floor's heads, not through them. */}
      <path d="M48 26 L160 4 L272 26 L258 26 L160 12 L62 26 Z" fill={preview.accent} />
      {signName && (
        <g>
          <title>{signNameRaw}</title>
          <rect x={160 - signWidth / 2} y="6" width={signWidth} height="24" rx="12" fill={preview.accent} />
          <text
            x="160"
            y="18"
            textAnchor="middle"
            dominantBaseline="central"
            fontSize={signFontSize}
            fontWeight="700"
            fill="#ffffff"
          >
            {signName}
          </text>
        </g>
      )}
      {celebrate &&
        [70, 110, 150, 195, 235].map((x, i) => (
          <g key={x} className={`wiz-confetti c${i}`}>
            <rect
              x={x}
              y={18 + (i % 3) * 10}
              width="7"
              height="11"
              rx="2"
              fill={['#e07856', '#5b8dd9', '#63b08a', '#e5b84f', '#b56576'][i]}
            />
          </g>
        ))}
      <circle cx="38" cy="150" r="15" fill="#7fb069" />
      <rect x="35" y="160" width="6" height="16" fill="#8a6844" />
      <circle cx="288" cy="146" r="18" fill="#95c184" />
      <rect x="285" y="158" width="6" height="18" fill="#8a6844" />
    </svg>
  );
}

function SetupWizard({
  setup,
  hasCompany: hasCompanyProp,
  existingInstall: existingInstallProp,
  onClose,
  onDone,
  canSample,
  onSampleTask,
}: {
  setup: SetupStatus | null;
  hasCompany: boolean;
  existingInstall: boolean;
  onClose: () => void;
  onDone: () => Promise<void>;
  canSample?: boolean;
  onSampleTask?: () => Promise<void>;
}) {
  // Changing services on an existing setup must never flow into the
  // create-company template step. Freeze the mode at open (#41): adding a
  // service mid-wizard makes the install "configured", but a first-time
  // user must still reach the company step in this same run.
  const [frozen] = useState(() => ({
    changeMode: Boolean(setup?.configured && !setup.demo),
    hasCompany: hasCompanyProp,
    existingInstall: existingInstallProp,
  }));
  const changeMode = frozen.changeMode;
  const hasCompany = frozen.hasCompany;
  const existingInstall = frozen.existingInstall;
  const t = useT();
  const locale: Locale = t === MESSAGES['zh-TW'] ? 'zh-TW' : 'en';
  const { report } = useServices();
  const saved = (() => {
    try {
      return JSON.parse(localStorage.getItem('aq-wizard') ?? '{}') as Record<string, string>;
    } catch {
      return {};
    }
  })();
  const totalSteps = changeMode || hasCompany ? 3 : 5;
  const [step, setStep] = useState(changeMode ? 2 : Math.min(Number(saved.step ?? 1) || 1, totalSteps));
  const [selected, setSelected] = useState<ServiceId[]>(() => {
    try {
      const parsed = JSON.parse(saved.selected ?? '[]') as ServiceId[];
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  });
  const [fields, setFields] = useState<
    Record<string, { apiKey: string; baseUrl: string; model: string; internal: boolean }>
  >({});
  const [defaultBrain, setDefaultBrain] = useState(saved.defaultBrain ?? '');
  const [companyName, setCompanyName] = useState(saved.companyName ?? '');
  const [template, setTemplate] = useState<TemplateId>((saved.template as TemplateId) || 'small-business');
  const [confirmReplace, setConfirmReplace] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [messageOk, setMessageOk] = useState(false);
  const [svcQuery, setSvcQuery] = useState('');
  const [svcCategory, setSvcCategory] = useState<ServiceCategory | 'all'>('all');

  // Pre-tick services already joined / installed.
  useEffect(() => {
    if (!report || selected.length > 0) return;
    const pre = report.services
      .filter((s) => ['verified', 'joined-unverified', 'test-failed', 'installed'].includes(s.status))
      .map((s) => s.id as ServiceId);
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (pre.length > 0) setSelected(pre);
    if (!defaultBrain && report.defaultBrainModelId !== 'mock') setDefaultBrain(report.defaultBrainModelId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [report]);

  const persist = (patch: Record<string, string>) => {
    localStorage.setItem(
      'aq-wizard',
      JSON.stringify({
        step: String(step),
        selected: JSON.stringify(selected),
        defaultBrain,
        companyName,
        template,
        ...patch,
      }),
    );
  };
  const go = (next: number) => {
    setStep(next);
    setMessage('');
    persist({ step: String(next) });
  };
  const infoFor = (id: ServiceId) => report?.services.find((s) => s.id === id);
  const isJoined = (id: ServiceId) =>
    ['verified', 'joined-unverified', 'test-failed'].includes(infoFor(id)?.status ?? '');
  const toggle = (id: ServiceId) => {
    // Already-joined services are locked on: unchecking here used to
    // silently keep them connected on Save. Removing one is done on
    // the AI service page, where the consequences are spelled out.
    if (isJoined(id)) return;
    const next = selected.includes(id) ? selected.filter((x) => x !== id) : [...selected, id];
    setSelected(next);
    persist({ selected: JSON.stringify(next) });
  };
  const field = (id: ServiceId) => {
    if (fields[id]) return fields[id];
    // Start from the saved service info, not catalog defaults (#46):
    // re-running the wizard must not reset a chosen model/address.
    const info = infoFor(id);
    const def = SERVICES.find((s) => s.id === id);
    return {
      apiKey: '',
      baseUrl: info?.baseUrl ?? def?.baseUrl ?? '',
      model: info?.model ?? def?.defaultModel ?? '',
      internal: Boolean(info?.internal),
    };
  };
  const setField = (
    id: ServiceId,
    patch: Partial<{ apiKey: string; baseUrl: string; model: string; internal: boolean }>,
  ) => setFields((prev) => ({ ...prev, [id]: { ...field(id), ...patch } }));
  // Locked already-joined services count as selected even if a stale
  // saved selection omitted them, so Save/default-brain see reality.
  const joinedIds = SERVICES.map((def) => def.id).filter((id) => id !== 'demo' && isJoined(id));
  const realSelected = [...new Set([...selected, ...joinedIds])].filter((id) => id !== 'demo');

  const testOne = async (id: ServiceId) => {
    setBusy(true);
    setMessage('');
    try {
      const f = field(id);
      const res = await postJson<{ ok: boolean; message: string }>('/api/services/test', {
        id,
        apiKey: f.apiKey.trim(),
        baseUrl: f.baseUrl.trim(),
        model: f.model.trim(),
        internal: f.internal,
      });
      setMessageOk(res.ok);
      setMessage(res.message);
    } catch (err) {
      setMessageOk(false);
      setMessage(err instanceof Error ? err.message : t.wizErrorGeneric);
    } finally {
      setBusy(false);
    }
  };

  const saveServices = async () => {
    if (selected.length === 0 && realSelected.length === 0) {
      setMessageOk(false);
      return setMessage(t.wizNonePicked);
    }
    setBusy(true);
    setMessage('');
    try {
      // Connect every ticked service. Demo only counts when it is the
      // only choice — real services always win over pretend answers.
      for (const id of realSelected) {
        const def = SERVICES.find((s) => s.id === id)!;
        const f = field(id);
        const info = infoFor(id);
        const alreadyJoined = ['verified', 'joined-unverified', 'test-failed'].includes(info?.status ?? '');
        // Already added and untouched in this wizard: do not reconnect
        // (reconnecting with catalog defaults reset the model, #46).
        const untouched =
          alreadyJoined &&
          !f.apiKey.trim() &&
          f.baseUrl.trim() === (info?.baseUrl ?? def.baseUrl ?? '') &&
          f.model.trim() === (info?.model ?? def.defaultModel ?? '') &&
          f.internal === Boolean(info?.internal);
        if (untouched) continue;
        await postJson('/api/services/connect', {
          id,
          ...(def.kind === 'api'
            ? {
                apiKey: f.apiKey.trim(),
                baseUrl: f.baseUrl.trim(),
                model: f.model.trim(),
                ...(def.id === 'custom' ? { internal: f.internal } : {}),
              }
            : def.id === 'opencode'
              ? { model: f.model.trim(), internal: f.internal }
              : {}),
        });
      }
      if (realSelected.length === 0) {
        if (
          (existingInstall || hasCompany || (report?.joinedCount ?? 0) > 0) &&
          !window.confirm(t.svcDemoConfirm)
        ) {
          setBusy(false);
          return;
        }
        await postJson('/api/services/connect', { id: 'demo' });
      } else if (infoFor('demo')?.status === 'demo') {
        // Picking real services in the wizard means use them: demo off.
        await postJson('/api/services/disconnect', { id: 'demo' });
      }
      await onDone();
      const firstBrain =
        realSelected.length > 0
          ? (SERVICES.find((s) => s.id === realSelected[0])?.modelId ?? 'mock')
          : 'mock';
      if (
        !defaultBrain ||
        !realSelected.some((id) => SERVICES.find((s) => s.id === id)?.modelId === defaultBrain)
      ) {
        setDefaultBrain(firstBrain);
        persist({ defaultBrain: firstBrain });
      }
      go(3);
    } catch (err) {
      setMessageOk(false);
      setMessage(err instanceof Error ? err.message : t.wizErrorGeneric);
    } finally {
      setBusy(false);
    }
  };

  const saveDefault = async () => {
    setBusy(true);
    setMessage('');
    try {
      if (defaultBrain) await postJson('/api/services/default-brain', { modelId: defaultBrain });
      await onDone();
      if (changeMode || hasCompany) {
        localStorage.removeItem('aq-wizard');
        onClose();
        return;
      }
      go(4);
    } catch (err) {
      setMessageOk(false);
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
      go(5);
    } catch (err) {
      setMessageOk(false);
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
      // True first run only: skipping enables real demo mode server-side.
      // On an existing install closing/skipping changes nothing (#22).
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
  // Dialog behaviour: Esc closes exactly like the ✕ (skip semantics),
  // focus lands inside the card on open, and the page behind cannot
  // scroll while the modal wizard is up.
  const cardRef = useRef<HTMLDivElement | null>(null);
  const skipRef = useRef(skip);
  useEffect(() => {
    skipRef.current = skip;
  });
  useEffect(() => {
    cardRef.current?.focus();
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.isComposing && e.keyCode !== 229) void skipRef.current();
    };
    window.addEventListener('keydown', onKey);
    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener('keydown', onKey);
    };
  }, []);
  const templates: { id: TemplateId; icon: string; name: string; desc: string }[] = [
    { id: 'solo', icon: 'sprout', name: t.tplSolo, desc: t.tplSoloDesc },
    { id: 'small-business', icon: 'store', name: t.tplSmall, desc: t.tplSmallDesc },
    { id: 'newsroom', icon: 'news', name: t.tplNews, desc: t.tplNewsDesc },
    { id: 'software', icon: 'code', name: t.tplSoftware, desc: t.tplSoftwareDesc },
    { id: 'blank', icon: 'square', name: t.tplBlank, desc: t.tplBlankDesc },
  ];

  return (
    <div
      className="wiz-overlay"
      role="dialog"
      aria-modal="true"
      aria-label={t.wizStep(Math.min(step, totalSteps), totalSteps)}
    >
      <div className="wiz-card" ref={cardRef} tabIndex={-1}>
        <div className="wiz-head">
          <span className="wiz-logo">
            <Icon name="building" size={18} /> Agent Quarter
          </span>
          <span className="hint">{t.wizStep(Math.min(step, totalSteps), totalSteps)}</span>
          <button className="link" onClick={() => void skip()} aria-label={t.close}>
            ✕
          </button>
        </div>
        <div className="wiz-progress">
          {Array.from({ length: totalSteps }, (_, i) => i + 1).map((n) => (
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
            <h2>{t.wizAddTitle}</h2>
            <p className="hint">{t.wizAddBody}</p>
            <input
              className="svc-search"
              type="search"
              value={svcQuery}
              placeholder={t.svcSearchPlaceholder}
              aria-label={t.svcSearchPlaceholder}
              onChange={(e) => setSvcQuery(e.target.value)}
            />
            <div className="svc-chips">
              {(['all', 'subscription', 'api', 'own', 'demo'] as (ServiceCategory | 'all')[]).map((cat) => (
                <button
                  key={cat}
                  type="button"
                  className={svcCategory === cat ? 'chip active' : 'chip'}
                  onClick={() => setSvcCategory(cat)}
                >
                  {categoryLabel(t, cat)}
                </button>
              ))}
            </div>
            <div className="wiz-services">
              {filterCatalog(SERVICES, svcQuery, svcCategory).map((def) => {
                const info = infoFor(def.id);
                const joined = isJoined(def.id);
                const on = selected.includes(def.id) || joined;
                const f = field(def.id);
                return (
                  <div key={def.id} className={`wiz-service${on ? ' active' : ''}`}>
                    <label className="check wiz-service-head">
                      <input
                        type="checkbox"
                        checked={on}
                        disabled={joined}
                        title={joined ? t.wizAlreadyAdded : undefined}
                        onChange={() => toggle(def.id)}
                      />
                      <span className="wiz-provider-icon">
                        <Icon name={def.icon} size={20} />
                      </span>
                      <strong>{locale === 'zh-TW' && def.nameZh ? def.nameZh : def.name}</strong>
                      <span className="pill">{statusText(t, info, def)}</span>
                    </label>
                    <p className="hint">{locale === 'zh-TW' ? def.descZh : def.descEn}</p>
                    {joined && <p className="hint">{t.wizAlreadyAdded}</p>}
                    {on && (def.kind === 'api' || def.id === 'opencode') && (
                      <div className="svc-form">
                        {def.kind === 'api' && (
                          <label>
                            {def.id === 'custom' ? t.wizKeyOptional : t.svcKeyLabel}
                            <input
                              type="password"
                              autoComplete="off"
                              value={f.apiKey}
                              onChange={(e) => setField(def.id, { apiKey: e.target.value })}
                              placeholder={
                                info?.keyMasked ? t.wizKeySaved(info.keyMasked) : t.wizKeyPlaceholder
                              }
                            />
                          </label>
                        )}
                        {def.keyUrl && (
                          <p className="hint">
                            <a href={def.keyUrl} target="_blank" rel="noreferrer">
                              {t.wizKeyWhere}
                            </a>{' '}
                            {t.wizKeyPrivacy}
                          </p>
                        )}
                        {def.id === 'custom' && (
                          <label>
                            {t.svcAddressLabel}
                            <input
                              value={f.baseUrl}
                              onChange={(e) => setField(def.id, { baseUrl: e.target.value })}
                              placeholder="http://localhost:11434/v1"
                            />
                          </label>
                        )}
                        <label>
                          {def.id === 'opencode' ? t.svcCliModelLabel : t.svcModelLabel}
                          <input
                            value={f.model}
                            onChange={(e) => setField(def.id, { model: e.target.value })}
                            list={`wiz-models-${def.id}`}
                          />
                          <datalist id={`wiz-models-${def.id}`}>
                            {(def.modelSuggestions ?? []).filter(Boolean).map((m) => (
                              <option key={m} value={m} />
                            ))}
                          </datalist>
                        </label>
                        {def.id === 'opencode' && <p className="hint">{t.svcCliModelHint}</p>}
                        {(def.id === 'custom' || def.id === 'opencode') && (
                          <>
                            <label className="check">
                              <input
                                type="checkbox"
                                checked={f.internal}
                                onChange={(e) => setField(def.id, { internal: e.target.checked })}
                              />{' '}
                              {t.svcInternalOwn}
                            </label>
                            <p className="hint">{t.svcInternalOwnHint}</p>
                          </>
                        )}
                        <button type="button" disabled={busy} onClick={() => void testOne(def.id)}>
                          {busy ? t.svcTesting : t.svcTest}
                        </button>
                      </div>
                    )}
                    {on && def.outwardNeedsSetup && (
                      <p className="hint">
                        <Icon name="alert" size={13} /> {t.svcOutwardNote}
                      </p>
                    )}
                  </div>
                );
              })}
            </div>
            <div className="wiz-actions">
              {message && (
                <p className={`wiz-message ${messageOk ? 'success' : 'error'}`} role="alert">
                  {message}
                </p>
              )}
              {!changeMode && <button onClick={() => go(1)}>{t.wizBack}</button>}
              <button className="primary" disabled={busy} onClick={() => void saveServices()}>
                {t.wizSaveContinue}
              </button>
            </div>
          </div>
        )}

        {step === 3 && (
          <div className="wiz-body">
            <h2>{t.wizDefaultTitle}</h2>
            <p className="hint">{t.wizDefaultBody}</p>
            <div className="wiz-providers">
              {(realSelected.length > 0 ? realSelected : (['demo'] as ServiceId[])).map((id) => {
                const def = SERVICES.find((s) => s.id === id)!;
                return (
                  <button
                    key={id}
                    className={`wiz-provider${defaultBrain === def.modelId ? ' active' : ''}`}
                    onClick={() => {
                      setDefaultBrain(def.modelId);
                      persist({ defaultBrain: def.modelId });
                    }}
                  >
                    <span className="wiz-provider-icon">
                      <Icon name={def.icon} size={20} />
                    </span>
                    {locale === 'zh-TW' && def.nameZh ? def.nameZh : def.name}
                  </button>
                );
              })}
            </div>
            <div className="wiz-actions">
              {message && (
                <p className={`wiz-message ${messageOk ? 'success' : 'error'}`} role="alert">
                  {message}
                </p>
              )}
              <button onClick={() => go(2)}>{t.wizBack}</button>
              <button className="primary" disabled={busy} onClick={() => void saveDefault()}>
                {t.wizSaveContinue}
              </button>
            </div>
          </div>
        )}

        {step === 4 && (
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
            <figure className="wiz-preview">
              <OfficeIllustration template={template} companyName={companyName} />
              <figcaption>
                <strong>{t.wizPreviewTitle}</strong> · {t.wizPreviewHint}
              </figcaption>
            </figure>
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
                  <span className="wiz-provider-icon">
                    <Icon name={tpl.icon} size={22} />
                  </span>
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
            <div className="wiz-actions">
              {message && (
                <p className="wiz-message error" role="alert">
                  {message}
                </p>
              )}
              <button onClick={() => go(3)}>{t.wizBack}</button>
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

        {step >= 5 && (
          <div className="wiz-body center">
            <OfficeIllustration template={template} companyName={companyName} celebrate />
            <h2>{t.wizDoneTitle}</h2>
            <p>{t.wizDoneBody}</p>
            {canSample && onSampleTask && (
              <button
                className="primary big wiz-sample"
                onClick={() => {
                  localStorage.removeItem('aq-wizard');
                  void onSampleTask();
                }}
              >
                <Icon name="sparkle" size={18} /> {t.wizSampleTask}
              </button>
            )}
            <button className={canSample ? 'ghost big' : 'primary big'} onClick={() => void finish()}>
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
  locale,
  setup,
  onChanged,
  onOpenWizard,
  onSetupChanged,
}: {
  state: OfficeState;
  locale: Locale;
  setup: SetupStatus | null;
  onChanged: () => Promise<void>;
  onOpenWizard: () => void;
  onSetupChanged: () => Promise<void>;
}) {
  const t = useT();
  return (
    <main className="panel wide-panel">
      <SubscriptionsPanel
        state={state}
        t={t}
        locale={locale}
        onChanged={onChanged}
        onSetupChanged={onSetupChanged}
      />
      <div className="actions">
        <button onClick={onOpenWizard}>{setup?.configured ? t.aiChangeButton : t.aiSetUpButton}</button>
      </div>
      <details className="advanced">
        <summary>{t.allBrainsAdvanced}</summary>
        <ModelsPanel state={state} onChanged={onChanged} />
      </details>
    </main>
  );
}

/* ------------------------------------------------------------------ */
/* Theme / scenery studio                                              */
/* ------------------------------------------------------------------ */

function Swatches({
  value,
  options,
  onPick,
}: {
  value: string;
  options: string[];
  /** continuous=true while dragging the colour picker (debounced save). */
  onPick: (color: string, continuous?: boolean) => void;
}) {
  return (
    <span className="swatches">
      {options.map((color) => (
        <button
          key={color}
          type="button"
          className={value.toLowerCase() === color.toLowerCase() ? 'swatch active' : 'swatch'}
          style={{ background: color }}
          title={color}
          aria-label={color}
          onClick={() => onPick(color)}
        />
      ))}
      <input
        type="color"
        className="swatch-input"
        value={value}
        title="Custom color"
        onChange={(event) => onPick(event.target.value, true)}
      />
    </span>
  );
}

function useThemeSaver(onError: (message: string) => void) {
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingSave = useRef<OfficeTheme | null>(null);
  // Serialize saves (#33): a swatch click during a drag flush must not
  // race a second PATCH that could land out of order.
  const saveChain = useRef<Promise<void>>(Promise.resolve());
  const flushSave = useCallback(async () => {
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = null;
    const next = pendingSave.current;
    pendingSave.current = null;
    if (!next) return;
    saveChain.current = saveChain.current.then(async () => {
      try {
        await patchJson('/api/theme', next);
      } catch (error) {
        onError((error as Error).message);
      }
    });
    await saveChain.current;
  }, [onError]);
  useEffect(
    () => () => {
      void flushSave();
    },
    [flushSave],
  );
  const queueSave = useCallback(
    (next: OfficeTheme, continuous: boolean) => {
      pendingSave.current = next;
      if (saveTimer.current) clearTimeout(saveTimer.current);
      if (continuous) {
        saveTimer.current = setTimeout(() => void flushSave(), 600);
      } else {
        void flushSave();
      }
    },
    [flushSave],
  );
  const pendingTheme = useCallback(() => pendingSave.current, []);
  return { queueSave, pendingTheme, flushSave };
}

function ThemeStudio({
  state,
  locale,
  onClose,
  onError,
  onNotice,
}: {
  state: OfficeState;
  locale: Locale;
  onClose: () => void;
  onError: (message: string) => void;
  onNotice: (message: string) => void;
}) {
  const t = useT();
  const serverTheme = themeFromState(state.theme);
  // Local preview while dragging a colour (#33): the picker fires
  // continuously, so preview locally and save once after a short pause
  // instead of rewriting state + audit + broadcast on every drag step.
  const [theme, setTheme] = useState<OfficeTheme>(serverTheme);
  const [pasteText, setPasteText] = useState('');
  const [signText, setSignText] = useState(serverTheme.roofSignText);
  const { queueSave, pendingTheme, flushSave } = useThemeSaver(onError);
  const save = useCallback(
    async (next: OfficeTheme) => {
      setTheme(next);
      queueSave(next, false);
    },
    [queueSave],
  );
  const patch = useCallback(
    (partial: Partial<OfficeTheme>, continuous = false) => {
      const next = { ...(pendingTheme() ?? theme), ...partial, presetId: 'custom' as const };
      setTheme(next);
      queueSave(next, continuous);
    },
    [pendingTheme, queueSave, theme],
  );
  const colorRow = (
    label: string,
    value: string,
    options: string[],
    apply: (color: string, continuous?: boolean) => void,
  ) => (
    <div className="theme-row">
      <span>{label}</span>
      <Swatches value={value} options={options} onPick={apply} />
    </div>
  );
  const segment = <T extends string>(
    label: string,
    value: T,
    options: { value: T; label: string }[],
    apply: (next: T) => void,
  ) => (
    <div className="theme-row">
      <span>{label}</span>
      <span className="segmented">
        {options.map((option) => (
          <button
            key={option.value}
            type="button"
            className={value === option.value ? 'segment active' : 'segment'}
            onClick={() => apply(option.value)}
          >
            {option.label}
          </button>
        ))}
      </span>
    </div>
  );
  return createPortal(
    <aside className="drawer theme-studio" aria-label={t.themeTitle}>
      <div className="drawer-head">
        <div>
          <h3>
            <Icon name="palette" /> {t.themeTitle}
          </h3>
          <p className="muted">{t.themeHint}</p>
        </div>
        <button
          type="button"
          className="ghost"
          onClick={() => {
            void flushSave();
            onClose();
          }}
        >
          ✕
        </button>
      </div>
      <h4>{t.themePresets}</h4>
      <div className="preset-grid">
        {THEME_PRESETS.map((preset) => (
          <button
            key={preset.id}
            type="button"
            className={theme.presetId === preset.id ? 'preset-card active' : 'preset-card'}
            onClick={() => void save({ ...preset.theme, roofSignText: theme.roofSignText })}
          >
            <span className="preset-swatches">
              {[
                preset.theme.frameColor,
                preset.theme.floorColor,
                preset.theme.glassTint,
                preset.theme.groundColor,
              ].map((color) => (
                <i key={color} style={{ background: color }} />
              ))}
            </span>
            <strong>{locale === 'zh-TW' ? preset.nameZh : preset.nameEn}</strong>
          </button>
        ))}
      </div>
      <h4>{t.themeCustom}</h4>
      {segment(
        t.themeLighting,
        theme.lighting,
        [
          { value: 'day', label: t.lightDay },
          { value: 'sunset', label: t.lightSunset },
          { value: 'night', label: t.lightNight },
        ],
        (lighting) => patch({ lighting }),
      )}
      {colorRow(
        t.themeFrame,
        theme.frameColor,
        ['#31572c', '#2f3742', '#8a6f4d', '#e8e2d4', '#7c5cff', '#b5654d', '#1f6f8b'],
        (frameColor, continuous) => patch({ frameColor }, continuous),
      )}
      {segment(
        t.themeFloor,
        theme.floorMaterial,
        [
          { value: 'wood', label: t.floorWood },
          { value: 'concrete', label: t.floorConcrete },
          { value: 'carpet', label: t.floorCarpet },
        ],
        (floorMaterial) => patch({ floorMaterial }),
      )}
      {colorRow(
        '↳',
        theme.floorColor,
        ['#cfa878', '#a87f52', '#e8e2d4', '#9aa0a6', '#5b7a6b', '#3a4470', '#e8b4c8'],
        (floorColor, continuous) => patch({ floorColor, floorOverrides: {} }, continuous),
      )}
      {colorRow(
        t.themeGlass,
        theme.glassTint,
        ['#c4dde8', '#ffd9ec', '#b8e6ff', '#2a3560', '#d8f3dc', '#ffe5b4'],
        (glassTint, continuous) => patch({ glassTint }, continuous),
      )}
      {colorRow(
        t.themeGround,
        theme.groundColor,
        ['#b9cfa4', '#e8e6df', '#2a3560', '#f3d9e2', '#a8d8ea', '#8a8d8f'],
        (groundColor, continuous) => patch({ groundColor }, continuous),
      )}
      {colorRow(
        t.themeTrees,
        theme.treeColor,
        ['#4f772d', '#e88ca0', '#2e8b7a', '#7fb069', '#b5654d', '#5a8a3f'],
        (treeColor, continuous) => patch({ treeColor }, continuous),
      )}
      {segment(
        t.themeFurniture,
        theme.furniture,
        [
          { value: 'cozy', label: t.furnCozy },
          { value: 'modern', label: t.furnModern },
          { value: 'minimal', label: t.furnMinimal },
        ],
        (furniture) => patch({ furniture }),
      )}
      <div className="theme-row">
        <span>{t.themePlants}</span>
        <span className="segmented">
          {([0, 1, 2] as const).map((density) => (
            <button
              key={density}
              type="button"
              className={theme.plantDensity === density ? 'segment active' : 'segment'}
              onClick={() => patch({ plantDensity: density })}
            >
              {density === 0 ? t.plantsNone : density === 1 ? t.plantsNormal : t.plantsLush}
            </button>
          ))}
        </span>
      </div>
      <div className="theme-row">
        <span>{t.themePalette}</span>
        <span className="segmented">
          <button
            type="button"
            className={theme.accentPalette.length === 0 ? 'segment active' : 'segment'}
            onClick={() => patch({ accentPalette: [] })}
          >
            {t.paletteKeep}
          </button>
          {PALETTE_CHOICES.map((choice) => (
            <button
              key={choice.name}
              type="button"
              className={
                JSON.stringify(theme.accentPalette) === JSON.stringify(choice.colors)
                  ? 'segment palette-seg active'
                  : 'segment palette-seg'
              }
              title={choice.name}
              onClick={() => patch({ accentPalette: choice.colors })}
            >
              {choice.colors.slice(0, 4).map((color) => (
                <i key={color} style={{ background: color }} />
              ))}
            </button>
          ))}
        </span>
      </div>
      <h4>{t.themeRoofSign}</h4>
      <div className="theme-row">
        <span>{t.themeRoofText}</span>
        <input
          value={signText}
          maxLength={40}
          onChange={(event) => setSignText(event.target.value)}
          onBlur={() => signText !== theme.roofSignText && patch({ roofSignText: signText })}
        />
      </div>
      {colorRow(
        '↳',
        theme.roofSignColor,
        ['#31572c', '#2f3742', '#7c5cff', '#e88ca0', '#1f6f8b', '#b5654d'],
        (roofSignColor, continuous) => patch({ roofSignColor }, continuous),
      )}
      <div className="drawer-actions wrap">
        <button type="button" className="ghost" onClick={() => void save({ ...DEFAULT_THEME })}>
          {t.themeReset}
        </button>
        <button
          type="button"
          className="ghost"
          onClick={() => {
            void navigator.clipboard?.writeText(JSON.stringify(theme, null, 2));
            onNotice(t.themeCopied);
          }}
        >
          {t.themeExport}
        </button>
      </div>
      <label>
        {t.themeImport}
        <textarea rows={3} value={pasteText} onChange={(event) => setPasteText(event.target.value)} />
      </label>
      <button
        type="button"
        className="ghost"
        disabled={!pasteText.trim()}
        onClick={() => {
          try {
            const parsed: unknown = JSON.parse(pasteText);
            const valid = validateTheme(parsed);
            if ('error' in valid) throw new Error(valid.error);
            void save(valid.theme);
            onNotice(t.themeApplied);
          } catch (error) {
            onError((error as Error).message);
          }
        }}
      >
        {t.themeImportApply}
      </button>
    </aside>,
    document.body,
  );
}

const PALETTE_CHOICES = [
  { name: 'Pastel', colors: ['#e8b4c8', '#a8d8ea', '#b8e6b8', '#ffe5b4', '#d5c6e8', '#ffc8a8'] },
  { name: 'Neon', colors: ['#7c5cff', '#00d4ff', '#ff5ca8', '#5cff8a', '#ffd166', '#ff7a59'] },
  { name: 'Earth', colors: ['#b5654d', '#8a6f4d', '#5b7a6b', '#c9a86a', '#7d8f74', '#a26769'] },
];
