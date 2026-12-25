import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  CATALOG_PAGE_SIZE,
  SERVICES,
  filterCatalog,
  popularSuggestions,
  serviceDef,
  type ServiceCategory,
  type ServiceDef,
  type ServiceId,
} from '../shared/services';
import type { ModelConfig, OfficeState } from '../shared/types';
import { fetchServices, postJson, refreshServiceModels, type ServiceInfo, type ServicesReport } from './api';
import type { Locale, Messages } from './i18n';
import { Icon } from './Icon';

/**
 * "Your AI subscriptions" — every service the user has, as cards they can
 * connect side by side. Status is honest: installed is not signed in, and
 * the Test button says exactly what it did (and did not) prove.
 */

export function useServices(): {
  report: ServicesReport | null;
  refresh: () => Promise<void>;
  setReport: (report: ServicesReport) => void;
} {
  const [report, setReport] = useState<ServicesReport | null>(null);
  const refresh = useCallback(async () => {
    try {
      setReport(await fetchServices());
    } catch {
      /* older server: cards render from definitions alone */
    }
  }, []);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void refresh();
  }, [refresh]);
  return { report, refresh, setReport };
}

export function statusText(t: Messages, info: ServiceInfo | undefined, def?: ServiceDef): string {
  switch (info?.status) {
    case 'verified':
      return t.svcVerified;
    case 'joined-unverified':
      return def?.kind === 'api' ? t.svcJoinedApi : t.svcJoinedCli;
    case 'test-failed':
      return t.svcTestFailed;
    case 'installed':
      return t.svcInstalled;
    case 'not-installed':
      return t.svcNotInstalled;
    case 'demo':
      return t.svcDemoOn;
    default:
      return t.svcNotJoined;
  }
}

export function isJoinedStatus(status: string | undefined): boolean {
  return status === 'verified' || status === 'joined-unverified' || status === 'test-failed';
}

export function serviceNameForModel(model: ModelConfig): string | null {
  const def = SERVICES.find((s) => s.modelId === model.id);
  return def?.name ?? null;
}

/** Group brains for pickers: connected services first, then the rest, demo last. */
export function groupBrains(
  models: ModelConfig[],
  report: ServicesReport | null,
): { joined: ModelConfig[]; other: ModelConfig[]; demo: ModelConfig[] } {
  const joinedIds = new Set(
    (report?.services ?? []).filter((s) => isJoinedStatus(s.status)).map((s) => s.modelId),
  );
  // Without a report yet, svc-* entries only exist once joined.
  if (!report) for (const m of models) if (m.id.startsWith('svc-')) joinedIds.add(m.id);
  const joined: ModelConfig[] = [];
  const other: ModelConfig[] = [];
  const demo: ModelConfig[] = [];
  for (const model of models) {
    if (model.adapter === 'mock') demo.push(model);
    else if (joinedIds.has(model.id)) joined.push(model);
    else other.push(model);
  }
  return { joined, other, demo };
}

/** Account facts the CLI reported about itself — shown, never guessed. */
export function AccountLines({
  info,
  t,
  locale,
}: {
  info: ServiceInfo | undefined;
  t: Messages;
  locale: Locale;
}) {
  const account = info?.account;
  // #60: account facts exist only for added services; a merely
  // detected program shows "installed — not added yet" and Add.
  if (!info?.installed || !isJoinedStatus(info.status)) return null;
  const fmtDate = (iso?: string) =>
    iso ? new Date(iso).toLocaleDateString(locale === 'zh-TW' ? 'zh-TW' : 'en-US') : '';
  return (
    <>
      {account?.signedIn ? (
        <p className="tile-meta svc-account">
          {t.svcAccountSignedIn(account.email ?? '', account.plan ?? '')}
        </p>
      ) : account?.signedIn === false ? (
        <p className="tile-meta svc-account-warn">{t.svcAccountSignedOut}</p>
      ) : (
        <p className="tile-meta">{t.svcAccountUnknown}</p>
      )}
      {account?.loginExpiresAt && (
        <p className="tile-meta">{t.svcLoginExpires(fmtDate(account.loginExpiresAt))}</p>
      )}
      {account?.providers && account.providers.length > 0 && (
        <p className="tile-meta">{t.svcProviders(account.providers.join(', '))}</p>
      )}
      {(account?.quota ?? []).map((q) => (
        <p key={q.label} className="tile-meta svc-quota">
          {t.svcQuotaLine(
            q.label,
            q.remainingPercent !== undefined ? `${q.remainingPercent}%` : '—',
            fmtDate(q.resetsAt),
          )}
        </p>
      ))}
    </>
  );
}

/**
 * The account's current model lineup: count, when it was fetched, a
 * stale label when it may be out of date, and Refresh to re-probe now.
 * Subscription lineups change constantly — this is never a static list.
 */
export function ModelsLine({
  info,
  t,
  locale,
  onReport,
}: {
  info: ServiceInfo | undefined;
  t: Messages;
  locale: Locale;
  onReport: (report: ServicesReport) => void;
}) {
  const [refreshing, setRefreshing] = useState(false);
  if (!info?.modelsSupported) return null;
  const count = info.availableModels?.length ?? 0;
  const updated = info.modelsUpdatedAt
    ? new Date(info.modelsUpdatedAt).toLocaleTimeString(locale === 'zh-TW' ? 'zh-TW' : 'en-US', {
        hour: '2-digit',
        minute: '2-digit',
      })
    : '';
  const refresh = async () => {
    setRefreshing(true);
    try {
      onReport(await refreshServiceModels(info.id, true));
    } catch {
      /* the report's modelsError carries the plain-language reason */
    } finally {
      setRefreshing(false);
    }
  };
  return (
    <div className="svc-models">
      {count > 0 && <p className="tile-meta">{t.svcModelsAvailable(count)}</p>}
      <p className="tile-meta svc-models-meta">
        {updated && <span>{t.svcModelsUpdated(updated)}</span>}
        {info.modelsStale && <span className="svc-stale"> · {t.svcModelsStale}</span>}{' '}
        <button type="button" className="link" disabled={refreshing} onClick={() => void refresh()}>
          {refreshing ? t.svcModelsRefreshing : t.svcModelsRefresh}
        </button>
      </p>
      {info.modelsError && <p className="tile-meta svc-account-warn">{info.modelsError}</p>}
      {(info.missingEmployeeModels ?? []).map((m) => (
        <p key={m.employeeId} className="tile-meta svc-account-warn">
          {t.svcModelsMissing(m.employeeName, m.modelName, m.suggestions.join(', '))}
        </p>
      ))}
    </div>
  );
}

interface CardProps {
  def: ServiceDef;
  info: ServiceInfo | undefined;
  state: OfficeState;
  t: Messages;
  locale: Locale;
  onReport: (report: ServicesReport) => void;
  onChanged: () => Promise<void>;
  hasReal?: boolean;
}

function ServiceCard({ def, info, state, t, locale, onReport, onChanged, hasReal }: CardProps) {
  const [open, setOpen] = useState(false);
  const [showUsers, setShowUsers] = useState(false);
  const [apiKey, setApiKey] = useState('');
  const [baseUrl, setBaseUrl] = useState(info?.baseUrl ?? def.baseUrl ?? '');
  const [model, setModel] = useState(info?.model ?? def.defaultModel ?? '');
  const [internal, setInternal] = useState(Boolean(info?.internal));
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [messageOk, setMessageOk] = useState(false);

  // Legacy installs (pre-migration) count setup-model users on their card.
  const users = state.employees.filter(
    (e) =>
      e.defaultModelId === def.modelId ||
      (e.defaultModelId === 'setup-model' &&
        isJoinedStatus(info?.status) &&
        !state.models.some((m) => m.id === def.modelId)),
  );
  const joined = isJoinedStatus(info?.status) || info?.status === 'demo';
  const hasForm = def.kind === 'api' || def.id === 'opencode';
  // Fill fields from the CURRENT service info when Edit opens (#46): the
  // card first renders before the service list loads, so initial state
  // holds catalog defaults that must not overwrite the chosen model.
  const openEdit = () => {
    setBaseUrl(info?.baseUrl ?? def.baseUrl ?? '');
    setModel(info?.model ?? def.defaultModel ?? '');
    setInternal(Boolean(info?.internal));
    setApiKey('');
    setOpen(true);
  };
  const payload = () => {
    // Closed card (Test without Edit) uses the saved info, not the
    // pre-load initial state (#46). Internal without an exact model
    // name is never sent (#43).
    const effBaseUrl = open ? baseUrl : (info?.baseUrl ?? def.baseUrl ?? '');
    const effModel = open ? model : (info?.model ?? def.defaultModel ?? '');
    const effInternal = (open ? internal : Boolean(info?.internal)) && effModel.trim() !== '';
    return {
      id: def.id,
      ...(def.kind === 'api'
        ? {
            apiKey: apiKey.trim(),
            baseUrl: effBaseUrl.trim(),
            model: effModel.trim(),
            ...(def.id === 'custom' ? { internal: effInternal } : {}),
          }
        : def.id === 'opencode'
          ? { model: effModel.trim(), internal: effInternal }
          : {}),
    };
  };
  const act = async (fn: () => Promise<ServicesReport>, okMessage?: string) => {
    setBusy(true);
    setMessage('');
    try {
      onReport(await fn());
      await onChanged();
      if (okMessage) {
        setMessageOk(true);
        setMessage(okMessage);
      }
      setOpen(false);
      setApiKey('');
    } catch (err) {
      setMessageOk(false);
      setMessage(err instanceof Error ? err.message : t.wizErrorGeneric);
    } finally {
      setBusy(false);
    }
  };
  const test = async () => {
    setBusy(true);
    setMessage('');
    try {
      const res = await postJson<{ ok: boolean; message: string }>('/api/services/test', payload());
      setMessageOk(res.ok);
      setMessage(res.message);
    } catch (err) {
      setMessageOk(false);
      setMessage(err instanceof Error ? err.message : t.wizErrorGeneric);
    } finally {
      setBusy(false);
    }
  };

  return (
    <article className={`tile svc-card${joined ? ' svc-on' : ''}`}>
      <div className="row">
        <h3>
          <span className="svc-icon" aria-hidden>
            <Icon name={def.icon} size={20} />
          </span>{' '}
          {locale === 'zh-TW' && def.nameZh ? def.nameZh : def.name}
        </h3>
        <span className={`pill ${info?.status === 'verified' ? 'done' : joined ? 'awaiting_approval' : ''}`}>
          {statusText(t, info, def)}
        </span>
      </div>
      <p className="tile-meta">{locale === 'zh-TW' ? def.descZh : def.descEn}</p>
      {info?.version && <p className="tile-meta">{info.version}</p>}
      {def.kind === 'cli' && <AccountLines info={info} t={t} locale={locale} />}
      {info?.keyMasked && <p className="tile-meta">{t.aiKeySaved(info.keyMasked)}</p>}
      {joined && <ModelsLine info={info} t={t} locale={locale} onReport={onReport} />}
      {def.outwardNeedsSetup && <p className="tile-meta">{t.svcOutwardNote}</p>}
      {def.kind === 'demo' && joined && <p className="tile-meta">{t.svcDemoNote}</p>}
      <button type="button" className="link svc-users" onClick={() => setShowUsers(!showUsers)}>
        {t.svcUsedBy(users.length)}
        {users.length > 0 ? (showUsers ? ' ▾' : ' ▸') : ''}
      </button>
      {showUsers && users.length > 0 && <p className="tile-meta">{users.map((u) => u.name).join(' · ')}</p>}
      {info?.isDefaultBrain && <p className="tile-meta svc-default-tag">{t.svcDefaultBrain}</p>}
      {message && <p className={messageOk ? 'success' : 'error'}>{message}</p>}
      {open && hasForm && (
        <div className="svc-form">
          {def.kind === 'api' && (
            <>
              <label>
                {def.id === 'custom' ? t.wizKeyOptional : t.svcKeyLabel}
                <input
                  type="password"
                  autoComplete="off"
                  value={apiKey}
                  onChange={(e) => setApiKey(e.target.value)}
                  placeholder={info?.keyMasked ? t.wizKeySaved(info.keyMasked) : t.wizKeyPlaceholder}
                />
              </label>
              {def.keyUrl && (
                <p className="hint">
                  <a href={def.keyUrl} target="_blank" rel="noreferrer">
                    {t.wizKeyWhere}
                  </a>{' '}
                  {t.wizKeyPrivacy}
                </p>
              )}
            </>
          )}
          {def.id === 'custom' && (
            <label>
              {t.svcAddressLabel}
              <input
                value={baseUrl}
                onChange={(e) => setBaseUrl(e.target.value)}
                placeholder="http://localhost:11434/v1"
              />
            </label>
          )}
          <label>
            {def.id === 'opencode' ? t.svcCliModelLabel : t.svcModelLabel}
            <input value={model} onChange={(e) => setModel(e.target.value)} list={`svc-models-${def.id}`} />
            <datalist id={`svc-models-${def.id}`}>
              {(def.modelSuggestions ?? []).filter(Boolean).map((m) => (
                <option key={m} value={m} />
              ))}
            </datalist>
          </label>
          {def.id === 'opencode' && <p className="hint">{t.svcCliModelHint}</p>}
          {(def.id === 'custom' || def.id === 'opencode') && (
            <>
              <label className="check">
                <input type="checkbox" checked={internal} onChange={(e) => setInternal(e.target.checked)} />{' '}
                {t.svcInternalOwn}
              </label>
              <p className="hint">{t.svcInternalOwnHint}</p>
            </>
          )}
        </div>
      )}
      <div className="tile-actions svc-actions">
        {open && hasForm ? (
          <>
            <button disabled={busy} onClick={() => void test()}>
              {busy ? t.svcTesting : t.svcTest}
            </button>
            <button
              className="primary"
              disabled={busy}
              onClick={() => void act(() => postJson('/api/services/connect', payload()))}
            >
              {t.svcConnect}
            </button>
            <button disabled={busy} onClick={() => setOpen(false)}>
              {t.cancel}
            </button>
          </>
        ) : (
          <>
            {!joined && hasForm && (
              <button className="primary" disabled={busy} onClick={openEdit}>
                {t.svcConnect}
              </button>
            )}
            {!joined && !hasForm && (
              <button
                className="primary"
                disabled={busy}
                onClick={() => {
                  if (def.kind === 'demo' && hasReal && !window.confirm(t.svcDemoConfirm)) return;
                  void act(() => postJson('/api/services/connect', payload()));
                }}
              >
                {def.kind === 'demo' ? t.svcTurnOn : t.svcConnect}
              </button>
            )}
            {joined && hasForm && (
              <button disabled={busy} onClick={openEdit}>
                {t.edit}
              </button>
            )}
            {/* Demo has nothing to test — a Test button there only confuses. */}
            {def.kind !== 'demo' && (
              <button disabled={busy} onClick={() => void test()}>
                {busy ? t.svcTesting : t.svcTest}
              </button>
            )}
            {joined && !info?.isDefaultBrain && (
              <button
                disabled={busy}
                onClick={() =>
                  void act(() => postJson('/api/services/default-brain', { modelId: def.modelId }))
                }
              >
                {t.svcMakeDefault}
              </button>
            )}
            {joined && (
              <button
                disabled={busy}
                onClick={() => {
                  if (
                    def.kind !== 'demo' &&
                    !window.confirm(t.svcDisconnectConfirm(def.name, users.length))
                  ) {
                    return;
                  }
                  void act(() => postJson('/api/services/disconnect', { id: def.id }));
                }}
              >
                {def.kind === 'demo' ? t.svcTurnOff : t.svcDisconnect}
              </button>
            )}
          </>
        )}
      </div>
    </article>
  );
}

const CATEGORIES: (ServiceCategory | 'all')[] = ['all', 'subscription', 'api', 'own', 'demo'];

export function categoryLabel(t: Messages, category: ServiceCategory | 'all'): string {
  switch (category) {
    case 'subscription':
      return t.svcCatSubscription;
    case 'api':
      return t.svcCatApi;
    case 'own':
      return t.svcCatOwn;
    case 'demo':
      return t.svcCatDemo;
    default:
      return t.svcCatAll;
  }
}

function PickerRow({
  def,
  info,
  t,
  locale,
  expanded,
  onExpand,
  onReport,
  onChanged,
  hasReal,
}: {
  def: ServiceDef;
  info: ServiceInfo | undefined;
  t: Messages;
  locale: Locale;
  hasReal: boolean;
  expanded: boolean;
  onExpand: () => void;
  onReport: (report: ServicesReport) => void;
  onChanged: () => Promise<void>;
}) {
  const [apiKey, setApiKey] = useState('');
  const [baseUrl, setBaseUrl] = useState(info?.baseUrl ?? def.baseUrl ?? '');
  const [model, setModel] = useState(info?.model ?? def.defaultModel ?? '');
  const [internal, setInternal] = useState(Boolean(info?.internal));
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [messageOk, setMessageOk] = useState(false);
  const joined = isJoinedStatus(info?.status) || info?.status === 'demo';
  const hasForm = def.kind === 'api' || def.id === 'opencode';
  const payload = () => ({
    id: def.id,
    ...(def.kind === 'api'
      ? {
          apiKey: apiKey.trim(),
          baseUrl: baseUrl.trim(),
          model: model.trim(),
          ...(def.id === 'custom' ? { internal: internal && model.trim() !== '' } : {}),
        }
      : def.id === 'opencode'
        ? { model: model.trim(), internal: internal && model.trim() !== '' }
        : {}),
  });
  const connect = async () => {
    if (def.kind === 'demo' && hasReal && !window.confirm(t.svcDemoConfirm)) return;
    setBusy(true);
    setMessage('');
    try {
      onReport(await postJson<ServicesReport>('/api/services/connect', payload()));
      await onChanged();
      setApiKey('');
    } catch (err) {
      setMessageOk(false);
      setMessage(err instanceof Error ? err.message : t.wizErrorGeneric);
    } finally {
      setBusy(false);
    }
  };
  const test = async () => {
    setBusy(true);
    setMessage('');
    try {
      const res = await postJson<{ ok: boolean; message: string }>('/api/services/test', payload());
      setMessageOk(res.ok);
      setMessage(res.message);
    } catch (err) {
      setMessageOk(false);
      setMessage(err instanceof Error ? err.message : t.wizErrorGeneric);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className={`svc-row${joined ? ' svc-on' : ''}`}>
      <div className="svc-row-main">
        <span className="svc-icon" aria-hidden>
          <Icon name={def.icon} size={20} />
        </span>
        <div className="svc-row-text">
          <strong>
            {locale === 'zh-TW' && def.nameZh ? def.nameZh : def.name}
            {def.popularRank <= 3 && <span className="svc-popular">{t.svcPopular}</span>}
          </strong>
          <span className="svc-row-desc">{locale === 'zh-TW' ? def.descZh : def.descEn}</span>
          <span className="svc-row-how">{locale === 'zh-TW' ? def.howZh : def.howEn}</span>
          {def.kind === 'cli' && info?.account?.signedIn && (
            <span className="svc-row-how svc-account">
              {t.svcAccountSignedIn(info.account.email ?? '', info.account.plan ?? '')}
            </span>
          )}
        </div>
        <span className={`pill ${info?.status === 'verified' ? 'done' : joined ? 'awaiting_approval' : ''}`}>
          {statusText(t, info, def)}
        </span>
        {joined ? (
          <span className="svc-added">{t.svcAdded}</span>
        ) : hasForm ? (
          <button
            type="button"
            className="primary"
            disabled={busy}
            onClick={() => {
              // Fill from current info on open, not stale initial state (#46).
              setBaseUrl(info?.baseUrl ?? def.baseUrl ?? '');
              setModel(info?.model ?? def.defaultModel ?? '');
              setInternal(Boolean(info?.internal));
              onExpand();
            }}
            aria-expanded={expanded}
          >
            {t.svcConnect}
          </button>
        ) : (
          <button type="button" className="primary" disabled={busy} onClick={() => void connect()}>
            {def.kind === 'demo' ? t.svcTurnOn : t.svcConnect}
          </button>
        )}
      </div>
      {expanded && !joined && hasForm && (
        <div className="svc-form svc-row-form">
          {def.kind === 'api' && (
            <>
              <label>
                {def.id === 'custom' ? t.wizKeyOptional : t.svcKeyLabel}
                <input
                  type="password"
                  autoComplete="off"
                  value={apiKey}
                  onChange={(e) => setApiKey(e.target.value)}
                  placeholder={info?.keyMasked ? t.wizKeySaved(info.keyMasked) : t.wizKeyPlaceholder}
                />
              </label>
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
                    value={baseUrl}
                    onChange={(e) => setBaseUrl(e.target.value)}
                    placeholder="http://localhost:11434/v1"
                  />
                </label>
              )}
            </>
          )}
          <label>
            {def.id === 'opencode' ? t.svcCliModelLabel : t.svcModelLabel}
            <input value={model} onChange={(e) => setModel(e.target.value)} list={`pick-models-${def.id}`} />
            <datalist id={`pick-models-${def.id}`}>
              {(def.modelSuggestions ?? []).filter(Boolean).map((m) => (
                <option key={m} value={m} />
              ))}
            </datalist>
          </label>
          {def.id === 'opencode' && <p className="hint">{t.svcCliModelHint}</p>}
          {(def.id === 'custom' || def.id === 'opencode') && (
            <>
              <label className="check">
                <input type="checkbox" checked={internal} onChange={(e) => setInternal(e.target.checked)} />{' '}
                {t.svcInternalOwn}
              </label>
              <p className="hint">{t.svcInternalOwnHint}</p>
            </>
          )}
          <div className="tile-actions svc-actions">
            <button type="button" disabled={busy} onClick={() => void test()}>
              {busy ? t.svcTesting : t.svcTest}
            </button>
            <button type="button" className="primary" disabled={busy} onClick={() => void connect()}>
              {t.svcConnect}
            </button>
          </div>
        </div>
      )}
      {message && <p className={messageOk ? 'success' : 'error'}>{message}</p>}
    </div>
  );
}

/**
 * Add-service picker: search + categories + paginated compact rows.
 * Built for a catalog of 100+ connectors — the page itself never lists
 * unjoined services.
 */
export function ServicePicker({
  report,
  t,
  locale,
  initialId,
  onClose,
  onReport,
  onChanged,
}: {
  report: ServicesReport | null;
  t: Messages;
  locale: Locale;
  initialId?: ServiceId | null;
  onClose: () => void;
  onReport: (report: ServicesReport) => void;
  onChanged: () => Promise<void>;
}) {
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState<ServiceCategory | 'all'>('all');
  const [visible, setVisible] = useState(CATALOG_PAGE_SIZE);
  const [expandedId, setExpandedId] = useState<string | null>(initialId ?? null);
  const searchRef = useRef<HTMLInputElement>(null);
  const byId = new Map((report?.services ?? []).map((s) => [s.id, s]));
  const results = useMemo(() => filterCatalog(SERVICES, query, category), [query, category]);

  // Focus the search box only when the picker opens (#51): the page
  // re-renders on every live update, and refocusing would steal the
  // cursor (and typed key text) from an open row's fields.
  useEffect(() => {
    searchRef.current?.focus();
  }, []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  // Portal: the glass panel's backdrop-filter would otherwise confine
  // this fixed overlay to the panel's box.
  return createPortal(
    <div className="svc-picker-overlay" onClick={onClose}>
      <div
        className="svc-picker"
        role="dialog"
        aria-modal="true"
        aria-label={t.svcPickerTitle}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="svc-picker-head">
          <div>
            <h2>{t.svcPickerTitle}</h2>
            <p className="hint">{t.svcPickerHint}</p>
          </div>
          <button type="button" className="ghost" onClick={onClose} aria-label={t.close}>
            ✕
          </button>
        </div>
        <input
          ref={searchRef}
          className="svc-search"
          type="search"
          value={query}
          placeholder={t.svcSearchPlaceholder}
          aria-label={t.svcSearchPlaceholder}
          onChange={(e) => {
            setQuery(e.target.value);
            setVisible(CATALOG_PAGE_SIZE);
          }}
        />
        <div className="svc-chips" role="tablist" aria-label={t.svcPickerTitle}>
          {CATEGORIES.map((cat) => (
            <button
              key={cat}
              type="button"
              role="tab"
              aria-selected={category === cat}
              className={category === cat ? 'chip active' : 'chip'}
              onClick={() => {
                setCategory(cat);
                setVisible(CATALOG_PAGE_SIZE);
              }}
            >
              {categoryLabel(t, cat)}
            </button>
          ))}
        </div>
        <div className="svc-rows">
          {results.length === 0 && <p className="hint svc-nomatch">{t.svcNoMatch}</p>}
          {results.slice(0, visible).map((def) => (
            <PickerRow
              key={def.id}
              def={def}
              info={byId.get(def.id)}
              t={t}
              locale={locale}
              expanded={expandedId === def.id}
              onExpand={() => setExpandedId(expandedId === def.id ? null : def.id)}
              onReport={onReport}
              onChanged={onChanged}
              hasReal={(report?.joinedCount ?? 0) > 0}
            />
          ))}
          {results.length > visible && (
            <button
              type="button"
              className="ghost svc-more"
              onClick={() => setVisible(visible + CATALOG_PAGE_SIZE)}
            >
              {t.svcShowMore(Math.min(CATALOG_PAGE_SIZE, results.length - visible))}
            </button>
          )}
        </div>
        <p className="hint svc-showing">{t.svcShowing(Math.min(visible, results.length), results.length)}</p>
      </div>
    </div>,
    document.body,
  );
}

export function SubscriptionsPanel({
  state,
  t,
  locale,
  onChanged,
  onSetupChanged,
}: {
  state: OfficeState;
  t: Messages;
  locale: Locale;
  onChanged: () => Promise<void>;
  onSetupChanged: () => Promise<void>;
}) {
  const { report, setReport } = useServices();
  const [pickerOpen, setPickerOpen] = useState(false);
  const [pickerInitial, setPickerInitial] = useState<ServiceId | null>(null);
  const [joinedQuery, setJoinedQuery] = useState('');
  const byId = new Map((report?.services ?? []).map((s) => [s.id, s]));
  const verifiedCount = report?.verifiedCount ?? 0;
  const joinedCount = report?.joinedCount ?? 0;
  const joinedDefs = SERVICES.filter(
    (def) => isJoinedStatus(byId.get(def.id)?.status) || byId.get(def.id)?.status === 'demo',
  );
  const anyJoined = joinedDefs.length > 0;
  const shownJoined = joinedDefs.length > 6 ? filterCatalog(joinedDefs, joinedQuery, 'all') : joinedDefs;
  const afterChange = async () => {
    await onChanged();
    await onSetupChanged();
  };
  const openPicker = (initial?: ServiceId) => {
    setPickerInitial(initial ?? null);
    setPickerOpen(true);
  };
  const closePicker = useCallback(() => setPickerOpen(false), []);
  return (
    <section className="subs-panel">
      <div className="panel-head">
        <div>
          <h2>{anyJoined ? t.svcJoinedTitle : t.subsTitle}</h2>
          <p className="hint">{t.subsHint}</p>
        </div>
        <span className="toolbar-spacer" />
        <span className={`pill ${verifiedCount > 0 ? 'done' : ''}`}>
          {joinedCount === 0 && joinedDefs.some((d) => d.kind === 'demo')
            ? t.subsDemoOnly
            : t.subsCounts(verifiedCount, joinedCount)}
        </span>
        <button type="button" className="primary svc-add-btn" onClick={() => openPicker()}>
          {t.svcAddService}
        </button>
      </div>
      {!anyJoined && (
        <>
          <ol className="subs-steps">
            <li>
              <strong>1</strong> {t.subsStep1}
            </li>
            <li>
              <strong>2</strong> {t.subsStep2}
            </li>
            <li>
              <strong>3</strong> {t.subsStep3}
            </li>
          </ol>
          <div className="svc-empty">
            <div className="svc-empty-art" aria-hidden>
              <Icon name="sparkle" size={54} />
            </div>
            <h3>{t.svcEmptyTitle}</h3>
            <p className="hint">{t.svcEmptyBody}</p>
            <div className="svc-suggestions">
              {popularSuggestions(SERVICES).map((def) => (
                <button
                  key={def.id}
                  type="button"
                  className="svc-suggestion"
                  onClick={() => openPicker(def.id)}
                >
                  <span className="svc-icon" aria-hidden>
                    <Icon name={def.icon} size={20} />
                  </span>
                  <span className="svc-suggestion-text">
                    <strong>{locale === 'zh-TW' && def.nameZh ? def.nameZh : def.name}</strong>
                    <span>{locale === 'zh-TW' ? def.descZh : def.descEn}</span>
                  </span>
                  <span className="svc-suggestion-add">{t.svcConnect} →</span>
                </button>
              ))}
            </div>
          </div>
        </>
      )}
      {anyJoined && joinedDefs.length > 6 && (
        <input
          className="svc-search svc-joined-search"
          type="search"
          value={joinedQuery}
          placeholder={t.svcJoinedSearch}
          aria-label={t.svcJoinedSearch}
          onChange={(e) => setJoinedQuery(e.target.value)}
        />
      )}
      {anyJoined && (
        <div className="card-grid svc-grid">
          {shownJoined.map((def) => (
            <ServiceCard
              key={def.id}
              def={def}
              info={byId.get(def.id)}
              state={state}
              t={t}
              locale={locale}
              onReport={setReport}
              onChanged={afterChange}
              hasReal={joinedCount > 0}
            />
          ))}
        </div>
      )}
      {anyJoined && (
        <DefaultBrainPicker
          state={state}
          report={report}
          t={t}
          onReport={setReport}
          onChanged={afterChange}
        />
      )}
      {pickerOpen && (
        <ServicePicker
          report={report}
          t={t}
          locale={locale}
          initialId={pickerInitial}
          onClose={closePicker}
          onReport={setReport}
          onChanged={afterChange}
        />
      )}
    </section>
  );
}

export function DefaultBrainPicker({
  state,
  report,
  t,
  onReport,
  onChanged,
}: {
  state: OfficeState;
  report: ServicesReport | null;
  t: Messages;
  onReport: (report: ServicesReport) => void;
  onChanged: () => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const groups = groupBrains(state.models, report);
  const current = report?.defaultBrainModelId ?? state.defaultModelId ?? 'mock';
  const option = (model: ModelConfig) => (
    <option key={model.id} value={model.id}>
      {serviceNameForModel(model) ?? model.name}
      {model.model ? ` · ${model.model}` : ''}
    </option>
  );
  return (
    <article className="card ai-card svc-default">
      <h3>{t.svcDefaultTitle}</h3>
      <p className="hint">{t.svcDefaultHint}</p>
      <label>
        {t.defaultModel}
        <select
          value={current}
          disabled={busy}
          onChange={(e) => {
            setBusy(true);
            setMessage('');
            postJson<ServicesReport>('/api/services/default-brain', { modelId: e.target.value })
              .then(async (next) => {
                onReport(next);
                await onChanged();
              })
              .catch((err: unknown) => setMessage(err instanceof Error ? err.message : t.wizErrorGeneric))
              .finally(() => setBusy(false));
          }}
        >
          {groups.joined.length > 0 && (
            <optgroup label={t.brainConnectedGroup}>{groups.joined.map(option)}</optgroup>
          )}
          {groups.other.length > 0 && (
            <optgroup label={t.brainOtherGroup}>{groups.other.map(option)}</optgroup>
          )}
          <optgroup label={t.brainDemoGroup}>
            <option value="mock">{t.svcDefaultDemo}</option>
          </optgroup>
        </select>
      </label>
      {message && <p className="error">{message}</p>}
    </article>
  );
}

export { serviceDef };
export type { ServiceId };
