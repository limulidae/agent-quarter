/**
 * Origin/Host validation for the local API (including the WebSocket upgrade).
 *
 * The server binds 127.0.0.1 only, but that alone does not stop a malicious
 * webpage in the user's browser from POSTing to http://127.0.0.1:4600 or
 * opening ws://127.0.0.1:4600 (cross-site request / DNS rebinding). Browsers
 * always send Origin on such cross-site requests and cannot forge Host, so:
 * - Host must be localhost / 127.0.0.1 / [::1] (any port), or an extra host
 *   explicitly configured in config.local.json (`allowedHosts`).
 * - Origin, when present, must be http(s)://localhost|127.0.0.1|[::1] on the
 *   server's own port — or the Vite dev origin (5173) in dev mode only — or
 *   an exact origin configured in `allowedOrigins`.
 * - Requests without Origin (curl, local scripts) are allowed when Host is
 *   valid; AQ_TOKEN still applies on top when configured.
 */

export interface OriginHostOptions {
  /** Port the server listens on; same-origin browser requests use it. */
  port: number;
  /** Extra exact Host values (host or host:port) from local config. */
  allowedHosts?: string[];
  /** Extra exact Origin values (e.g. "http://office.local:4600") from local config. */
  allowedOrigins?: string[];
  /**
   * Host values that must match the Host header exactly, port
   * included (the saved office web address). Unlike hand-configured
   * allowedHosts, a bare entry here does NOT match other ports, and
   * subdomains/lookalikes never match.
   */
  exactAllowedHosts?: string[];
  /** Dev mode additionally allows the Vite dev-server origin on port 5173. */
  devMode?: boolean;
}

const LOCAL_HOSTNAMES = new Set(['localhost', '127.0.0.1', '::1']);

/** Split a Host header into hostname (lowercase, brackets stripped) and port. */
export function parseHostHeader(host: string): { hostname: string; port: string | null } | null {
  const value = host.trim().toLowerCase();
  if (!value || /\s/.test(value)) return null;
  if (value.startsWith('[')) {
    const close = value.indexOf(']');
    if (close < 0) return null;
    const hostname = value.slice(1, close);
    const rest = value.slice(close + 1);
    if (rest === '') return { hostname, port: null };
    if (!/^:\d+$/.test(rest)) return null;
    return { hostname, port: rest.slice(1) };
  }
  const parts = value.split(':');
  if (parts.length === 1) return { hostname: parts[0], port: null };
  if (parts.length === 2 && /^\d+$/.test(parts[1])) return { hostname: parts[0], port: parts[1] };
  return null;
}

export function isAllowedHost(host: string | undefined, options: OriginHostOptions): boolean {
  if (!host) return false;
  const normalized = host.trim().toLowerCase();
  if ((options.exactAllowedHosts ?? []).some((h) => h.trim().toLowerCase() === normalized)) {
    return true;
  }
  for (const extra of options.allowedHosts ?? []) {
    const candidate = extra.trim().toLowerCase();
    if (normalized === candidate) return true;
    // A bare hostname entry also matches that host on any port.
    const parsed = parseHostHeader(normalized);
    if (parsed && !candidate.includes(':') && parsed.hostname === candidate) return true;
  }
  const parsed = parseHostHeader(normalized);
  return !!parsed && LOCAL_HOSTNAMES.has(parsed.hostname);
}

export function isAllowedOrigin(origin: string | undefined, options: OriginHostOptions): boolean {
  if (origin === undefined || origin === '') return true; // non-browser local client
  const normalized = origin.trim().toLowerCase();
  if ((options.allowedOrigins ?? []).some((o) => o.trim().toLowerCase() === normalized)) return true;
  let url: URL;
  try {
    url = new URL(normalized);
  } catch {
    return false; // includes the opaque "null" origin
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!LOCAL_HOSTNAMES.has(hostname)) return false;
  const port = url.port === '' ? (url.protocol === 'https:' ? '443' : '80') : url.port;
  if (port === String(options.port)) return true;
  if (options.devMode && port === '5173') return true;
  return false;
}

/**
 * Decoded pathname of a raw request URL, or null when the percent-encoding
 * is malformed. The router decodes `%61pi` to `api`, so any guard that
 * pattern-matches the raw string (`startsWith('/api/')`) can be bypassed
 * with `/%61pi/state` — the guard must judge the same path the router
 * will dispatch. Decoding repeats (bounded) so double-encoded prefixes
 * are judged by their final form too.
 */
export function decodedPathname(rawUrl: string): string | null {
  let path = rawUrl.split('?')[0].split('#')[0];
  for (let i = 0; i < 4; i++) {
    let next: string;
    try {
      next = decodeURIComponent(path);
    } catch {
      return null;
    }
    if (next === path) return path;
    path = next;
  }
  return path;
}

/** True when the (decoded) request path targets the API, however encoded. */
export function isApiPath(rawUrl: string): boolean {
  const path = decodedPathname(rawUrl);
  return path !== null && (path === '/api' || path.startsWith('/api/'));
}

export interface OriginHostVerdict {
  ok: boolean;
  reason: string | null;
}

export function validateOriginHost(
  headers: { host?: string; origin?: string },
  options: OriginHostOptions,
): OriginHostVerdict {
  if (!isAllowedHost(headers.host, options)) {
    return { ok: false, reason: `Host not allowed: ${headers.host ?? '(missing)'}` };
  }
  if (!isAllowedOrigin(headers.origin, options)) {
    return { ok: false, reason: `Origin not allowed: ${headers.origin}` };
  }
  return { ok: true, reason: null };
}
