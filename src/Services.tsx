import { useCallback, useEffect, useState } from 'react';
import { SERVICES, serviceDef, type ServiceDef, type ServiceId } from '../shared/services';
import type { ModelConfig, OfficeState } from '../shared/types';
import { fetchServices, postJson, type ServiceInfo, type ServicesReport } from './api';
import type { Locale, Messages } from './i18n';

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

interface CardProps {
  def: ServiceDef;
  info: ServiceInfo | undefined;
  state: OfficeState;
  t: Messages;
  locale: Locale;
  onReport: (report: ServicesReport) => void;
  onChanged: () => Promise<void>;
}

function ServiceCard({ def, info, state, t, locale, onReport, onChanged }: CardProps) {
  const [open, setOpen] = useState(false);
  const [showUsers, setShowUsers] = useState(false);
  const [apiKey, setApiKey] = useState('');
  const [baseUrl, setBaseUrl] = useState(info?.baseUrl ?? def.baseUrl ?? '');
  const [model, setModel] = useState(info?.model ?? def.defaultModel ?? '');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [messageOk, setMessageOk] = useState(false);

  const users = state.employees.filter((e) => e.defaultModelId === def.modelId);
  const joined = isJoinedStatus(info?.status) || info?.status === 'demo';
  const payload = () => ({
    id: def.id,
    ...(def.kind === 'api' ? { apiKey: apiKey.trim(), baseUrl: baseUrl.trim(), model: model.trim() } : {}),
  });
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
            {def.icon}
          </span>{' '}
          {locale === 'zh-TW' && def.nameZh ? def.nameZh : def.name}
        </h3>
        <span className={`pill ${info?.status === 'verified' ? 'done' : joined ? 'awaiting_approval' : ''}`}>
          {statusText(t, info, def)}
        </span>
      </div>
      <p className="tile-meta">{locale === 'zh-TW' ? def.descZh : def.descEn}</p>
      <p className="tile-meta svc-how">{locale === 'zh-TW' ? def.howZh : def.howEn}</p>
      {info?.version && <p className="tile-meta">{info.version}</p>}
      {info?.keyMasked && <p className="tile-meta">{t.aiKeySaved(info.keyMasked)}</p>}
      {def.outwardNeedsSetup && <p className="tile-meta">⚠️ {t.svcOutwardNote}</p>}
      <button type="button" className="link svc-users" onClick={() => setShowUsers(!showUsers)}>
        {t.svcUsedBy(users.length)}
        {users.length > 0 ? (showUsers ? ' ▾' : ' ▸') : ''}
      </button>
      {showUsers && users.length > 0 && <p className="tile-meta">{users.map((u) => u.name).join(' · ')}</p>}
      {info?.isDefaultBrain && <p className="tile-meta svc-default-tag">{t.svcDefaultBrain}</p>}
      {message && <p className={messageOk ? 'success' : 'error'}>{message}</p>}
      {open && def.kind === 'api' && (
        <div className="svc-form">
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
          <label>
            {t.svcModelLabel}
            <input value={model} onChange={(e) => setModel(e.target.value)} list={`svc-models-${def.id}`} />
            <datalist id={`svc-models-${def.id}`}>
              {(def.modelSuggestions ?? []).filter(Boolean).map((m) => (
                <option key={m} value={m} />
              ))}
            </datalist>
          </label>
        </div>
      )}
      <div className="tile-actions svc-actions">
        {open && def.kind === 'api' ? (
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
            {!joined && def.kind === 'api' && (
              <button className="primary" disabled={busy} onClick={() => setOpen(true)}>
                {t.svcConnect}
              </button>
            )}
            {!joined && def.kind !== 'api' && (
              <button
                className="primary"
                disabled={busy}
                onClick={() => void act(() => postJson('/api/services/connect', payload()))}
              >
                {t.svcConnect}
              </button>
            )}
            {joined && def.kind === 'api' && (
              <button disabled={busy} onClick={() => setOpen(true)}>
                {t.edit}
              </button>
            )}
            <button disabled={busy} onClick={() => void test()}>
              {busy ? t.svcTesting : t.svcTest}
            </button>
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
                onClick={() => void act(() => postJson('/api/services/disconnect', { id: def.id }))}
              >
                {t.svcDisconnect}
              </button>
            )}
          </>
        )}
      </div>
    </article>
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
  const byId = new Map((report?.services ?? []).map((s) => [s.id, s]));
  const verifiedCount = report?.verifiedCount ?? 0;
  const joinedCount = report?.joinedCount ?? 0;
  const anyJoined = joinedCount > 0 || byId.get('demo')?.status === 'demo';
  const afterChange = async () => {
    await onChanged();
    await onSetupChanged();
  };
  return (
    <section className="subs-panel">
      <div className="panel-head">
        <div>
          <h2>{t.subsTitle}</h2>
          <p className="hint">{t.subsHint}</p>
        </div>
        <span className="toolbar-spacer" />
        <span className={`pill ${verifiedCount > 0 ? 'done' : ''}`}>
          {t.subsCounts(verifiedCount, joinedCount)}
        </span>
      </div>
      {!anyJoined && (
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
      )}
      <div className="card-grid svc-grid">
        {SERVICES.map((def) => (
          <ServiceCard
            key={def.id}
            def={def}
            info={byId.get(def.id)}
            state={state}
            t={t}
            locale={locale}
            onReport={setReport}
            onChanged={afterChange}
          />
        ))}
      </div>
      <DefaultBrainPicker state={state} report={report} t={t} onReport={setReport} onChanged={afterChange} />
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
      <h3>⭐ {t.svcDefaultTitle}</h3>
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
