import {
  cloneElement,
  Fragment,
  isValidElement,
  lazy,
  Suspense,
  useCallback,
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
  downloadTaskHistory,
  fetchExport,
  fetchScheduleInfo,
  fetchSetupStatus,
  type ScheduleInfo,
  fetchState,
  fetchWelcome,
  fetchTask,
  fetchTasksPage,
  patchJson,
  postJson,
  refreshServiceModels,
  subscribeState,
  type SetupStatus,
} from './api';
import {
  cachedZhMessages,
  enMessages,
  initialLocale,
  loadZhMessages,
  type Locale,
  type Messages,
} from './i18n';
// three.js is most of the bundle; load the 3D office as its own chunk so
// first paint (and every non-office tab) does not wait on it.
const loadOffice3D = () => import('./Office3D');
const Office3D = lazy(loadOffice3D);
import { Icon } from './Icon';
import { DevicesDrawer, SignInGate } from './Gate';
import { LocaleContext, LocaleNameContext, useT } from './locale';
import { groupBrains, useServices } from './servicesLite';
// On-demand surfaces ship as lazy chunks: the subscriptions panel,
// the setup wizard and the theme studio are not first paint.
const SubscriptionsPanel = lazy(() => import('./Services').then((m) => ({ default: m.SubscriptionsPanel })));
// Named loader so open buttons can await the chunk and show an
// immediate "Opening…" state instead of looking like a dead click
// while the lazy panel loads under the 3D office.
const loadWizard = () => import('./Wizard');
const SetupWizard = lazy(() => loadWizard().then((m) => ({ default: m.SetupWizard })));
const ThemeStudio = lazy(() => loadWizard().then((m) => ({ default: m.ThemeStudio })));
const ArchitectChat = lazy(() => import('./Architect').then((m) => ({ default: m.ArchitectChat })));
import { SERVICES, filterCatalog, serviceIdFromSentinel, suggestModelAlternatives } from '../shared/services';

type Tab = 'office' | 'org' | 'tasks' | 'routines' | 'approvals' | 'models' | 'settings';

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
  // zh-TW ships as its own chunk (see i18n.ts). main.tsx preloads it
  // before first render when it was the saved language, so this is
  // normally ready; English is the honest fallback until it lands.
  const [t, setT] = useState<Messages>(() =>
    initialLocale() === 'zh-TW' ? (cachedZhMessages() ?? enMessages) : enMessages,
  );
  const [state, setState] = useState<OfficeState | null>(null);
  const [error, setError] = useState('');
  // 'checking' until /api/welcome answers: an unauthenticated visitor
  // gets the gate WITHOUT the page first opening the WebSocket or
  // calling authed APIs (a spray of console 401s). Only 'in' starts
  // live updates, polling, and the setup-status check.
  const [auth, setAuth] = useState<'checking' | 'in' | 'gate'>('checking');
  useEffect(() => {
    let live = true;
    fetchWelcome()
      .then((w) => {
        if (live) setAuth(w.signedIn === false ? 'gate' : 'in');
      })
      .catch(() => {
        if (live) setAuth('in'); // older server: try the office, 401 gates below
      });
    return () => {
      live = false;
    };
  }, []);
  const [devicesOpen, setDevicesOpen] = useState(false);
  const [live, setLive] = useState(false);
  const [tab, setTab] = useState<Tab>('office');
  const [floor, setFloor] = useState<number | 'all'>('all');
  const [walk, setWalk] = useState(false);
  // #106: leaving the Office tab unmounts the 3D scene; walk must not
  // stay on, or returning shows walk controls over a dead scene.
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (tab !== 'office' && walk) setWalk(false);
  }, [tab, walk]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [setup, setSetup] = useState<SetupStatus | null>(null);
  const [wizardOpen, setWizardOpen] = useState(false);
  const [themeOpen, setThemeOpen] = useState(false);
  // Pending-open flags: set the instant the button is tapped, cleared
  // by the panel's onMounted — a slow lazy chunk must never read as a
  // dead click.
  const [wizardOpening, setWizardOpening] = useState(false);
  const [themeOpening, setThemeOpening] = useState(false);
  const openWizard = useCallback(() => {
    if (wizardOpen || wizardOpening) return;
    setWizardOpening(true);
    loadWizard()
      .then(() => setWizardOpen(true))
      .catch((err: unknown) => {
        setWizardOpening(false);
        setError(String(err instanceof Error ? err.message : err));
      });
  }, [wizardOpen, wizardOpening]);
  // Round 23: a pending theme-studio open must be cancellable. Esc or
  // switching tabs while the chunk loads used to still pop the drawer
  // open over whatever the boss had moved on to (on phones it covers
  // ~92% of the screen). The sequence number invalidates a stale open.
  const themeOpenSeq = useRef(0);
  const closeTheme = useCallback(() => {
    themeOpenSeq.current += 1;
    setThemeOpen(false);
    setThemeOpening(false);
  }, []);
  const openTheme = useCallback(() => {
    if (themeOpen || themeOpening) return;
    const seq = ++themeOpenSeq.current;
    setThemeOpening(true);
    loadWizard()
      .then(() => {
        if (themeOpenSeq.current === seq) setThemeOpen(true);
      })
      .catch((err: unknown) => {
        if (themeOpenSeq.current !== seq) return;
        setThemeOpening(false);
        setError(String(err instanceof Error ? err.message : err));
      });
  }, [themeOpen, themeOpening]);
  // Switching tabs closes the theme studio (and cancels a pending
  // open): it belongs to the office view, not over Org chart / Tasks.
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    closeTheme();
  }, [tab, closeTheme]);
  // Esc while the chunk is still loading cancels the pending open;
  // once mounted, ThemeStudio's own Esc handler closes it.
  useEffect(() => {
    if (!themeOpening || themeOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.isComposing && e.keyCode !== 229) closeTheme();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [themeOpening, themeOpen, closeTheme]);
  const [archOpen, setArchOpen] = useState(false);
  // #86: once opened, the architect chat stays mounted (hidden) so a
  // deliberate close never destroys the conversation or a pending plan.
  const [archMounted, setArchMounted] = useState(false);
  if (archOpen && !archMounted) setArchMounted(true);
  const [officeReady, setOfficeReady] = useState(false);
  // Prefetch the on-demand chunks once the shell is up, so the first
  // click on AI service / setup / theme opens instantly instead of
  // waiting on the lazy load. First paint still skips their code.
  // Round 23: only after sign-in — a gate visitor (e.g. scanning the
  // phone-pairing QR) must not download the office chunks before even
  // seeing the sign-in page.
  useEffect(() => {
    if (auth !== 'in') return;
    const idle = window.requestIdleCallback?.bind(window) ?? ((cb: () => void) => setTimeout(cb, 1500));
    const handle = idle(() => {
      void import('./Services');
      void import('./Wizard');
      void import('./Architect');
    });
    return () => window.cancelIdleCallback?.(handle as number);
  }, [auth]);
  useEffect(() => {
    if (auth !== 'in' || tab !== 'office' || officeReady) return;
    let live = true;
    void loadOffice3D().then(() => {
      if (live) setOfficeReady(true);
    });
    return () => {
      live = false;
    };
  }, [auth, tab, officeReady]);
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
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'j') {
        e.preventDefault();
        setArchOpen(true);
      }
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
    if (auth !== 'in') return;
    // First-run check: show the setup wizard when no AI service is set up.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void refreshSetup();
  }, [refreshSetup, auth]);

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
      if ((err as { status?: number })?.status === 401 || String(err).includes('401')) setAuth('gate');
      setError(`${t.connectError}：${String(err)}`);
    }
  }, [t]);

  // Live updates over WebSocket; slow polling only while disconnected.
  // Applying pushed state never resets the 3D camera (Office3D keeps its
  // scene) or form drafts (editors hold local state, see below).
  useEffect(() => {
    if (auth !== 'in') return;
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
  }, [refresh, auth]);

  useEffect(() => {
    if (live || auth !== 'in') return;
    const timer = setInterval(() => void refresh(), 15_000);
    return () => clearInterval(timer);
  }, [live, refresh, auth]);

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
    if (next === 'en') {
      setT(enMessages);
      setLocale('en');
      localStorage.setItem('aq-locale', 'en');
      return;
    }
    // Only switch (and only save the choice) once the zh chunk really
    // loaded; otherwise the saved language and the screen would
    // disagree on the next visit.
    void loadZhMessages()
      .then((messages) => {
        setT(messages);
        setLocale('zh-TW');
        localStorage.setItem('aq-locale', 'zh-TW');
      })
      .catch(() => setError(t.connectError));
  };

  if (!state && auth === 'gate') {
    localStorage.removeItem('aq-known-authed');
    return <SignInGate t={t} locale={locale} onLocaleChange={switchLocale} />;
  }

  if (!state) {
    // First paint should resemble what replaces it: a returning
    // signed-in browser gets the office skeleton, a fresh one gets a
    // centered card like the pairing gate it is about to see.
    const knownAuthed = localStorage.getItem('aq-known-authed') === '1';
    return (
      <div className="loading" role="status" aria-label={t.loading}>
        {knownAuthed ? (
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
        ) : (
          <div className="skeleton-gate" aria-hidden="true">
            <span className="skeleton-gate-mark" />
            <span className="skeleton-gate-line wide" />
            <span className="skeleton-gate-line" />
            <span className="skeleton-gate-btn" />
          </div>
        )}
        <p className="loading-text">{t.loading}</p>
        {error && <p className="error">{error}</p>}
      </div>
    );
  }

  if (localStorage.getItem('aq-known-authed') !== '1') localStorage.setItem('aq-known-authed', '1');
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
      <LocaleNameContext.Provider value={locale}>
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
              <button
                type="button"
                className="ghost devices-btn"
                aria-label={t.devicesButton}
                title={t.devicesButton}
                onClick={() => setDevicesOpen(true)}
              >
                <Icon name="phone" /> <span className="theme-label">{t.devicesButton}</span>
              </button>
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
                className="locale-select"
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
              <button
                type="button"
                className="ghost small"
                onClick={() => setNotice('')}
                aria-label={t.close}
              >
                ✕
              </button>
            </div>
          )}
          {state.meta?.saveError && (
            <p className="error banner" role="alert">
              {t.saveErrorBanner}
            </p>
          )}
          {state.meta?.upgradeNotice && (
            <p className="banner" role="status">
              {t.upgradeNoticeBanner}{' '}
              <button
                type="button"
                className="ghost small"
                aria-label={t.close}
                onClick={() =>
                  void postJson('/api/upgrade-notice/dismiss', {}).catch((err) =>
                    setError(String(err instanceof Error ? err.message : err)),
                  )
                }
              >
                ✕
              </button>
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
                <button
                  className="primary small"
                  disabled={wizardOpening}
                  aria-busy={wizardOpening}
                  onClick={openWizard}
                >
                  {wizardOpening ? t.openingPanel : t.demoBannerAction}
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
            <Suspense fallback={<div className="loading" role="status" aria-label={t.loading} />}>
              <SetupWizard
                setup={setup}
                hasCompany={Boolean(setup?.companyCreated && state.employees.length > 0)}
                existingInstall={Boolean(setup?.existingInstall)}
                onMounted={() => setWizardOpening(false)}
                onClose={() => {
                  setWizardOpen(false);
                  setWizardOpening(false);
                }}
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
            </Suspense>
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
                        <span
                          key={d.id}
                          className="dept-dot"
                          style={{ background: d.color }}
                          title={d.name}
                        />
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
                  <button
                    type="button"
                    className="primary walk-open"
                    disabled={!officeReady}
                    title={officeReady ? undefined : t.loadingOffice}
                    onClick={() => {
                      if (floor === 'all') setFloor(floors[0] ?? 1);
                      setWalk(true);
                    }}
                  >
                    <Icon name="walk" /> {t.walkInside}
                  </button>
                  <button type="button" className="primary arch-open" onClick={() => setArchOpen(true)}>
                    <Icon name="sparkles" /> {t.archOpen}
                  </button>
                  <button
                    type="button"
                    className="ghost theme-open"
                    disabled={themeOpening}
                    aria-busy={themeOpening}
                    onClick={openTheme}
                  >
                    <Icon name="palette" /> {themeOpening ? t.openingPanel : t.themeStudio}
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
                  <Office3D
                    state={state}
                    floor={floor}
                    selectedId={selectedId}
                    onSelect={setSelectedId}
                    walk={walk}
                    dark={dark}
                    locale={locale}
                    floors={floors}
                    onWalkFloor={setFloor}
                    onExitWalk={() => setWalk(false)}
                    walkLabels={{
                      exit: t.walkExit,
                      hint: t.walkHint,
                      hintTouch: t.walkHintTouch,
                      near: t.walkNear,
                      nearTouch: t.walkNearTouch,
                    }}
                  />
                </Suspense>
                <div
                  className="dept-strip"
                  aria-label={t.departments(state.departments.length, floors.length)}
                >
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
            <Suspense fallback={null}>
              <ThemeStudio
                state={state}
                locale={locale}
                onMounted={() => setThemeOpening(false)}
                onClose={closeTheme}
                onError={setError}
                onNotice={setNotice}
              />
            </Suspense>
          )}
          {!archOpen && tab !== 'office' && (
            <button
              type="button"
              className="arch-fab"
              onClick={() => setArchOpen(true)}
              aria-label={t.archOpen}
            >
              <Icon name="sparkles" /> <span>{t.archOpen}</span>
            </button>
          )}
          {archMounted && (
            <Suspense
              fallback={
                archOpen ? (
                  <div className="arch-overlay" role="status" aria-label={t.archLoading}>
                    <section className="arch-card arch-loading-card">
                      <p>{t.archLoading}</p>
                    </section>
                  </div>
                ) : null
              }
            >
              <ArchitectChat
                open={archOpen}
                onClose={() => setArchOpen(false)}
                onChanged={refresh}
                onOpenServices={() => {
                  setArchOpen(false);
                  setTab('models');
                }}
                onManual={(target) => {
                  setArchOpen(false);
                  if (target === 'theme') openTheme();
                  else setTab(target);
                }}
              />
            </Suspense>
          )}
          {devicesOpen && <DevicesDrawer t={t} onClose={() => setDevicesOpen(false)} />}
          {tab === 'org' && (
            <main className="panel wide-panel">
              <h2>{t.orgChart}</h2>
              <OrgChart state={state} onPick={jumpToEmployee} modelName={modelName} />
            </main>
          )}

          {tab === 'tasks' && (
            <TasksPanel
              state={state}
              modelName={modelName}
              onChanged={refresh}
              panelAction={panelAction}
              onActionHandled={(nonce) => setPanelAction((prev) => (prev?.nonce === nonce ? null : prev))}
            />
          )}

          {tab === 'routines' && (
            <RoutinesPanel
              state={state}
              onChanged={refresh}
              panelAction={panelAction}
              onActionHandled={(nonce) => setPanelAction((prev) => (prev?.nonce === nonce ? null : prev))}
            />
          )}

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
              onOpenWizard={openWizard}
              wizardOpening={wizardOpening}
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
              onArchitect={() => {
                setArchOpen(true);
                setPaletteOpen(false);
              }}
              onTheme={() => {
                openTheme();
                setPaletteOpen(false);
              }}
              onSwitchLanguage={() => {
                switchLocale(locale === 'zh-TW' ? 'en' : 'zh-TW');
                setPaletteOpen(false);
              }}
            />
          )}
        </div>
      </LocaleNameContext.Provider>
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
  onArchitect,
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
  onArchitect: () => void;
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
        [t.archPalette, onArchitect],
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
  const currentTask =
    state.tasks.find((x) => x.id === employee.currentTaskId) ??
    [...state.tasks]
      .filter(
        (x) =>
          x.employeeId === employee.id &&
          (x.status === 'running' ||
            x.status === 'awaiting_approval' ||
            x.status === 'queued' ||
            x.status === 'needs_verification'),
      )
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
  const latestTask =
    currentTask ??
    [...state.tasks]
      .filter((x) => x.employeeId === employee.id && (x.draft || x.result || x.error))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
  const confidential = Boolean(latestTask && (latestTask.confidential || dept?.confidentialOnlyInternal));
  const preview = confidential ? null : (latestTask?.draft ?? latestTask?.result ?? latestTask?.error);
  const routines = state.routines.filter((r) => r.employeeId === employee.id);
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
      <div className="employee-live">
        <p>
          {t.currentTask}：{currentTask?.title ?? t.none}
        </p>
        {currentTask && (
          <>
            <p>
              {t.taskPhase}：{taskLabel(t, currentTask.status)}
              {currentTask.outward
                ? ` · ${currentTask.phase === 'draft' ? t.phaseDraft : t.phaseExecute}`
                : ''}
            </p>
            <p>
              {t.brainNow}：
              {modelName(currentTask.modelUsedId ?? currentTask.modelOverrideId ?? employee.defaultModelId)}
              {employee.modelName ? ` · ${employee.modelName}` : ''}
            </p>
            <p>
              {t.taskStarted}：{new Date(currentTask.createdAt).toLocaleString()}
            </p>
          </>
        )}
        {confidential && latestTask ? (
          <p>
            <small>{t.confidentialHidden}</small>
          </p>
        ) : preview ? (
          <>
            <p>
              <small>{t.latestWork}</small>
            </p>
            <div className="employee-preview">{preview.slice(0, 1200)}</div>
          </>
        ) : null}
        {(() => {
          // Latest chain conversations this employee took part in —
          // the walk-mode card shows the same snippet, so the boss
          // sees who they last passed work to/from while walking the floor.
          const seen = new Set<string>();
          const lines = state.tasks
            .flatMap((task) => (task.thread ?? []).map((m) => ({ m, confidential: task.confidential })))
            .filter(
              ({ m }) =>
                (m.fromEmployeeId === employee.id || m.toEmployeeId === employee.id) &&
                !seen.has(m.id) &&
                seen.add(m.id),
            )
            .sort((a, b) => b.m.at.localeCompare(a.m.at))
            .slice(0, 3);
          if (lines.length === 0) return null;
          return (
            <div className="employee-conversations">
              <p>
                <small>{t.employeeConversations}</small>
              </p>
              {lines.map(({ m, confidential: secret }) => (
                <p key={m.id} className="conversation-line">
                  <strong>
                    {m.kind === 'boss' ? t.threadBoss : m.fromName}
                    {m.toName ? ` → ${m.toName}` : ''}
                  </strong>{' '}
                  {secret || dept?.confidentialOnlyInternal ? t.confidentialHidden : m.message.slice(0, 160)}
                </p>
              ))}
            </div>
          );
        })()}
        {routines.length > 0 && (
          <p>
            <small>
              {t.employeeRoutines}：{routines.map((r) => `${r.name}${r.enabled ? '' : ' (off)'}`).join(' · ')}
            </small>
          </p>
        )}
      </div>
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
      {(() => {
        const warning = state.modelWarnings?.find((w) => w.employeeId === employee.id);
        return warning ? (
          <p className="svc-account-warn">
            {t.svcModelsMissing(warning.employeeName, warning.modelName, warning.suggestions.join(', '))}
          </p>
        ) : null;
      })()}
    </div>
  );
}

/** Short board title for a task text: its first line, capped (#66). */
export function taskTitleFromText(text: string): string {
  const firstLine =
    text
      .split('\n')
      .map((line) => line.trim())
      .find(Boolean) ?? '';
  const chars = [...firstLine];
  return chars.length > 80 ? `${chars.slice(0, 79).join('')}…` : firstLine;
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
  const [text, setText] = useState('');
  // #73: start aimed at the already-selected employee (org chart /
  // palette jump, or returning to the office), not the first in list.
  const [employeeId, setEmployeeId] = useState(() =>
    selectedEmployeeId && state.employees.some((e) => e.id === selectedEmployeeId)
      ? selectedEmployeeId
      : (state.employees[0]?.id ?? ''),
  );
  const [modelOverrideId, setModelOverrideId] = useState('');
  const [outward, setOutward] = useState(false);
  const [flow, setFlow] = useState<string[]>([]);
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
    if (!text.trim()) {
      setMessage(t.taskTitleRequired);
      return;
    }
    setBusy(true);
    try {
      // #66: the whole text is the prompt (up to 20,000 chars on the
      // server); only a short first line goes in the 500-char title.
      await postJson('/api/tasks', {
        title: taskTitleFromText(text),
        prompt: text,
        employeeId: effectiveEmployeeId,
        outward,
        confidential,
        modelOverrideId: effectiveModelOverrideId || null,
        flowEmployeeIds: flow.filter((id) => state.employees.some((e) => e.id === id)),
      });
      setText('');
      setFlow([]);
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
      <textarea
        rows={3}
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder={t.taskPlaceholder}
      />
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
          {(outward || confidential || modelOverrideId || flow.length > 0) && (
            <span className="badge">•</span>
          )}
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
        <div className="flow-picker">
          <span className="flow-label">{t.flowLabel}</span>
          {flow.length > 0 && (
            <ol className="flow-chips">
              {flow.map((id, i) => {
                const person = state.employees.find((e) => e.id === id);
                if (!person) return null;
                return (
                  <li key={`${id}-${i}`} className="flow-chip">
                    {i + 2}. {person.name}
                    <button
                      type="button"
                      className="link"
                      aria-label={t.flowRemove(person.name)}
                      onClick={() => setFlow(flow.filter((_, j) => j !== i))}
                    >
                      ×
                    </button>
                  </li>
                );
              })}
            </ol>
          )}
          <select
            value=""
            aria-label={t.flowLabel}
            onChange={(e) => {
              if (e.target.value) setFlow([...flow, e.target.value].slice(0, 7));
            }}
          >
            <option value="">{t.flowAdd}</option>
            {state.employees
              .filter((e) => e.id !== effectiveEmployeeId)
              .map((e) => (
                <option key={e.id} value={e.id}>
                  {e.name} · {e.title}
                </option>
              ))}
          </select>
          <p className="hint">{t.flowHint}</p>
        </div>
      </details>
      {(() => {
        // Round 22: warn before dispatch when the chosen employee's
        // specific model vanished from the account list. The task is
        // still sent exactly as chosen (never swapped) — the boss
        // decides whether to re-pick first. An override to another
        // brain does not use the specific model, so no warning then.
        const chosen = state.employees.find((e) => e.id === effectiveEmployeeId);
        const warning = state.modelWarnings?.find((w) => w.employeeId === effectiveEmployeeId);
        if (!warning || !chosen) return null;
        if (effectiveModelOverrideId && effectiveModelOverrideId !== chosen.defaultModelId) return null;
        return (
          <p className="hint svc-account-warn" role="alert">
            {t.svcModelsMissing(warning.employeeName, warning.modelName, warning.suggestions.join(', '))}
          </p>
        );
      })()}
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
  // Viewport width as state (not a ref read during render) so the
  // overflow pan cue re-renders when the window resizes.
  const [viewportWidth, setViewportWidth] = useState(0);
  useEffect(() => {
    const vp = viewportRef.current;
    if (!vp) return;
    const observer = new ResizeObserver(() => setViewportWidth(vp.clientWidth));
    observer.observe(vp);
    setViewportWidth(vp.clientWidth);
    return () => observer.disconnect();
  }, []);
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
        // Hug the framed tree (round 24): a fixed 72dvh canvas left a
        // large empty band above a three-level chart. Zoom/pan still
        // work inside; the cap keeps tall trees scrollable by pan.
        style={{ height: `min(72dvh, ${Math.round(height * 0.9) + 48}px)` }}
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
                  {(() => {
                    // Fixed-height card: the warning rides the model
                    // line itself instead of adding a clipped row.
                    const warning = state.modelWarnings?.find((w) => w.employeeId === employee.id);
                    return warning ? (
                      <small
                        className="svc-account-warn"
                        title={t.svcModelsMissing(
                          warning.employeeName,
                          warning.modelName,
                          warning.suggestions.join(', '),
                        )}
                      >
                        {modelName(employee.defaultModelId)} · {t.modelMissingShort(warning.modelName)}
                      </small>
                    ) : (
                      <small>{modelName(employee.defaultModelId)}</small>
                    );
                  })()}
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
        {(() => {
          // Readable-first framing can leave cards off both edges; say
          // so in the canvas instead of looking clipped/broken.
          const vpW = viewportWidth;
          const overflowLeft = transform.x < -8;
          const overflowRight = vpW > 0 && transform.x + width * transform.scale > vpW + 8;
          if (!overflowLeft && !overflowRight) return null;
          return (
            <>
              {overflowLeft && <span className="org-edge-fade left" aria-hidden="true" />}
              {overflowRight && <span className="org-edge-fade right" aria-hidden="true" />}
              <span className="org-pan-chip" aria-hidden="true">
                {overflowLeft ? '‹ ' : ''}
                {t.orgPanHint}
                {overflowRight ? ' ›' : ''}
              </span>
            </>
          );
        })()}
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

/**
 * Merge on-demand history pages with the pushed slice; pushed wins.
 * No size cap (#70): the pushed slice is bounded server-side and the
 * extra copies only grow through explicit search/paging, while a cap
 * silently dropped paged-in older tasks and left a dead Show-more.
 */
export function mergeTasks(base: Task[], fresher: Task[]): Task[] {
  const byId = new Map(base.map((task) => [task.id, task]));
  for (const task of fresher) {
    const existing = byId.get(task.id);
    // A full-text copy fetched for the detail view must not be
    // overwritten by the pushed preview of the SAME version (#69):
    // once status or updatedAt moved on, the stored copy is stale
    // (e.g. still "running") and the pushed preview must win so the
    // board updates and the drawer refetches the full text.
    if (
      existing &&
      !existing.historyTruncated &&
      task.historyTruncated &&
      existing.status === task.status &&
      existing.updatedAt === task.updatedAt
    ) {
      continue;
    }
    byId.set(task.id, task);
  }
  return [...byId.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

function TasksPanel({
  state,
  modelName,
  onChanged,
  panelAction,
  onActionHandled,
}: {
  state: OfficeState;
  modelName: (id: string | null) => string;
  onChanged: () => Promise<void>;
  panelAction?: { kind: string; taskId?: string; nonce: number } | null;
  /** #72: App clears the one-shot action so revisiting cannot re-run it. */
  onActionHandled?: (nonce: number) => void;
}) {
  const t = useT();
  const [query, setQuery] = useState('');
  const [employeeId, setEmployeeId] = useState('all');
  const [departmentId, setDepartmentId] = useState('all');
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
  // #70: paging owns its offset per column+filter. Counting loaded
  // tasks instead skipped rows whenever old search hits / routine
  // last-runs were already merged in.
  const [pageState, setPageState] = useState<Record<string, { offset: number; exhausted: boolean }>>({});
  const pageKey = (col: (typeof TASK_COLUMNS)[number]) => `${query.trim()}|${employeeId}|${col.key}`;
  const [loadingMore, setLoadingMore] = useState<string | null>(null);
  const [downloading, setDownloading] = useState<'json' | 'csv' | null>(null);
  const [downloadError, setDownloadError] = useState('');
  const downloadHistory = async (format: 'json' | 'csv') => {
    setDownloading(format);
    setDownloadError('');
    try {
      await downloadTaskHistory(format);
    } catch (err) {
      setDownloadError(String(err instanceof Error ? err.message : err));
    } finally {
      setDownloading(null);
    }
  };
  const filtering = query.trim() !== '' || employeeId !== 'all' || departmentId !== 'all';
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
  // #72: tell App to drop the action once taken; this panel unmounts
  // on tab change, so a kept action would re-run on every revisit.
  useEffect(() => {
    if (panelAction) onActionHandled?.(panelAction.nonce);
  }, [panelAction, onActionHandled]);
  const focusFetchedRef = useRef<string | null>(null);
  useEffect(() => {
    if (panelAction?.kind !== 'focus-task' || !panelAction.taskId) return;
    if (focusFetchedRef.current === panelAction.taskId) return;
    focusFetchedRef.current = panelAction.taskId;
    // No cancellation on panelAction clearing (#72): the fetch must
    // still land after App drops the one-shot action.
    fetchTask(panelAction.taskId)
      .then((full) => setExtraTasks((prev) => mergeTasks(prev, [full])))
      .catch(() => {
        /* detail drawer stays empty rather than showing a wrong task */
      });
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
      if (departmentId !== 'all' && task.departmentId !== departmentId) return false;
      if (!needle) return true;
      if (searchIds.has(task.id)) return true;
      return `${task.title} ${employeeById.get(task.employeeId)?.name ?? ''}`.toLowerCase().includes(needle);
    });
  }, [allTasks, employeeId, departmentId, query, employeeById, searchIds]);
  const columnTotal = (col: (typeof TASK_COLUMNS)[number]): number => {
    // Department filtering is local (loaded tasks only), so its
    // counts must come from the filtered list, not server totals.
    if (departmentId !== 'all') {
      return filtered.filter((x) => col.statuses.includes(x.status)).length;
    }
    const counts = filtering ? searchCounts : state.history?.taskCounts;
    if (counts) return col.statuses.reduce((sum, s) => sum + (counts[s] ?? 0), 0);
    return filtered.filter((x) => col.statuses.includes(x.status)).length;
  };
  const showMore = async (col: (typeof TASK_COLUMNS)[number], shownCount: number) => {
    const loadedInColumn = filtered.filter((x) => col.statuses.includes(x.status)).length;
    setVisibleLimit((prev) => ({ ...prev, [col.key]: shownCount + 30 }));
    const key = pageKey(col);
    if (loadedInColumn > shownCount || loadingMore || pageState[key]?.exhausted) return;
    setLoadingMore(col.key);
    try {
      // Scan from the newest in paging-owned steps (#70): pages may
      // repeat already-loaded tasks (pushed slice, search hits), so
      // keep going until 30 genuinely new ones arrive or the server
      // runs out — then hide the button instead of leaving a dead one.
      let offset = pageState[key]?.offset ?? 0;
      const known = new Set(allTasks.map((x) => x.id));
      const fetched: Task[] = [];
      let fresh = 0;
      let exhausted = false;
      for (let i = 0; i < 40 && fresh < 30; i += 1) {
        const page = await fetchTasksPage({
          q: query.trim() || undefined,
          employeeId: employeeId === 'all' ? undefined : employeeId,
          statuses: col.statuses,
          offset,
          limit: 30,
        });
        offset += page.tasks.length;
        if (page.tasks.length === 0) {
          exhausted = true;
          break;
        }
        for (const task of page.tasks) {
          fetched.push(task);
          if (!known.has(task.id)) {
            known.add(task.id);
            fresh += 1;
          }
        }
        if (page.tasks.length < 30) {
          exhausted = true;
          break;
        }
      }
      if (fetched.length > 0) setExtraTasks((prev) => mergeTasks(prev, fetched));
      setPageState((prev) => ({ ...prev, [key]: { offset, exhausted } }));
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
        <select
          value={departmentId}
          onChange={(e) => setDepartmentId(e.target.value)}
          aria-label={t.allDepartments}
        >
          <option value="all">{t.allDepartments}</option>
          {state.departments.map((d) => (
            <option key={d.id} value={d.id}>
              {d.name}
            </option>
          ))}
        </select>
        <button
          className="download-btn"
          onClick={() => void downloadHistory('csv')}
          disabled={downloading !== null || (state.history?.tasksTotal ?? state.tasks.length) === 0}
          title={
            (state.history?.tasksTotal ?? state.tasks.length) === 0
              ? t.downloadHistoryEmpty
              : t.downloadHistoryHint
          }
        >
          <Icon name="clipboard" /> {t.downloadHistoryCsv}
        </button>
        <button
          className="download-btn"
          onClick={() => void downloadHistory('json')}
          disabled={downloading !== null || (state.history?.tasksTotal ?? state.tasks.length) === 0}
          title={
            (state.history?.tasksTotal ?? state.tasks.length) === 0
              ? t.downloadHistoryEmpty
              : t.downloadHistoryHint
          }
        >
          <Icon name="clipboard" /> {t.downloadHistoryJson}
        </button>
        <button className="primary" onClick={() => setComposing(true)}>
          {t.newTask}
        </button>
      </div>
      {downloadError && (
        <p className="error banner" role="alert">
          {downloadError}
        </p>
      )}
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
                            {task.hopIndex !== undefined
                              ? ` · ${t.hopOf(task.hopIndex + 1, task.hopIndex + 1 + (task.flowEmployeeIds ?? []).length)}`
                              : ''}
                          </span>
                          <span className="task-card-meta dim">
                            {modelName(task.modelUsedId ?? task.modelOverrideId)} ·{' '}
                            {new Date(task.updatedAt).toLocaleString()}
                          </span>
                        </button>
                      );
                    })}
                    {(inColumn.length > tasks.length ||
                      (total > tasks.length && !pageState[pageKey(col)]?.exhausted)) && (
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
          <TaskDetail
            key={detail.id}
            state={state}
            task={detail}
            modelName={modelName}
            onChanged={onChanged}
            onOpenTask={(id) => {
              setDetailId(id);
              fetchTask(id)
                .then((full) => setExtraTasks((prev) => mergeTasks(prev, [full])))
                .catch(() => undefined);
            }}
          />
        </Drawer>
      )}
    </main>
  );
}

/** Chat-like conversation for a work chain: who passed what to whom. */
function ThreadView({ task }: { task: Task }) {
  const t = useT();
  const thread = task.thread ?? [];
  if (thread.length === 0) return null;
  return (
    <div className="thread">
      <h4>{t.threadTitle}</h4>
      <ol className="thread-list">
        {thread.map((m) => (
          <li key={m.id} className={`thread-msg kind-${m.kind}`}>
            <div className="thread-head">
              <strong>{m.kind === 'boss' ? t.threadBoss : m.fromName}</strong>
              {m.toName && <span className="thread-to"> → {m.toName}</span>}
              <time>{new Date(m.at).toLocaleString()}</time>
            </div>
            <p>{m.message}</p>
          </li>
        ))}
      </ol>
    </div>
  );
}

function TaskDetail({
  state,
  task,
  modelName,
  onChanged,
  onOpenTask,
}: {
  state: OfficeState;
  task: Task;
  modelName: (id: string | null) => string;
  onChanged: () => Promise<void>;
  /** #68: open the freshly redispatched task in this drawer. */
  onOpenTask?: (id: string) => void;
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
  const [redispatched, setRedispatched] = useState(false);
  const [redispatchNotice, setRedispatchNotice] = useState('');
  // #68: a successful redispatch opens the new task and locks this
  // button, so a second press cannot start a duplicate real run.
  const redispatch = async () => {
    if (busy || redispatched) return;
    setBusy(true);
    setActionError('');
    try {
      const created = await postJson<Task>(`/api/tasks/${task.id}/redispatch`, {});
      setRedispatched(true);
      setRedispatchNotice(t.dispatchedAgain);
      await onChanged();
      if (created?.id) onOpenTask?.(created.id);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : t.wizErrorGeneric);
    } finally {
      setBusy(false);
    }
  };
  const [passToId, setPassToId] = useState('');
  const [passNote, setPassNote] = useState('');
  const [passNotice, setPassNotice] = useState('');
  const canPass = task.status !== 'running' && task.status !== 'needs_verification';
  const pass = async () => {
    if (busy || !passToId) return;
    setBusy(true);
    setActionError('');
    try {
      const created = await postJson<Task>(`/api/tasks/${task.id}/pass`, {
        toEmployeeId: passToId,
        note: passNote,
      });
      const name = state.employees.find((e) => e.id === passToId)?.name ?? '';
      setPassNotice(t.passedNotice(name));
      await onChanged();
      if (created?.id) onOpenTask?.(created.id);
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
      {(task.hopIndex !== undefined || (task.flowEmployeeIds ?? []).length > 0) && (
        <p className="task-card-meta">
          {t.hopOf((task.hopIndex ?? 0) + 1, (task.hopIndex ?? 0) + 1 + (task.flowEmployeeIds ?? []).length)}
          {(task.flowEmployeeIds ?? []).length > 0 &&
            ` · ${t.flowNext(
              (task.flowEmployeeIds ?? [])
                .map((id) => state.employees.find((e) => e.id === id)?.name ?? '?')
                .join(' → '),
            )}`}
        </p>
      )}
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
            <button className="primary" disabled={busy || redispatched} onClick={() => void redispatch()}>
              {t.dispatchAgain}
            </button>
          )}
        </div>
      )}
      {redispatchNotice && (
        <p className="hint" role="status">
          {redispatchNotice}
        </p>
      )}
      {task.error && <p className="error">{task.error}</p>}
      {actionError && (
        <p className="error" role="alert">
          {actionError}
        </p>
      )}
      <ThreadView task={task} />
      {canPass && (
        <div className="pass-box">
          <h4>{t.passTo}</h4>
          <select value={passToId} onChange={(e) => setPassToId(e.target.value)} aria-label={t.passTo}>
            <option value="">{t.flowAdd}</option>
            {state.employees
              .filter((e) => e.id !== task.employeeId)
              .map((e) => (
                <option key={e.id} value={e.id}>
                  {e.name} · {e.title}
                </option>
              ))}
          </select>
          <input
            value={passNote}
            onChange={(e) => setPassNote(e.target.value)}
            placeholder={t.passNotePlaceholder}
            maxLength={2000}
          />
          <button className="primary" disabled={busy || !passToId} onClick={() => void pass()}>
            {t.passButton}
          </button>
          {passNotice && (
            <p className="hint" role="status">
              {passNotice}
            </p>
          )}
        </div>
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
  onActionHandled,
}: {
  state: OfficeState;
  onChanged: () => Promise<void>;
  panelAction?: { kind: string; taskId?: string; nonce: number } | null;
  /** #72: App clears the one-shot action so revisiting cannot re-run it. */
  onActionHandled?: (nonce: number) => void;
}) {
  const t = useT();
  const [editing, setEditing] = useState<Routine | 'new' | null>(null);
  const [handledNonce, setHandledNonce] = useState(0);
  if (panelAction && panelAction.nonce !== handledNonce) {
    setHandledNonce(panelAction.nonce);
    if (panelAction.kind === 'new-routine') setEditing('new');
  }
  // #72: tell App to drop the action once taken (see TasksPanel).
  useEffect(() => {
    if (panelAction) onActionHandled?.(panelAction.nonce);
  }, [panelAction, onActionHandled]);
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
                <p className="tile-desc" title={routine.prompt}>
                  {routine.prompt}
                </p>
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
                {(routine.skippedCount ?? 0) > 0 && routine.lastSkippedAt && (
                  <p className="routine-missed" role="status">
                    {routine.lastSkipReason === 'failed'
                      ? t.routineFailedStart(
                          routine.skippedCount ?? 0,
                          new Date(routine.lastSkippedAt).toLocaleString(),
                          routine.lastSkipError ?? '',
                        )
                      : t.routineSkipped(
                          routine.skippedCount ?? 0,
                          new Date(routine.lastSkippedAt).toLocaleString(),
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
  const approvalsEmpty = pending.length === 0 && needsCheck.length === 0;
  return (
    <main className={`panel wide-panel${approvalsEmpty ? ' approvals-empty' : ''}`}>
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
      {approvalsEmpty ? (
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
          <TaskDetail
            key={detail.id}
            state={state}
            task={detail}
            modelName={modelName}
            onChanged={onChanged}
            onOpenTask={(id) => setDetailId(id)}
          />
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
        // #96: empty means clear — send null, since undefined is
        // dropped from JSON and the old variable name would stay.
        apiKeyEnv: keyManaged ? undefined : apiKeyEnv.trim() || null,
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
                          <td className="col-model">
                            {modelName(employee.defaultModelId)}
                            {(() => {
                              const warning = state.modelWarnings?.find((w) => w.employeeId === employee.id);
                              return warning ? (
                                <>
                                  <br />
                                  <small className="svc-account-warn">
                                    {t.modelMissingShort(warning.modelName)}
                                  </small>
                                </>
                              ) : null;
                            })()}
                          </td>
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
  // #91: an internal service always runs its own configured model;
  // a specific-model choice there would be silently ignored.
  const brainInternal = state.models.find((m) => m.id === defaultModelId)?.internal ?? false;
  const chosenModelMissing =
    !brainInternal &&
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
  const [instructions, setInstructions] = useState(employee?.instructions ?? '');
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
      modelName: brainInternal ? '' : modelName.trim(),
      workspace,
      instructions,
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
              value={brainInternal ? '' : modelName}
              disabled={brainInternal}
              onChange={(e) => setModelName(e.target.value)}
              placeholder={t.empModelTypePlaceholder}
              aria-label={t.empModelName}
              list={!brainInternal && availableModels.length > 0 ? 'emp-model-options' : undefined}
              autoComplete="off"
            />
            {!brainInternal && availableModels.length > 0 && (
              <datalist id="emp-model-options">
                {availableModels.map((m) => (
                  <option key={m.id} value={m.id} label={m.label} />
                ))}
              </datalist>
            )}
            <span className="hint">
              {brainInternal
                ? t.empModelInternalHint
                : availableModels.length > 0
                  ? t.empModelNameHint
                  : t.empModelNone}
            </span>
            {!brainInternal && svcInfo?.modelsSupported && (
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
            {!brainInternal && svcInfo?.modelsError && (
              <span className="hint svc-account-warn">{svcInfo.modelsError}</span>
            )}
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
        <label>
          {t.empInstructions}
          <textarea
            value={instructions}
            maxLength={4000}
            rows={4}
            onChange={(e) => setInstructions(e.target.value)}
            placeholder={t.empInstructionsPlaceholder}
          />
          <span className="hint">{t.empInstructionsHint}</span>
        </label>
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

function AiServicePanel({
  state,
  locale,
  setup,
  onChanged,
  onOpenWizard,
  wizardOpening,
  onSetupChanged,
}: {
  state: OfficeState;
  locale: Locale;
  setup: SetupStatus | null;
  onChanged: () => Promise<void>;
  onOpenWizard: () => void;
  wizardOpening: boolean;
  onSetupChanged: () => Promise<void>;
}) {
  const t = useT();
  return (
    <main className="panel wide-panel">
      <Suspense
        fallback={
          <p className="hint" role="status">
            {t.loading}
          </p>
        }
      >
        <SubscriptionsPanel
          state={state}
          t={t}
          locale={locale}
          onChanged={onChanged}
          onSetupChanged={onSetupChanged}
        />
      </Suspense>
      <div className="actions ai-wizard-row">
        <button onClick={onOpenWizard} disabled={wizardOpening} aria-busy={wizardOpening}>
          {wizardOpening ? t.openingPanel : setup?.configured ? t.aiChangeButton : t.aiSetUpButton}
        </button>
        <span className="hint">{t.aiServiceHint}</span>
      </div>
      <details className="advanced">
        <summary>{t.allBrainsAdvanced}</summary>
        <ModelsPanel state={state} onChanged={onChanged} />
      </details>
    </main>
  );
}
