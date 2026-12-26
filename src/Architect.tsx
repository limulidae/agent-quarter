import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  ARCHITECT_CHAT_TIMEOUT_MS,
  fetchArchitectBrains,
  getJson,
  postJson,
  type ArchitectBrains,
} from './api';
import { Icon } from './Icon';
import { useT } from './locale';
import type { Messages } from './i18n';
import { describeCron } from '../shared/schedule';

/**
 * AI architect chat: the boss runs the company by talking. The AI
 * proposes a structured plan, the preview diff renders inside the
 * chat, and nothing applies until Approve is tapped here. Manual
 * editing remains one tap away for anything the AI cannot express.
 */

interface PreviewConsequence {
  code: string;
  names: string[];
}

interface PreviewOp {
  index: number;
  group: 'org' | 'people' | 'routines' | 'office' | 'tasks';
  kind: string;
  params: Record<string, string>;
  consequences: PreviewConsequence[];
  warning?: string;
}

interface ChatPlan {
  id: string;
  preview: PreviewOp[];
  selected: Set<number>;
  status: 'pending' | 'applied' | 'rejected' | 'superseded';
}

interface ChatMessage {
  role: 'user' | 'assistant';
  content: string;
  plan?: ChatPlan;
  error?: boolean;
}

interface ChatResponse {
  demo: boolean;
  noBrain?: boolean;
  reply: string | null;
  planError?: string;
  plan: { id: string; preview: PreviewOp[] } | null;
  /** #83: planning runs as a server job; POST returns this id promptly. */
  jobId?: string;
  status?: 'pending' | 'done' | 'error';
  error?: string;
}

/**
 * The in-flight planning job, kept in sessionStorage so a reload (or a
 * closed-and-reopened tab in the same session) can still collect the
 * finished plan while the job lives on the server (#83).
 */
const ARCH_JOB_KEY = 'aq-arch-job';
function rememberJob(jobId: string, message: string): void {
  try {
    sessionStorage.setItem(ARCH_JOB_KEY, JSON.stringify({ jobId, message }));
  } catch {
    /* private mode: the mounted chat still polls */
  }
}
function forgetJob(): void {
  try {
    sessionStorage.removeItem(ARCH_JOB_KEY);
  } catch {
    /* nothing to clear */
  }
}
function rememberedJob(): { jobId: string; message: string } | null {
  try {
    const raw = sessionStorage.getItem(ARCH_JOB_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { jobId?: unknown; message?: unknown };
    return typeof parsed.jobId === 'string'
      ? { jobId: parsed.jobId, message: typeof parsed.message === 'string' ? parsed.message : '' }
      : null;
  } catch {
    return null;
  }
}

function opLabel(t: Messages, op: PreviewOp): string {
  const p = op.params;
  switch (op.kind) {
    case 'create_department':
      return t.archOpCreateDepartment(p);
    case 'update_department':
      return t.archOpUpdateDepartment(p);
    case 'delete_department':
      return t.archOpDeleteDepartment(p);
    case 'create_employee':
      return t.archOpCreateEmployee({ ...p, manager: p.manager === 'the boss' ? t.boss : p.manager });
    case 'update_employee':
      return t.archOpUpdateEmployee(p);
    case 'delete_employee':
      return t.archOpDeleteEmployee(p);
    case 'create_routine':
      return t.archOpCreateRoutine({
        ...p,
        cron: describeCron(p.cron, {
          everyHour: t.schedEveryHour,
          everyHourAt: t.schedEveryHourAt,
          dailyAt: t.schedDailyAt,
          weekdaysAt: t.schedWeekdaysAt,
          weeklyAt: t.schedWeeklyAt,
          timesDaily: t.schedTimesDaily,
          custom: t.schedCustom,
          dayNames: t.dayNames,
        }),
      });
    case 'update_routine':
      return t.archOpUpdateRoutine(p);
    case 'delete_routine':
      return t.archOpDeleteRoutine(p);
    case 'set_theme':
      return t.archOpSetTheme(p);
    case 'save_theme_preset':
      return t.archOpSaveThemePreset(p);
    case 'set_company_name':
      return t.archOpSetCompanyName(p);
    case 'dispatch_task':
      return t.archOpDispatchTask(p);
    case 'cancel_task':
      return t.archOpCancelTask(p);
    default:
      return op.kind;
  }
}

function consequenceLabel(t: Messages, c: PreviewConsequence): string {
  const names = c.names.join(', ');
  switch (c.code) {
    case 'deleted-employees':
      return t.archConsDeletedEmployees(names);
    case 'cancelled-tasks':
      return t.archConsCancelledTasks(names);
    case 'moved-tasks':
      return t.archConsMovedTasks(names);
    case 'disabled-routines':
      return t.archConsDisabledRoutines(names);
    case 'reassigned-reports':
      return t.archConsReassignedReports(names);
    case 'kept-confidential':
      return t.archConsKeptConfidential(names);
    default:
      return t.archConsReportsMoveUp(names);
  }
}

function warningLabel(t: Messages, warning: string, params?: Record<string, string>): string {
  switch (warning) {
    case 'delete':
      return t.archWarnDelete;
    case 'model-missing':
      return t.archWarnModelMissing(params?.model ?? '');
    case 'brain-change':
      return t.archWarnBrain;
    case 'routine-enabled':
      return t.archWarnRoutineEnabled;
    case 'outward':
      return t.archWarnOutward;
    case 'confidential':
      return t.archWarnConfidential;
    default:
      return t.archWarnDispatch;
  }
}

const GROUP_ORDER: PreviewOp['group'][] = ['org', 'people', 'routines', 'office', 'tasks'];

export function ArchitectChat({
  open,
  onClose,
  onChanged,
  onOpenServices,
  onManual,
}: {
  /** #86: App keeps this mounted after first open; closed renders nothing. */
  open: boolean;
  onClose: () => void;
  onChanged: () => Promise<void> | void;
  onOpenServices: () => void;
  onManual: (target: 'settings' | 'routines' | 'theme') => void;
}) {
  const t = useT();
  const [brains, setBrains] = useState<ArchitectBrains | null>(null);
  const [brainId, setBrainId] = useState<string>('');
  const [messages, setMessages] = useState<ChatMessage[]>([{ role: 'assistant', content: t.archGreeting }]);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [undoBusy, setUndoBusy] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const resumedRef = useRef(false);

  const refreshBrains = async () => {
    try {
      const report = await fetchArchitectBrains();
      setBrains(report);
      setBrainId((current) => current || report.defaultBrainId || '');
    } catch {
      setBrains({ demo: false, brains: [], defaultBrainId: null, undo: null });
    }
  };

  // Reopening refreshes brains/undo and refocuses; the conversation,
  // draft input, and any pending plan survive because App keeps this
  // component mounted while closed (#86).
  useEffect(() => {
    if (!open) return;
    void refreshBrains();
    inputRef.current?.focus();
  }, [open]);

  // #83: after a reload, collect a planning job started before it.
  useEffect(() => {
    if (resumedRef.current) return;
    resumedRef.current = true;
    const remembered = rememberedJob();
    if (!remembered) return;
    setBusy(true);
    if (remembered.message) {
      setMessages((prev) => [...prev, { role: 'user', content: remembered.message }]);
    }
    void pollJob(remembered.jobId)
      .then((res) => showResult(res))
      .catch((err: unknown) => {
        setMessages((prev) => [
          ...prev,
          {
            role: 'assistant',
            content: String(err instanceof Error ? err.message : err),
            error: true,
          },
        ]);
      })
      .finally(() => setBusy(false));
    // pollJob/showResult are stable closures over setState and t.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages, busy]);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.isComposing) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  const pendingPlan = [...messages].reverse().find((m) => m.plan?.status === 'pending')?.plan;
  const usableBrains = brains?.brains.filter((b) => b.usable) ?? [];
  // Known dead-end: no usable planning brain (or demo). Chips/input would
  // only earn the same no-brain reply, so disable them and let the
  // "Open AI service" call to action be the one clear next step.
  const noBrain = brains !== null && (brains.demo || usableBrains.length === 0);
  const blockedBrains = brains?.brains.filter((b) => !b.usable) ?? [];

  /**
   * Poll a planning job until it finishes (#83). The overall bound
   * matches the server's planning budget plus margin; a 404 means the
   * job expired or the app restarted, and transient network failures
   * (server restarting) are retried inside the same bound.
   */
  async function pollJob(jobId: string): Promise<ChatResponse> {
    const deadline = Date.now() + ARCHITECT_CHAT_TIMEOUT_MS;
    for (;;) {
      try {
        const res = await getJson<ChatResponse>(`/api/architect/chat/${encodeURIComponent(jobId)}`);
        if (res.status === 'done') {
          forgetJob();
          return res;
        }
        if (res.status === 'error') {
          forgetJob();
          throw new Error(res.error ?? t.archPlanTimeout);
        }
      } catch (err) {
        if ((err as Error & { status?: number }).status === 404) {
          forgetJob();
          throw err;
        }
        if (err instanceof Error && err.message && !(err instanceof TypeError)) {
          // A definite server answer (not a network drop) ends polling,
          // except the per-request timeout, which is worth retrying.
          if (!/took too long to answer/.test(err.message)) throw err;
        }
      }
      if (Date.now() >= deadline) throw new Error(t.archPlanTimeout);
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 1500));
    }
  }

  function showResult(res: ChatResponse) {
    if (res.demo) {
      setMessages((prev) => [...prev, { role: 'assistant', content: t.archDemo }]);
      return;
    }
    if (res.noBrain) {
      setMessages((prev) => [...prev, { role: 'assistant', content: t.archNoBrain }]);
      return;
    }
    const plan: ChatPlan | undefined = res.plan
      ? {
          id: res.plan.id,
          preview: res.plan.preview,
          selected: new Set(res.plan.preview.map((op) => op.index)),
          status: 'pending',
        }
      : undefined;
    setMessages((prev) => [
      ...prev.map((m) =>
        plan && m.plan?.status === 'pending'
          ? { ...m, plan: { ...m.plan, status: 'superseded' as const } }
          : m,
      ),
      {
        role: 'assistant',
        content: [res.reply, res.planError].filter(Boolean).join('\n') || 'Okay.',
        plan,
      },
    ]);
  }

  async function send(text: string) {
    const message = text.trim();
    if (!message || busy) return;
    setInput('');
    setBusy(true);
    const history = messages
      .filter((m) => !m.error)
      .slice(-12)
      .map((m) => ({ role: m.role, content: m.content.slice(0, 4000) }));
    setMessages((prev) => [...prev, { role: 'user', content: message }]);
    try {
      const started = await postJson<ChatResponse>('/api/architect/chat', {
        message,
        brainId: brainId || undefined,
        history,
        pendingPlanId: pendingPlan?.id,
      });
      // Demo / no-brain answers come back immediately; a real planning
      // call returns a job id to poll (#83). Closing the chat meanwhile
      // is safe: this component stays mounted and the answer lands in
      // the conversation (#86).
      if (!started.jobId) {
        showResult(started);
        return;
      }
      rememberJob(started.jobId, message);
      showResult(await pollJob(started.jobId));
    } catch (err) {
      setMessages((prev) => [
        ...prev,
        {
          role: 'assistant',
          content: String(err instanceof Error ? err.message : err),
          error: true,
        },
      ]);
    } finally {
      setBusy(false);
      inputRef.current?.focus();
    }
  }

  async function decide(plan: ChatPlan, approve: boolean) {
    if (busy) return;
    setBusy(true);
    try {
      if (!approve) {
        await postJson('/api/architect/reject', { planId: plan.id });
        setMessages((prev) => [
          ...prev.map((m) =>
            m.plan?.id === plan.id ? { ...m, plan: { ...m.plan, status: 'rejected' as const } } : m,
          ),
          { role: 'assistant', content: t.archRejected },
        ]);
        return;
      }
      const res = await postJson<{ applied: number; taskNotes: string[] }>('/api/architect/apply', {
        planId: plan.id,
        selected: [...plan.selected],
      });
      const notes = res.taskNotes.filter((n) => n.includes('failed'));
      setMessages((prev) => [
        ...prev.map((m) =>
          m.plan?.id === plan.id ? { ...m, plan: { ...m.plan, status: 'applied' as const } } : m,
        ),
        {
          role: 'assistant',
          content: [t.archApplied(res.applied), ...notes].join('\n'),
          error: notes.length > 0,
        },
      ]);
      await onChanged();
      await refreshBrains();
    } catch (err) {
      // #100: the server refused because new work would be affected
      // and returned the updated preview — show THAT for approval
      // instead of a dead-end error.
      const data = (err as { data?: { preview?: PreviewOp[] } })?.data;
      if (data?.preview?.length) {
        const fresh = data.preview;
        setMessages((prev) => [
          ...prev.map((m) =>
            m.plan?.id === plan.id
              ? {
                  ...m,
                  plan: {
                    ...m.plan,
                    preview: m.plan.preview.map((op) => fresh.find((f) => f.index === op.index) ?? op),
                  },
                }
              : m,
          ),
          { role: 'assistant', content: t.archPreviewUpdated, error: true },
        ]);
      } else {
        setMessages((prev) => [
          ...prev,
          {
            role: 'assistant',
            content: String(err instanceof Error ? err.message : err),
            error: true,
          },
        ]);
      }
    } finally {
      setBusy(false);
    }
  }

  async function undo() {
    if (undoBusy || !window.confirm(t.archUndoConfirm)) return;
    setUndoBusy(true);
    try {
      await postJson('/api/architect/undo', {});
      setMessages((prev) => [...prev, { role: 'assistant', content: t.archUndone }]);
      await onChanged();
      await refreshBrains();
    } catch (err) {
      setMessages((prev) => [
        ...prev,
        { role: 'assistant', content: String(err instanceof Error ? err.message : err), error: true },
      ]);
    } finally {
      setUndoBusy(false);
    }
  }

  const groupLabel = (group: PreviewOp['group']) =>
    ({
      org: t.archGroupOrg,
      people: t.archGroupPeople,
      routines: t.archGroupRoutines,
      office: t.archGroupOffice,
      tasks: t.archGroupTasks,
    })[group];

  // #86: closed renders nothing at all — no overlay, no focus trap, no
  // Esc/click interception — while App keeps the state above alive.
  if (!open) return null;
  return createPortal(
    <div className="arch-overlay" onClick={onClose}>
      <section
        className="arch-card"
        role="dialog"
        aria-modal="true"
        aria-label={t.archTitle}
        onClick={(event) => event.stopPropagation()}
      >
        <header className="arch-head">
          <div>
            <h2>
              <Icon name="sparkles" /> {t.archTitle}
            </h2>
            <p>{t.archHint}</p>
          </div>
          <button type="button" className="ghost" onClick={onClose} aria-label={t.close}>
            ✕
          </button>
        </header>

        <div className="arch-toolbar">
          <label>
            {t.archBrain}
            <select value={brainId} onChange={(event) => setBrainId(event.target.value)}>
              {usableBrains.map((brain) => (
                <option key={brain.id} value={brain.id}>
                  {brain.name}
                </option>
              ))}
              {blockedBrains.map((brain) => (
                <option key={brain.id} value={brain.id} disabled title={brain.blockedReason ?? undefined}>
                  {brain.name}
                </option>
              ))}
              {usableBrains.length === 0 && <option value="">{t.none}</option>}
            </select>
          </label>
          {brains?.undo && (
            <button type="button" className="ghost" disabled={undoBusy} onClick={() => void undo()}>
              {t.archUndo}
            </button>
          )}
        </div>

        <div className="arch-messages" ref={scrollRef}>
          {messages.map((message, i) => (
            <div key={i} className={`arch-msg ${message.role}${message.error ? ' error' : ''}`}>
              <div className="arch-bubble">{message.content}</div>
              {message.plan && (
                <div className={`arch-plan ${message.plan.status}`}>
                  <h3>{t.archPreviewTitle(message.plan.preview.length)}</h3>
                  {message.plan.status === 'pending' && <p className="hint">{t.archSelectHint}</p>}
                  {GROUP_ORDER.map((group) => {
                    const ops = message.plan!.preview.filter((op) => op.group === group);
                    if (ops.length === 0) return null;
                    return (
                      <div key={group} className="arch-group">
                        <h4>{groupLabel(group)}</h4>
                        {ops.map((op) => (
                          <label key={op.index} className="arch-op">
                            <input
                              type="checkbox"
                              disabled={message.plan!.status !== 'pending'}
                              checked={message.plan!.selected.has(op.index)}
                              onChange={(event) => {
                                const plan = message.plan!;
                                const selected = new Set(plan.selected);
                                if (event.target.checked) selected.add(op.index);
                                else selected.delete(op.index);
                                setMessages((prev) =>
                                  prev.map((m) =>
                                    m.plan?.id === plan.id ? { ...m, plan: { ...plan, selected } } : m,
                                  ),
                                );
                              }}
                            />
                            <span>
                              {opLabel(t, op)}
                              {op.warning && (
                                <span className="arch-warning">{warningLabel(t, op.warning, op.params)}</span>
                              )}
                              {op.params.oldPrompt && (
                                <span className="arch-prompt">
                                  <span className="arch-prompt-label">{t.archOldPromptLabel}</span>
                                  {op.params.oldPrompt}
                                </span>
                              )}
                              {op.params.instructions && (
                                <span className="arch-prompt">
                                  <span className="arch-prompt-label">{t.archInstructionsLabel}</span>
                                  {op.params.instructions}
                                </span>
                              )}
                              {op.params.prompt && (
                                <span className="arch-prompt">
                                  <span className="arch-prompt-label">{t.archPromptLabel}</span>
                                  {op.params.prompt}
                                </span>
                              )}
                              {(op.params.outward === 'true' || op.params.confidential === 'true') && (
                                <span className="arch-flags">
                                  {op.params.outward === 'true' && (
                                    <span className="arch-warning">{t.archFlagOutward}</span>
                                  )}
                                  {op.params.confidential === 'true' && (
                                    <span className="arch-warning">{t.archFlagConfidential}</span>
                                  )}
                                </span>
                              )}
                              {op.consequences.map((c) => (
                                <span key={c.code} className="arch-consequence">
                                  {consequenceLabel(t, c)}
                                </span>
                              ))}
                            </span>
                          </label>
                        ))}
                      </div>
                    );
                  })}
                  {message.plan.status === 'pending' && (
                    <>
                      <div className="arch-plan-actions">
                        <button
                          type="button"
                          className="primary"
                          disabled={busy || message.plan.selected.size === 0}
                          onClick={() => void decide(message.plan!, true)}
                        >
                          {t.archApprove(message.plan.selected.size)}
                        </button>
                        <button
                          type="button"
                          className="ghost"
                          disabled={busy}
                          onClick={() => void decide(message.plan!, false)}
                        >
                          {t.archReject}
                        </button>
                      </div>
                      <div className="arch-manual">
                        <span>{t.archManualInstead}:</span>
                        <button type="button" className="ghost small" onClick={() => onManual('settings')}>
                          {t.tabSettings}
                        </button>
                        <button type="button" className="ghost small" onClick={() => onManual('routines')}>
                          {t.tabRoutines}
                        </button>
                        <button type="button" className="ghost small" onClick={() => onManual('theme')}>
                          {t.themeStudio}
                        </button>
                      </div>
                    </>
                  )}
                </div>
              )}
            </div>
          ))}
          {busy && (
            <div className="arch-msg assistant">
              <div className="arch-bubble arch-thinking">{t.archThinking}</div>
            </div>
          )}
          {noBrain && (
            <button type="button" className="primary arch-services-btn" onClick={onOpenServices}>
              {t.archOpenServices}
            </button>
          )}
        </div>

        <div className="arch-chips">
          {[t.archEx1, t.archEx2, t.archEx3, t.archEx4].map((example) => (
            <button
              key={example}
              type="button"
              className="chip"
              disabled={busy || noBrain}
              title={noBrain ? t.archNoBrain : undefined}
              onClick={() => void send(example)}
            >
              {example}
            </button>
          ))}
        </div>

        <form
          className="arch-input-row"
          onSubmit={(event) => {
            event.preventDefault();
            void send(input);
          }}
        >
          <textarea
            ref={inputRef}
            value={input}
            rows={2}
            maxLength={2000}
            disabled={noBrain}
            placeholder={noBrain ? t.archNoBrain : t.archPlaceholder}
            onChange={(event) => setInput(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                void send(input);
              }
            }}
          />
          <button type="submit" className="primary" disabled={busy || noBrain || !input.trim()}>
            <Icon name="send" /> {t.archSend}
          </button>
        </form>
      </section>
    </div>,
    document.body,
  );
}
