import type { OfficeState, Task } from '../shared/types';

// The local token arrives in the URL once; keep it in sessionStorage and
// scrub it from the address bar so it does not linger in browser history.
const tokenFromUrl = new URLSearchParams(location.search).get('token');
if (tokenFromUrl) {
  try {
    sessionStorage.setItem('aq-token', tokenFromUrl);
  } catch {
    /* private mode: in-memory copy below still works for this page */
  }
  const url = new URL(location.href);
  url.searchParams.delete('token');
  history.replaceState(null, '', url);
}
const token =
  tokenFromUrl ??
  (() => {
    try {
      return sessionStorage.getItem('aq-token') ?? '';
    } catch {
      return '';
    }
  })();
// Only declare a JSON body when there is one: Fastify rejects
// `content-type: application/json` with an empty body (DELETE/GET).
/**
 * Save a token the user typed into the token gate (#64) and reload
 * so every helper picks it up. Session storage only, like the
 * ?token= flow — never localStorage, never sent anywhere else.
 */
export function saveTokenAndReload(value: string): void {
  try {
    sessionStorage.setItem('aq-token', value.trim());
  } catch {
    /* private mode: fall back to the URL form below */
    location.search = `?token=${encodeURIComponent(value.trim())}`;
    return;
  }
  location.reload();
}

const headers = (hasBody = false): Record<string, string> => ({
  ...(hasBody ? { 'content-type': 'application/json' } : {}),
  ...(token ? { authorization: `Bearer ${token}` } : {}),
});

export async function fetchState(): Promise<OfficeState> {
  const res = await fetch('/api/state', { headers: headers(), cache: 'no-store' });
  if (!res.ok) throw new Error(`state ${res.status}`);
  return (await res.json()) as OfficeState;
}

export interface TaskPage {
  tasks: Task[];
  total: number;
  counts: Record<string, number>;
}

/**
 * Search/page the full task history on the server. The pushed state
 * only carries active work plus the newest finished slice, so older
 * tasks are fetched here on demand (search, or a column's Show more).
 */
export async function fetchTasksPage(params: {
  q?: string;
  employeeId?: string;
  statuses?: string[];
  offset?: number;
  limit?: number;
}): Promise<TaskPage> {
  const query = new URLSearchParams();
  if (params.q) query.set('q', params.q);
  if (params.employeeId) query.set('employeeId', params.employeeId);
  if (params.statuses?.length) query.set('statuses', params.statuses.join(','));
  if (params.offset) query.set('offset', String(params.offset));
  if (params.limit) query.set('limit', String(params.limit));
  const res = await fetch(`/api/tasks?${query.toString()}`, { headers: headers(), cache: 'no-store' });
  const data = (await res.json()) as TaskPage & { error?: string };
  if (!res.ok) throw new Error(data.error ?? `tasks ${res.status}`);
  return data;
}

/** One task with full text (pushed finished tasks are previews). */
export async function fetchTask(id: string): Promise<Task> {
  const res = await fetch(`/api/tasks/${encodeURIComponent(id)}`, {
    headers: headers(),
    cache: 'no-store',
  });
  const data = (await res.json()) as Task & { error?: string };
  if (!res.ok) throw new Error(data.error ?? `task ${res.status}`);
  return data;
}

export async function postJson<T>(path: string, body: unknown): Promise<T> {
  const res = await fetch(path, {
    method: 'POST',
    headers: headers(true),
    body: JSON.stringify(body),
    cache: 'no-store',
  });
  const data = (await res.json()) as T & { error?: string };
  if (!res.ok) throw new Error(data.error ?? `${path} ${res.status}`);
  return data;
}

export async function patchJson<T>(path: string, body: unknown): Promise<T> {
  const res = await fetch(path, {
    method: 'PATCH',
    headers: headers(true),
    body: JSON.stringify(body),
    cache: 'no-store',
  });
  const data = (await res.json()) as T & { error?: string };
  if (!res.ok) throw new Error(data.error ?? `${path} ${res.status}`);
  return data;
}

/**
 * Every API request goes through these helpers so AQ_TOKEN is always sent.
 * (Export and DELETE previously used bare fetch and failed in token mode.)
 */
export async function deleteJson<T>(path: string): Promise<T> {
  const res = await fetch(path, { method: 'DELETE', headers: headers(), cache: 'no-store' });
  const data = (await res.json()) as T & { error?: string };
  if (!res.ok) throw new Error(data.error ?? `${path} ${res.status}`);
  return data;
}

export async function fetchExport(): Promise<unknown> {
  const res = await fetch('/api/config/export', { headers: headers(), cache: 'no-store' });
  const data = (await res.json()) as { error?: string };
  if (!res.ok) throw new Error(data.error ?? `export ${res.status}`);
  return data;
}

export type { Task };

/**
 * Subscribe to live state pushes over WebSocket. Reconnects with backoff
 * (1s → 15s). onStatus(false) lets the caller fall back to slow polling
 * only while disconnected. Returns an unsubscribe function.
 */
export function subscribeState(
  onState: (state: OfficeState) => void,
  onStatus: (connected: boolean) => void,
): () => void {
  let closed = false;
  let socket: WebSocket | null = null;
  let retryMs = 1000;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;

  const connect = () => {
    if (closed) return;
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const query = token ? `?token=${encodeURIComponent(token)}` : '';
    socket = new WebSocket(`${proto}//${location.host}/api/ws${query}`);
    socket.onopen = () => {
      retryMs = 1000;
      onStatus(true);
    };
    socket.onmessage = (event) => {
      try {
        const msg = JSON.parse(String(event.data)) as { type?: string; state?: OfficeState };
        if (msg.type === 'state' && msg.state) onState(msg.state);
      } catch {
        /* ignore malformed frames */
      }
    };
    socket.onclose = () => {
      onStatus(false);
      if (closed) return;
      retryTimer = setTimeout(connect, retryMs);
      retryMs = Math.min(15_000, retryMs * 2);
    };
    socket.onerror = () => socket?.close();
  };
  connect();

  return () => {
    closed = true;
    if (retryTimer) clearTimeout(retryTimer);
    socket?.close();
  };
}

export interface SetupStatus {
  configured: boolean;
  demo: boolean;
  hasRealService?: boolean;
  provider?: string;
  model?: string;
  baseUrl?: string;
  keyMasked?: string;
  companyName?: string;
  companyCreated?: boolean;
  existingInstall?: boolean;
  draftCapableAdapters?: string[];
}

export async function fetchSetupStatus(): Promise<SetupStatus> {
  const res = await fetch('/api/setup/status', { headers: headers(), cache: 'no-store' });
  if (!res.ok) throw new Error(`setup ${res.status}`);
  return (await res.json()) as SetupStatus;
}

export interface CliAccountInfo {
  signedIn?: boolean;
  email?: string;
  plan?: string;
  loginExpiresAt?: string;
  quota?: { label: string; remainingPercent?: number; resetsAt?: string }[];
  providers?: string[];
}

export interface ServiceInfo {
  id: string;
  status:
    'verified' | 'joined-unverified' | 'test-failed' | 'installed' | 'not-installed' | 'not-joined' | 'demo';
  modelId: string;
  version?: string;
  installed?: boolean;
  keyMasked?: string;
  model?: string;
  baseUrl?: string;
  isDefaultBrain: boolean;
  internal?: boolean;
  account?: CliAccountInfo;
  availableModels?: { id: string; label: string }[];
  modelsSupported: boolean;
  modelsUpdatedAt?: string;
  modelsStale?: boolean;
  modelsError?: string;
  missingEmployeeModels?: {
    employeeId: string;
    employeeName: string;
    modelName: string;
    suggestions: string[];
  }[];
}

export interface ScheduleInfo {
  timeZone: string;
  serverNow: string;
  nextRuns: Record<string, string | null>;
}

export async function fetchScheduleInfo(): Promise<ScheduleInfo> {
  const res = await fetch('/api/routines/schedule-info', { headers: headers(), cache: 'no-store' });
  if (!res.ok) throw new Error(`schedule-info ${res.status}`);
  return (await res.json()) as ScheduleInfo;
}

export interface ServicesReport {
  services: ServiceInfo[];
  defaultBrainModelId: string;
  verifiedCount: number;
  joinedCount: number;
}

export async function fetchServices(): Promise<ServicesReport> {
  const res = await fetch('/api/services', { headers: headers(), cache: 'no-store' });
  if (!res.ok) throw new Error(`services ${res.status}`);
  return (await res.json()) as ServicesReport;
}

/**
 * Re-probe one account's current model lineup. force is the Refresh
 * button; without it the server's 5-minute TTL decides. A failed refresh
 * still returns a report — the stale list, labeled, with the reason.
 */
export async function refreshServiceModels(id: string, force = false): Promise<ServicesReport> {
  return postJson<ServicesReport>('/api/services/refresh-models', { id, force });
}
