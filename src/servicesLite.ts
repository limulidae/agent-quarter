import { useCallback, useEffect, useState } from 'react';
import { SERVICES, type ServiceCategory, type ServiceDef } from '../shared/services';
import type { ModelConfig } from '../shared/types';
import { fetchServices, type ServiceInfo, type ServicesReport } from './api';
import type { Messages } from './i18n';

/**
 * The small service helpers the always-loaded shell needs (brain
 * grouping in drawers, status wording in the wizard). The full
 * subscriptions panel lives in Services.tsx and loads lazily, so
 * first paint does not carry the picker/cards code.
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
