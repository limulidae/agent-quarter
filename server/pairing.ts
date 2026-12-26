import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Device pairing: how a phone gets into the office without ever seeing
 * the master access key.
 *
 * A signed-in screen asks for a pairing code (shown as a QR code and as
 * six digits). The code is single-use and lives five minutes. The phone
 * that presents it receives its OWN session secret in an HttpOnly
 * cookie; only the secret's hash is kept on disk (data/devices.json,
 * 0600), so a leaked devices file cannot be replayed, and revoking a
 * device invalidates exactly that session. The master key never appears
 * in a pairing payload, a QR code, or a device record.
 *
 * Device sessions deliberately live outside the company state file:
 * exporting or importing a company backup must never carry the ability
 * to sign in.
 */

export interface PairedDevice {
  id: string;
  /** Human label the device offered at pairing time ("iPhone", "Pixel 9"). */
  name: string;
  createdAt: string;
  lastSeenAt: string;
  /** SHA-256 hex of the device session secret. The secret itself is
   *  only ever in the device's cookie. */
  secretHash: string;
}

export interface PairingCode {
  code: string;
  expiresAt: number;
}

const CODE_TTL_MS = 5 * 60_000;
/** Wrong guesses allowed against one live code before it is burned. */
const MAX_CODE_ATTEMPTS = 10;
/** Claim attempts per source address per window (brute-force bound). */
const MAX_CLAIMS_PER_WINDOW = 10;
const CLAIM_WINDOW_MS = 5 * 60_000;
/** A paired device stays signed in this long; activity renews it. */
export const DEVICE_SESSION_MAX_AGE_SECONDS = 180 * 24 * 60 * 60;

function hashSecret(secret: string): string {
  return createHash('sha256').update(secret).digest('hex');
}

function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

export class Pairing {
  private devices: PairedDevice[] = [];
  private pending: { codeHash: string; expiresAt: number; attempts: number } | null = null;
  private claimAttempts = new Map<string, number[]>();
  private readonly file: string;
  private readonly now: () => number;

  constructor(dataDir: string, now: () => number = Date.now) {
    this.file = join(dataDir, 'devices.json');
    this.now = now;
    this.load();
  }

  private load(): void {
    try {
      if (!existsSync(this.file)) return;
      const parsed = JSON.parse(readFileSync(this.file, 'utf8')) as unknown;
      if (!Array.isArray(parsed)) return;
      // Keep only well-formed records: a hand-edited or torn file must
      // not resurrect a session with a missing hash.
      this.devices = parsed.filter(
        (d): d is PairedDevice =>
          typeof d === 'object' &&
          d !== null &&
          typeof (d as PairedDevice).id === 'string' &&
          typeof (d as PairedDevice).name === 'string' &&
          typeof (d as PairedDevice).secretHash === 'string' &&
          /^[0-9a-f]{64}$/.test((d as PairedDevice).secretHash),
      );
    } catch {
      /* unreadable devices file: nobody is paired; the master key and
         the start file still sign the owner in */
      this.devices = [];
    }
  }

  private persist(): void {
    mkdirSync(join(this.file, '..'), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(this.devices, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, this.file);
    try {
      chmodSync(this.file, 0o600);
    } catch {
      /* Windows: mode bits are best-effort */
    }
  }

  /** Start (or replace) the one live pairing code. Only its hash is kept. */
  startPairing(): PairingCode {
    const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
    const expiresAt = this.now() + CODE_TTL_MS;
    this.pending = { codeHash: hashSecret(code), expiresAt, attempts: 0 };
    return { code, expiresAt };
  }

  /**
   * Exchange a pairing code for a device session. Returns the secret to
   * put in the cookie, or an error a person can act on. The code is
   * consumed by success, expiry, or too many wrong guesses.
   */
  claim(
    code: string,
    deviceName: string,
    source: string,
  ): { secret: string; device: PairedDevice } | { error: string; status: number } {
    const now = this.now();
    const attempts = (this.claimAttempts.get(source) ?? []).filter((at) => now - at < CLAIM_WINDOW_MS);
    if (attempts.length >= MAX_CLAIMS_PER_WINDOW) {
      this.claimAttempts.set(source, attempts);
      return {
        error: 'Too many pairing tries from this device. Wait a few minutes and try again.',
        status: 429,
      };
    }
    attempts.push(now);
    this.claimAttempts.set(source, attempts);

    if (!this.pending || now > this.pending.expiresAt) {
      this.pending = null;
      return {
        error: 'That pairing code has expired. Show a new QR code on your computer and scan it again.',
        status: 410,
      };
    }
    if (!safeEqual(hashSecret(code.trim()), this.pending.codeHash)) {
      this.pending.attempts += 1;
      if (this.pending.attempts >= MAX_CODE_ATTEMPTS) this.pending = null;
      return { error: 'That code does not match. Check the six digits and try again.', status: 401 };
    }
    this.pending = null; // single use, whatever happens next
    const secret = randomBytes(32).toString('base64url');
    const device: PairedDevice = {
      id: `dev-${randomBytes(6).toString('hex')}`,
      name: deviceName.trim().slice(0, 60) || 'Paired device',
      createdAt: new Date(now).toISOString(),
      lastSeenAt: new Date(now).toISOString(),
      secretHash: hashSecret(secret),
    };
    this.devices.unshift(device);
    this.persist();
    return { secret, device };
  }

  /**
   * Drop sessions idle longer than DEVICE_SESSION_MAX_AGE_SECONDS
   * (activity renews lastSeenAt, so this is an idle expiry, matching
   * the cookie's Max-Age). An unreadable lastSeenAt counts as expired:
   * a hand-edited record must not become a never-expiring session.
   * Returns true when anything was removed.
   */
  private pruneExpired(now: number): boolean {
    const before = this.devices.length;
    this.devices = this.devices.filter((d) => {
      const lastSeen = Date.parse(d.lastSeenAt);
      return Number.isFinite(lastSeen) && now - lastSeen <= DEVICE_SESSION_MAX_AGE_SECONDS * 1000;
    });
    if (this.devices.length === before) return false;
    try {
      this.persist();
    } catch {
      /* the in-memory removal still ends the session this run */
    }
    return true;
  }

  /** Resolve a presented cookie secret to its device, or null. */
  deviceForSecret(secret: string): PairedDevice | null {
    if (!secret) return null;
    const now = this.now();
    this.pruneExpired(now);
    const presented = hashSecret(secret);
    const device = this.devices.find((d) => safeEqual(d.secretHash, presented));
    if (!device) return null;
    // Renew quietly at most once an hour so ordinary browsing does not
    // rewrite the file on every request.
    if (now - Date.parse(device.lastSeenAt) > 60 * 60_000) {
      device.lastSeenAt = new Date(now).toISOString();
      try {
        this.persist();
      } catch {
        /* a failed touch must not sign the device out */
      }
    }
    return device;
  }

  list(): Omit<PairedDevice, 'secretHash'>[] {
    this.pruneExpired(this.now());
    return this.devices.map(({ secretHash: _hash, ...rest }) => rest);
  }

  revoke(id: string): PairedDevice | null {
    const index = this.devices.findIndex((d) => d.id === id);
    if (index < 0) return null;
    const [removed] = this.devices.splice(index, 1);
    this.persist();
    return removed;
  }
}
