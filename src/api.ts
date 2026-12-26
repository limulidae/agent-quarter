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
 * so every helper picks it up. Go through `/?token=` (#79): the
 * server sets its HttpOnly session cookie only on that visit, so a
 * pasted token survives new tabs and browser restarts like the
 * start-file sign-in does — session storage alone forgot it with
 * the tab. The page scrubs the token from the address bar on load
 * (top of this file), so it does not linger in history.
 */
/**
 * Check a pasted master key BEFORE reloading with it: a wrong key used
 * to reload into the same gate with no explanation. /api/setup/status
 * is master-only, so 200 means the key is right and 401/403 means it
 * is not; anything else is a connection problem, reported as such.
 */
export async function verifyMasterKey(value: string): Promise<'ok' | 'wrong' | 'unreachable'> {
  try {
    const res = await fetch('/api/setup/status', {
      headers: { authorization: `Bearer ${value.trim()}` },
      cache: 'no-store',
      signal: AbortSignal.timeout(10_000),
    });
    if (res.ok) return 'ok';
    return res.status === 401 || res.status === 403 ? 'wrong' : 'unreachable';
  } catch {
    return 'unreachable';
  }
}

export function saveTokenAndReload(value: string): void {
  const trimmed = value.trim();
  if (!trimmed) return;
  try {
    sessionStorage.setItem('aq-token', trimmed);
  } catch {
    /* private mode: the cookie set by the visit below still works */
  }
  location.href = `/?token=${encodeURIComponent(trimmed)}`;
}

const headers = (hasBody = false): Record<string, string> => ({
  ...(hasBody ? { 'content-type': 'application/json' } : {}),
  ...(token ? { authorization: `Bearer ${token}` } : {}),
});

/**
 * How long the page waits overall for one architect plan (#83).
 * Planning runs server-side as a job: POST returns a job id promptly
 * and the client polls GET until done, so no single request is held
 * open (proxies and closed tabs cannot lose the finished plan). The
 * overall polling bound matches the server's planning budget — a CLI
 * brain gets 300s, an API brain up to 600s — plus margin.
 */
export const ARCHITECT_CHAT_TIMEOUT_MS = 630_000;
export function requestTimeoutMs(): number {
  return 60_000;
}

async function requestJson<T>(path: string, init: RequestInit, label: string): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, {
      ...init,
      cache: 'no-store',
      signal: AbortSignal.timeout(requestTimeoutMs()),
    });
  } catch (err) {
    if (err instanceof DOMException && err.name === 'TimeoutError') {
      throw new Error(
        'The app on this computer took too long to answer. Check it is still running, then try again.',
        { cause: err },
      );
    }
    throw err;
  }
  // Read text first: a proxy/server error page is not JSON, and a
  // SyntaxError must never hide the real status from the user.
  const text = await res.text();
  let data: (T & { error?: string; errorCode?: string }) | null;
  try {
    data = text ? (JSON.parse(text) as T & { error?: string; errorCode?: string }) : null;
  } catch {
    data = null;
  }
  if (!res.ok) {
    // Keep the status machine-readable: the token gate keys off 401,
    // and the server's plain "unauthorized" body alone hid it, leaving
    // signed-out visitors on a "cannot reach server" skeleton.
    const err = new Error(data?.error ?? `${label} ${res.status}`) as Error & {
      status?: number;
      errorCode?: string;
      data?: unknown;
    };
    err.status = res.status;
    err.errorCode = data?.errorCode;
    err.data = data;
    throw err;
  }
  if (data === null) throw new Error(`${label}: empty or unreadable answer (${res.status})`);
  return data;
}

export async function fetchState(): Promise<OfficeState> {
  return requestJson<OfficeState>('/api/state', { headers: headers() }, 'state');
}

/** Unauthenticated welcome probe: has first-time setup happened yet? */
export async function fetchWelcome(): Promise<{ configured: boolean; signedIn?: boolean }> {
  // Carry the header token too: a browser that blocked the session
  // cookie still signs in by header, and welcome must say so.
  return requestJson<{ configured: boolean; signedIn?: boolean }>(
    '/api/welcome',
    { headers: headers() },
    'welcome',
  );
}

export interface PairedDeviceInfo {
  id: string;
  name: string;
  createdAt: string;
  lastSeenAt: string;
  current: boolean;
}

/** Signed-in screen: get a fresh one-time pairing code to show as QR. */
export async function startPairing(): Promise<{ code: string; expiresAt: string }> {
  return requestJson('/api/pairing/start', { method: 'POST', headers: headers(true), body: '{}' }, 'pairing');
}

/** This device: exchange the six-digit code for its own session cookie. */
export async function claimPairing(code: string, deviceName: string): Promise<{ ok: boolean }> {
  return requestJson(
    '/api/pairing/claim',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code, deviceName }),
    },
    'pairing',
  );
}

export async function fetchDevices(): Promise<{ devices: PairedDeviceInfo[] }> {
  return requestJson('/api/pairing/devices', { headers: headers() }, 'devices');
}

export async function revokeDevice(id: string): Promise<{ ok: boolean }> {
  return requestJson(
    `/api/pairing/devices/${encodeURIComponent(id)}`,
    { method: 'DELETE', headers: headers() },
    'devices',
  );
}

/** The saved office web address (tunnel/VPN domain), or null. */
export async function fetchOfficeAddress(): Promise<{ address: string | null }> {
  return requestJson('/api/office-address', { headers: headers() }, 'office address');
}

export async function saveOfficeAddress(address: string): Promise<{ address: string }> {
  return requestJson(
    '/api/office-address',
    { method: 'PUT', headers: headers(true), body: JSON.stringify({ address }) },
    'office address',
  );
}

export async function removeOfficeAddress(): Promise<{ address: null }> {
  return requestJson('/api/office-address', { method: 'DELETE', headers: headers() }, 'office address');
}

export async function testOfficeAddress(): Promise<{ kind: string; detail: string }> {
  return requestJson(
    '/api/office-address/test',
    { method: 'POST', headers: headers(true), body: '{}' },
    'office address test',
  );
}

/** quarterd deployment: who may use this computer's AI agents. */
export interface QuarterdStatusInfo {
  mode: 'local-only' | 'remote';
  server: { name: string; url: string } | null;
  state: string;
  brains: string[];
}

export async function fetchQuarterd(): Promise<QuarterdStatusInfo> {
  return requestJson('/api/quarterd', { headers: headers() }, 'quarterd');
}

export async function registerQuarterd(pairingCode: string): Promise<QuarterdStatusInfo> {
  return requestJson(
    '/api/quarterd/register',
    { method: 'POST', headers: headers(true), body: JSON.stringify({ pairingCode }) },
    'quarterd register',
  );
}

export async function quarterdLocalOnly(): Promise<QuarterdStatusInfo> {
  return requestJson(
    '/api/quarterd/local-only',
    { method: 'POST', headers: headers(true), body: '{}' },
    'quarterd local-only',
  );
}

/** A friendly label for this device, offered at pairing time. */
export function guessDeviceName(): string {
  const ua = navigator.userAgent;
  if (/iPhone/.test(ua)) return 'iPhone';
  if (/iPad/.test(ua)) return 'iPad';
  if (/Android/.test(ua)) return 'Android phone';
  if (/Macintosh/.test(ua)) return 'Mac';
  if (/Windows/.test(ua)) return 'Windows PC';
  return 'Paired device';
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
  return requestJson<TaskPage>(`/api/tasks?${query.toString()}`, { headers: headers() }, 'tasks');
}

/** One task with full text (pushed finished tasks are previews). */
export async function fetchTask(id: string): Promise<Task> {
  return requestJson<Task>(`/api/tasks/${encodeURIComponent(id)}`, { headers: headers() }, 'task');
}

export async function getJson<T>(path: string): Promise<T> {
  return requestJson<T>(path, { headers: headers() }, path);
}

export async function postJson<T>(path: string, body: unknown): Promise<T> {
  return requestJson<T>(path, { method: 'POST', headers: headers(true), body: JSON.stringify(body) }, path);
}

export async function patchJson<T>(path: string, body: unknown): Promise<T> {
  return requestJson<T>(path, { method: 'PATCH', headers: headers(true), body: JSON.stringify(body) }, path);
}

/**
 * Every API request goes through these helpers so AQ_TOKEN is always sent.
 * (Export and DELETE previously used bare fetch and failed in token mode.)
 */
export async function deleteJson<T>(path: string): Promise<T> {
  return requestJson<T>(path, { method: 'DELETE', headers: headers() }, path);
}

export async function fetchExport(): Promise<unknown> {
  return requestJson<unknown>('/api/config/export', { headers: headers() }, 'export');
}

/**
 * Download the full task history (live + archived) as one file. The
 * token rides in the Authorization header like every other call —
 * never in the URL — so this fetches a blob instead of linking.
 */
export async function downloadTaskHistory(format: 'json' | 'csv'): Promise<void> {
  const res = await fetch(`/api/tasks/export?format=${format}`, {
    headers: headers(),
    cache: 'no-store',
    signal: AbortSignal.timeout(60_000),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    let message = `history ${res.status}`;
    try {
      message = (JSON.parse(text) as { error?: string }).error ?? message;
    } catch {
      /* keep the status message */
    }
    throw new Error(message);
  }
  const blob = await res.blob();
  const disposition = res.headers.get('content-disposition') ?? '';
  const filename = /filename="([^"]+)"/.exec(disposition)?.[1] ?? `agent-quarter-task-history.${format}`;
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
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

export interface ArchitectBrain {
  id: string;
  name: string;
  adapter: string;
  joined: boolean;
  usable: boolean;
  blockedReason: string | null;
}

export interface ArchitectBrains {
  demo: boolean;
  brains: ArchitectBrain[];
  defaultBrainId: string | null;
  undo: { request: string; at: string } | null;
}

export async function fetchArchitectBrains(): Promise<ArchitectBrains> {
  return requestJson<ArchitectBrains>('/api/architect/brains', { headers: headers() }, 'architect');
}
