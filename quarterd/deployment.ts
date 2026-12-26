/**
 * Deployment modes: quarterd is the policy gatekeeper deciding WHO may
 * use this computer's AI agents. There are exactly two deployments:
 *
 * - `local-only` (the default): the agents serve only the office on
 *   this same computer. quarterd makes NO outbound connection, and no
 *   remote server can register or dispatch anything until the owner
 *   explicitly switches mode.
 * - `remote`: the owner explicitly registers quarterd to ONE named
 *   remote server by pasting the pairing code that server issued
 *   (server address + token inside). Only that authenticated server
 *   may dispatch, and only to brains allowlisted on this host.
 *   Switching back to local-only kills the tunnel, erases the stored
 *   token, and refuses every further remote task.
 *
 * The mode gate lives in quarterd itself (see client.ts), not just in
 * the office UI: a remote task that arrives while local-only is
 * refused even if some other program crafted it.
 */

export type QuarterdMode = 'local-only' | 'remote';

/** What the owner registered: one named remote server. Token is secret. */
export interface QuarterdRegistration {
  /** Human name the server calls itself, e.g. "Santino's cloud office". */
  serverName: string;
  /** WebSocket address quarterd dials out to (wss:// beyond localhost). */
  url: string;
  /** Pairing token that server issued. Local config only, never shown. */
  token: string;
}

export type PairingCodeError = 'empty' | 'invalid' | 'scheme' | 'credentials';

export type ParsePairingCodeResult =
  { ok: true; registration: QuarterdRegistration } | { ok: false; error: PairingCodeError };

/** Plain-English reason per error code; the UI localizes by code. */
export const PAIRING_CODE_ERRORS: Record<PairingCodeError, string> = {
  empty: 'Paste the pairing code your remote server gave you first.',
  invalid:
    'That does not look like a pairing code. Copy the whole code from your remote server and paste it again.',
  scheme:
    'That pairing code points at an unencrypted address. Remote servers must use wss:// so the token and task text stay private.',
  credentials: 'That pairing code contains a username or password in the address, so it was refused.',
};

const PAIRING_PREFIX = 'AQ1.';
const MAX_CODE_CHARS = 4096;
const MAX_NAME_CHARS = 80;
const MAX_TOKEN_CHARS = 512;

function isLocalHostname(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1';
}

/**
 * Validate a remote server address: wss:// always, plain ws:// only to
 * this same computer (local testing). No credentials, query, or
 * fragment — the token travels in the hello message, never in a URL
 * that could land in logs.
 */
export function validateRemoteUrl(
  raw: unknown,
): { ok: true; url: string } | { ok: false; error: PairingCodeError } {
  if (typeof raw !== 'string' || !raw.trim()) return { ok: false, error: 'invalid' };
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return { ok: false, error: 'invalid' };
  }
  if (url.username || url.password) return { ok: false, error: 'credentials' };
  if (url.search || url.hash) return { ok: false, error: 'invalid' };
  if (url.protocol === 'ws:' && isLocalHostname(url.hostname)) return { ok: true, url: url.href };
  if (url.protocol !== 'wss:') return { ok: false, error: 'scheme' };
  if (!url.hostname) return { ok: false, error: 'invalid' };
  return { ok: true, url: url.href };
}

/** Strip control characters and cap the server's display name. */
export function sanitizeServerName(raw: unknown, fallbackUrl?: string): string {
  const cleaned =
    typeof raw === 'string'
      ? raw
          // eslint-disable-next-line no-control-regex
          .replace(/[\u0000-\u001f\u007f]/g, ' ')
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, MAX_NAME_CHARS)
      : '';
  if (cleaned) return cleaned;
  if (fallbackUrl) {
    try {
      return new URL(fallbackUrl).hostname;
    } catch {
      /* fall through */
    }
  }
  return 'Remote server';
}

/**
 * A pairing code is `AQ1.` + base64url(JSON {v, name, url, token}).
 * The remote server shows it once; the owner pastes it on the host.
 * It carries everything quarterd needs to know where the remote is —
 * the owner never edits a config file or types an address by hand.
 */
export function encodePairingCode(registration: QuarterdRegistration): string {
  const payload = JSON.stringify({
    v: 1,
    name: registration.serverName,
    url: registration.url,
    token: registration.token,
  });
  return PAIRING_PREFIX + Buffer.from(payload, 'utf8').toString('base64url');
}

export function parsePairingCode(raw: unknown): ParsePairingCodeResult {
  if (typeof raw !== 'string' || !raw.trim()) return { ok: false, error: 'empty' };
  const code = raw.trim();
  if (code.length > MAX_CODE_CHARS || !code.startsWith(PAIRING_PREFIX))
    return { ok: false, error: 'invalid' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(code.slice(PAIRING_PREFIX.length), 'base64url').toString('utf8'));
  } catch {
    return { ok: false, error: 'invalid' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { ok: false, error: 'invalid' };
  const m = parsed as Record<string, unknown>;
  if (m.v !== 1) return { ok: false, error: 'invalid' };
  if (typeof m.token !== 'string' || m.token.length < 8 || m.token.length > MAX_TOKEN_CHARS)
    return { ok: false, error: 'invalid' };
  const url = validateRemoteUrl(m.url);
  if (!url.ok) return url;
  return {
    ok: true,
    registration: {
      serverName: sanitizeServerName(m.name, url.url),
      url: url.url,
      token: m.token,
    },
  };
}

/**
 * Fail-closed read of a stored registration (config.local.json): any
 * malformed field means local-only, never a half-registered remote.
 */
export function registrationFromStored(raw: unknown): QuarterdRegistration | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const m = raw as Record<string, unknown>;
  if (m.mode !== 'remote') return null;
  if (typeof m.token !== 'string' || m.token.length < 8 || m.token.length > MAX_TOKEN_CHARS) return null;
  const url = validateRemoteUrl(m.url);
  if (!url.ok) return null;
  return { serverName: sanitizeServerName(m.serverName, url.url), url: url.url, token: m.token };
}
