import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { OfficeState } from '../shared/types';
import { SERVICES, filterCatalog, type ServiceCategory, type ServiceId } from '../shared/services';
import {
  DEFAULT_THEME,
  THEME_PRESETS,
  themeFromState,
  validateTheme,
  type BuildingShape,
  type OfficeTheme,
} from '../shared/theme';
import { deleteJson, patchJson, postJson, type SetupStatus } from './api';
import { MESSAGES, type Locale } from './i18n';
import { Icon } from './Icon';
import { useT } from './locale';
import { categoryLabel, statusText, useServices } from './servicesLite';

/**
 * First-run setup wizard + theme/scenery studio. Both are opened on
 * demand, so they ship as a lazy chunk instead of weighing down
 * first paint for every returning user.
 */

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

export function SetupWizard({
  setup,
  hasCompany: hasCompanyProp,
  existingInstall: existingInstallProp,
  onClose,
  onMounted,
  onDone,
  canSample,
  onSampleTask,
}: {
  setup: SetupStatus | null;
  hasCompany: boolean;
  existingInstall: boolean;
  onClose: () => void;
  /** Fired once mounted so the opener can clear its Opening… state. */
  onMounted?: () => void;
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
  useEffect(() => {
    onMounted?.();
    // Mount signal only; a new callback identity must not re-fire it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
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
                    {info?.status === 'not-installed' && (
                      <p className="hint">
                        <Icon name="alert" size={13} /> {locale === 'zh-TW' ? def.howZh : def.howEn}
                      </p>
                    )}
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

export function ThemeStudio({
  state,
  locale,
  onClose,
  onMounted,
  onError,
  onNotice,
}: {
  state: OfficeState;
  locale: Locale;
  onClose: () => void;
  /** Fired once mounted so the opener can clear its Opening… state. */
  onMounted?: () => void;
  onError: (message: string) => void;
  onNotice: (message: string) => void;
}) {
  const t = useT();
  useEffect(() => {
    onMounted?.();
    // Mount signal only; a new callback identity must not re-fire it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // Esc closes like every other drawer/picker (round 14 screenshot
  // pass: it stayed open over the page, including on phones).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.isComposing && e.keyCode !== 229) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  const serverTheme = themeFromState(state.theme);
  // Local preview while dragging a colour (#33): the picker fires
  // continuously, so preview locally and save once after a short pause
  // instead of rewriting state + audit + broadcast on every drag step.
  const [theme, setTheme] = useState<OfficeTheme>(serverTheme);
  const [pasteText, setPasteText] = useState('');
  const [designName, setDesignName] = useState('');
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
  const shapePatch = useCallback(
    (partial: Partial<BuildingShape>, continuous = false) => {
      const current = pendingTheme() ?? theme;
      patch({ shape: { ...current.shape, ...partial } }, continuous);
    },
    [patch, pendingTheme, theme],
  );
  const sliderRow = (
    label: string,
    value: number,
    min: number,
    max: number,
    step: number,
    apply: (next: number) => void,
  ) => (
    <div className="theme-row">
      <span>{label}</span>
      <span className="theme-slider">
        <input
          type="range"
          min={min}
          max={max}
          step={step}
          value={value}
          aria-label={label}
          onChange={(event) => apply(Number(event.target.value))}
        />
        <strong>{step < 1 ? value.toFixed(2).replace(/0$/, '') : value}</strong>
      </span>
    </div>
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
            onClick={() =>
              void save({ ...preset.theme, roofSignText: theme.roofSignText, shape: theme.shape })
            }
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
      <h4>{t.themeShape}</h4>
      <p className="muted">{t.themeShapeHint}</p>
      {segment(
        t.shapeBase,
        theme.shape.base,
        [
          { value: 'plinth', label: t.basePlinth },
          { value: 'planet', label: t.basePlanet },
          { value: 'island', label: t.baseIsland },
          { value: 'hull', label: t.baseHull },
          { value: 'platform', label: t.basePlatform },
        ],
        (base) => shapePatch({ base }),
      )}
      {segment(
        t.shapeRoof,
        theme.shape.roof,
        [
          { value: 'pergola', label: t.roofPergola },
          { value: 'dome', label: t.roofDome },
          { value: 'castle', label: t.roofCastle },
          { value: 'spire', label: t.roofSpire },
          { value: 'sail', label: t.roofSail },
          { value: 'antenna', label: t.roofAntenna },
          { value: 'none', label: t.roofNone },
        ],
        (roof) => shapePatch({ roof }),
      )}
      {segment(
        t.shapePillars,
        theme.shape.pillars,
        [
          { value: 'wood', label: t.pillarsWood },
          { value: 'stone', label: t.pillarsStone },
          { value: 'metal', label: t.pillarsMetal },
          { value: 'none', label: t.pillarsNone },
        ],
        (pillars) => shapePatch({ pillars }),
      )}
      {sliderRow(t.shapeTowers, theme.shape.towers, 0, 4, 1, (towers) => shapePatch({ towers }))}
      {theme.shape.towers > 0 &&
        sliderRow(t.shapeTowerHeight, theme.shape.towerHeight, 0.6, 1.8, 0.05, (towerHeight) =>
          shapePatch({ towerHeight }, true),
        )}
      {sliderRow(t.shapeSpires, theme.shape.spires, 0, 6, 1, (spires) => shapePatch({ spires }))}
      <div className="theme-row">
        <span>{t.shapeRing}</span>
        <span className="segmented">
          <button
            type="button"
            className={theme.shape.ring ? 'segment active' : 'segment'}
            onClick={() => shapePatch({ ring: true })}
          >
            {t.ringOn}
          </button>
          <button
            type="button"
            className={!theme.shape.ring ? 'segment active' : 'segment'}
            onClick={() => shapePatch({ ring: false })}
          >
            {t.ringOff}
          </button>
        </span>
      </div>
      {theme.shape.ring &&
        sliderRow(t.shapeRingTilt, theme.shape.ringTilt, -40, 40, 1, (ringTilt) =>
          shapePatch({ ringTilt }, true),
        )}
      {colorRow(
        t.shapeBaseColor,
        theme.shape.baseColor,
        ['#2e6f9e', '#b9cfa4', '#7d6a55', '#6b4a2f', '#5a6472', '#c96f2e', '#e8a0b4'],
        (baseColor, continuous) => shapePatch({ baseColor }, continuous),
      )}
      {colorRow(
        t.shapeRoofColor,
        theme.shape.roofColor,
        ['#a8d8ea', '#9a958c', '#f2ead8', '#c8d2dc', '#a8763e', '#7c5cff', '#b5654d'],
        (roofColor, continuous) => shapePatch({ roofColor }, continuous),
      )}
      {theme.shape.ring &&
        colorRow(
          t.shapeRingColor,
          theme.shape.ringColor,
          ['#e8d9b0', '#ffd9ec', '#b8e6ff', '#c9b8ff', '#ffe5b4'],
          (ringColor, continuous) => shapePatch({ ringColor }, continuous),
        )}
      <h4>{t.themeMyDesigns}</h4>
      {(state.themePresets ?? []).length === 0 && <p className="muted">{t.themeNoDesigns}</p>}
      <div className="preset-grid">
        {(state.themePresets ?? []).map((preset) => (
          <span key={preset.id} className="preset-card saved-design">
            <button
              type="button"
              className="saved-design-apply"
              onClick={() => void save({ ...preset.theme })}
            >
              <span className="preset-swatches">
                {[
                  preset.theme.shape.baseColor,
                  preset.theme.shape.roofColor,
                  preset.theme.frameColor,
                  preset.theme.groundColor,
                ].map((color, i) => (
                  <i key={i} style={{ background: color }} />
                ))}
              </span>
              <strong>{preset.name}</strong>
            </button>
            <button
              type="button"
              className="ghost saved-design-delete"
              aria-label={`${t.themeDesignDeleted(preset.name)}`}
              onClick={() => {
                // #92: one press must not lose a saved design.
                if (!window.confirm(t.themeDesignDeleteConfirm(preset.name))) return;
                void deleteJson(`/api/theme/presets/${preset.id}`)
                  .then(() => onNotice(t.themeDesignDeleted(preset.name)))
                  .catch((error: Error) => onError(error.message));
              }}
            >
              ✕
            </button>
          </span>
        ))}
      </div>
      <div className="theme-row">
        <input
          value={designName}
          maxLength={60}
          placeholder={t.themeDesignName}
          aria-label={t.themeDesignName}
          onChange={(event) => setDesignName(event.target.value)}
        />
        <button
          type="button"
          className="ghost"
          disabled={!designName.trim()}
          onClick={() => {
            const name = designName.trim();
            const existing = (state.themePresets ?? []).find(
              (preset) => preset.name.toLowerCase() === name.toLowerCase(),
            );
            if (existing && !window.confirm(t.themeDesignReplaceConfirm(existing.name))) return;
            void flushSave()
              // #92: the server refuses a same-name replace without this
              // explicit confirm, which is only sent after the dialog above.
              .then(() =>
                postJson('/api/theme/presets', existing ? { name, confirmReplace: true } : { name }),
              )
              .then(() => {
                setDesignName('');
                onNotice(t.themeDesignSaved(name));
              })
              .catch((error: Error) => onError(error.message));
          }}
        >
          {t.themeSaveDesign}
        </button>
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
