import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { CONFIG_SCHEMA_VERSION } from './migrate.js';

/**
 * "My office web address": the one address the owner already points at
 * this computer (their tunnel / VPN / reverse-proxy domain, e.g.
 * https://agent-quarter.example.com). Saving it here is the whole
 * setup — the Host/Origin guard then allows exactly that host and
 * origin, and pairing QR codes use it, so a phone can connect without
 * anyone hand-editing allowedHosts/allowedOrigins in config.
 *
 * Agent Quarter never publishes itself: the server still binds
 * 127.0.0.1, and this address only works if the owner's own tunnel or
 * proxy already forwards it here. The address lives in
 * config.local.json (local only, never in a company backup export).
 */

export interface OfficeAddress {
  /** Canonical origin, e.g. "https://agent-quarter.example.com". */
  origin: string;
  /** Exact Host header value allowed, e.g. "agent-quarter.example.com". */
  host: string;
  hostname: string;
}

export type OfficeAddressError =
  'empty' | 'wildcard' | 'credentials' | 'path' | 'scheme' | 'local' | 'invalid';

export type ParseOfficeAddressResult =
  { ok: true; address: OfficeAddress } | { ok: false; error: OfficeAddressError };

const LOCAL_HOSTNAMES = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

/** Plain-English reason per error code; the UI localizes by code. */
export const OFFICE_ADDRESS_ERRORS: Record<OfficeAddressError, string> = {
  empty: 'Paste your office web address first.',
  wildcard:
    'Wildcards are not allowed. Paste the one exact address your phone will open, like https://office.example.com.',
  credentials: 'That address contains a username or password. Paste only the address itself.',
  path: 'Paste only the address itself, without a page path, like https://office.example.com.',
  scheme: 'The address must start with https:// (or http:// for an address on your own network).',
  local:
    'That address only works on this computer. Paste the address your phone can reach (your domain or VPN address).',
  invalid: 'That does not look like a web address. Try something like https://office.example.com.',
};

function isIpv4(hostname: string): boolean {
  const parts = hostname.split('.');
  return (
    parts.length === 4 &&
    parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255 && String(Number(p)) === p)
  );
}

function isPrivateOrLocalIp(hostname: string): boolean {
  if (!isIpv4(hostname)) return false;
  const [a, b] = hostname.split('.').map(Number);
  return (
    a === 10 ||
    a === 127 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 169 && b === 254) ||
    a === 0
  );
}

function validHostname(hostname: string): boolean {
  if (!hostname || hostname.length > 253) return false;
  if (isIpv4(hostname)) return true;
  // A single label ("myserver") is a LAN name a phone may resolve via
  // the router/VPN; labels must still be plain DNS labels.
  return hostname.split('.').every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label));
}

/**
 * Parse what the owner pasted: a full URL or a bare domain. Bare
 * domains become https, except LAN names/IPs (no public certificate
 * exists for them) which become http. Only an exact host is ever
 * allowed — no wildcards, no subdomain tricks, no credentials, no
 * page path.
 */
export function parseOfficeAddress(input: unknown): ParseOfficeAddressResult {
  if (typeof input !== 'string' || input.trim() === '') return { ok: false, error: 'empty' };
  const raw = input.trim();
  if (/\s/.test(raw)) return { ok: false, error: 'invalid' };
  if (raw.includes('*')) return { ok: false, error: 'wildcard' };

  let candidate = raw;
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(candidate)) {
    // Bare domain: guess the scheme from the host shape.
    const hostPart = candidate.split('/')[0].split(':')[0].toLowerCase();
    const lan = isPrivateOrLocalIp(hostPart) || hostPart.endsWith('.local') || !hostPart.includes('.');
    candidate = `${lan ? 'http' : 'https'}://${candidate}`;
  }

  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    return { ok: false, error: 'invalid' };
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return { ok: false, error: 'scheme' };
  if (url.username || url.password) return { ok: false, error: 'credentials' };
  if ((url.pathname !== '/' && url.pathname !== '') || url.search || url.hash) {
    return { ok: false, error: 'path' };
  }
  const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (LOCAL_HOSTNAMES.has(hostname) || hostname.endsWith('.localhost')) {
    return { ok: false, error: 'local' };
  }
  if (!validHostname(hostname)) return { ok: false, error: 'invalid' };
  if (url.port && (Number(url.port) < 1 || Number(url.port) > 65535)) {
    return { ok: false, error: 'invalid' };
  }
  // url.host is the exact Host header a browser sends for this origin
  // (default ports omitted), which is what the guard must match.
  return { ok: true, address: { origin: url.origin, host: url.host.toLowerCase(), hostname } };
}

/** Guard inputs derived from the saved address (exact host + origin). */
export function officeAddressGuard(address: OfficeAddress | null): {
  exactAllowedHosts: string[];
  allowedOrigins: string[];
} {
  if (!address) return { exactAllowedHosts: [], allowedOrigins: [] };
  return { exactAllowedHosts: [address.host], allowedOrigins: [address.origin] };
}

/**
 * Persist (or clear) the address in config.local.json, preserving
 * every other setting (keys included). Same tmp+rename+0600 pattern
 * as the setup writer.
 */
export function writeOfficeAddressToConfigFile(configPath: string, origin: string | null): void {
  let local: Record<string, unknown> = {};
  if (existsSync(configPath)) {
    try {
      local = JSON.parse(readFileSync(configPath, 'utf8')) as Record<string, unknown>;
    } catch {
      throw new Error(
        'Your settings file could not be read, so the address was not saved. Nothing was changed.',
      );
    }
  }
  if (typeof local.schemaVersion !== 'number') local.schemaVersion = CONFIG_SCHEMA_VERSION; // #108
  if (origin) local.officeAddress = origin;
  else delete local.officeAddress;
  const tmp = `${configPath}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(local, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, configPath);
  try {
    chmodSync(configPath, 0o600);
  } catch {
    /* Windows: POSIX modes unsupported; file is still local-only. */
  }
}

export type AddressProbeResult =
  | { kind: 'reachable'; detail: string }
  | { kind: 'protected'; detail: string }
  | { kind: 'redirect'; detail: string }
  | { kind: 'unreachable'; detail: string };

/**
 * "Test my address": one GET of /api/welcome on the exact configured
 * origin — nothing else is ever fetched, redirects are reported not
 * followed, no credentials are sent, and only the status (plus the
 * welcome booleans) is read back. That bounds the probe to the
 * address the owner themselves configured and saved; it cannot be
 * aimed at any other host, path, or internal service. Master-only
 * and rate-limited at the route.
 */
export async function probeOfficeAddress(
  address: OfficeAddress,
  fetchImpl: typeof fetch = fetch,
): Promise<AddressProbeResult> {
  let res: Response;
  try {
    res = await fetchImpl(`${address.origin}/api/welcome`, {
      method: 'GET',
      redirect: 'manual',
      signal: AbortSignal.timeout(6000),
      headers: { accept: 'application/json' },
    });
  } catch (err) {
    const cause =
      err instanceof Error && /timed out|timeout|abort/i.test(err.message)
        ? 'It did not answer in time. Check the tunnel/proxy is running and points at this computer.'
        : 'It could not be reached. Check the spelling, and that your tunnel/proxy is running and points at this computer.';
    return { kind: 'unreachable', detail: cause };
  }
  if (res.status >= 300 && res.status < 400) {
    const location = res.headers.get('location') ?? '';
    let sameHost = false;
    try {
      sameHost = new URL(location, address.origin).host.toLowerCase() === address.host;
    } catch {
      /* unparseable redirect target: report as-is below */
    }
    return {
      kind: sameHost ? 'protected' : 'redirect',
      detail: sameHost
        ? 'Something in front of the office (like Cloudflare Access) asks for sign-in first. That is fine — your phone signs in there, then connects here.'
        : 'That address sends visitors somewhere else. Paste the final address your phone opens.',
    };
  }
  if (res.status === 401 || res.status === 403) {
    return {
      kind: 'protected',
      detail:
        'Something in front of the office (like Cloudflare Access) asks for sign-in first. That is fine — your phone signs in there, then connects here.',
    };
  }
  if (res.status === 200) {
    try {
      const body = (await res.json()) as { configured?: unknown };
      if (typeof body.configured === 'boolean') {
        return {
          kind: 'reachable',
          detail: 'Your office answered at that address. Show the QR code and scan it with your phone.',
        };
      }
    } catch {
      /* not the office's welcome answer */
    }
    return {
      kind: 'unreachable',
      detail: 'Something answered, but it was not Agent Quarter. Check the address points at this computer.',
    };
  }
  return {
    kind: 'unreachable',
    detail: `That address answered with an error (${res.status}). Check your tunnel/proxy points at this computer.`,
  };
}
