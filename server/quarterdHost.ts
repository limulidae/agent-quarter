import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { SERVICES } from '../shared/services.js';
import { cliBrain, mockBrain, QuarterdClient, type BrainExecutor } from '../quarterd/client.js';
import {
  registrationFromStored,
  type QuarterdMode,
  type QuarterdRegistration,
} from '../quarterd/deployment.js';
import type { AppConfig } from './config.js';
import { CONFIG_SCHEMA_VERSION } from './migrate.js';

/**
 * Office-side quarterd deployment: WHO may use this computer's AI
 * agents. Local-only is the default and needs no process at all —
 * the office on this computer dispatches locally as always, and
 * quarterd dials nothing. Only when the owner pastes a remote
 * server's pairing code does this manager register quarterd to that
 * one named server and start the outbound tunnel. Disconnecting
 * erases the stored token and kills the tunnel immediately.
 *
 * The registration (token included) lives in config.local.json only:
 * never in state, never in a company backup export, never returned
 * to the browser.
 */

export interface QuarterdStatus {
  mode: QuarterdMode;
  /** Registered server's public face; null in local-only mode. */
  server: { name: string; url: string } | null;
  /** Tunnel state: local-only / connecting / online / offline. */
  state: string;
  /** Brain ids a remote server may dispatch to (host allowlist). */
  brains: string[];
}

export type QuarterdAudit = (action: string, detail: string) => void;

/**
 * Brains this host offers a remote server: the labeled demo brain
 * plus every CLI subscription the owner actually joined on this
 * computer. API-key services are not offered — they need no host.
 * Rebuilt on every registration so joining/leaving a service is
 * reflected without a restart.
 */
export function hostBrains(config: AppConfig): Record<string, BrainExecutor> {
  const brains: Record<string, BrainExecutor> = { demo: mockBrain };
  const cwd = join(config.dataDir, 'workspaces');
  for (const def of SERVICES) {
    if (def.kind !== 'cli') continue;
    if (!config.services?.[def.id]?.connectedAt) continue;
    const template = config.adapters[def.adapter];
    if (!template?.command) continue;
    brains[def.id] = cliBrain(template, cwd);
  }
  return brains;
}

export class QuarterdHost {
  private client: QuarterdClient | null = null;

  constructor(
    private config: AppConfig,
    private audit: QuarterdAudit,
  ) {}

  /** Start the tunnel at boot only if the owner left it registered. */
  start(): void {
    const registration = this.config.quarterdRegistration ?? null;
    if (!registration) return; // local-only: dial nothing, ever
    this.client = this.newClient();
    this.client.start();
  }

  status(): QuarterdStatus {
    const registration = this.config.quarterdRegistration ?? null;
    return {
      mode: registration ? 'remote' : 'local-only',
      server: registration ? { name: registration.serverName, url: registration.url } : null,
      state: registration ? (this.client?.state ?? 'offline') : 'local-only',
      brains: Object.keys(hostBrains(this.config)),
    };
  }

  /**
   * Owner registers this host to one named remote server. Persisted
   * first (a crash must not leave a live tunnel nobody recorded),
   * then the tunnel (re)starts to exactly that server.
   */
  register(registration: QuarterdRegistration): QuarterdStatus {
    writeQuarterdToConfigFile(this.config.configPath ?? 'config.local.json', registration);
    this.config.quarterdRegistration = registration;
    if (!this.client) this.client = this.newClient();
    this.client.registerRemote(registration);
    return this.status();
  }

  /**
   * Back to local-only: erase the stored registration (token gone
   * from disk), kill the tunnel, refuse further remote tasks.
   */
  switchToLocalOnly(): QuarterdStatus {
    const previous = this.config.quarterdRegistration ?? null;
    writeQuarterdToConfigFile(this.config.configPath ?? 'config.local.json', null);
    this.config.quarterdRegistration = null;
    this.client?.switchToLocalOnly();
    if (!previous) {
      this.audit(
        'quarterd.local-only',
        "This computer's AI agents are local-only; no remote server may use them",
      );
    }
    return this.status();
  }

  stop(): void {
    this.client?.stop();
    this.client = null;
  }

  private newClient(): QuarterdClient {
    return new QuarterdClient({
      mode: this.config.quarterdRegistration ? 'remote' : 'local-only',
      registration: this.config.quarterdRegistration ?? null,
      hostId: hostname(),
      brains: hostBrains(this.config),
      // Outward work stays refused through the tunnel unless a future
      // host policy says otherwise; boss approval alone is not enough
      // for a remote server to send as the boss.
      allowOutward: false,
      onAudit: (action, detail) => this.audit(action, detail),
    });
  }
}

/**
 * Persist (or erase) the quarterd registration in config.local.json,
 * preserving every other setting. Same tmp+rename+0600 pattern as
 * the office-address writer.
 */
export function writeQuarterdToConfigFile(
  configPath: string,
  registration: QuarterdRegistration | null,
): void {
  let local: Record<string, unknown> = {};
  if (existsSync(configPath)) {
    try {
      local = JSON.parse(readFileSync(configPath, 'utf8')) as Record<string, unknown>;
    } catch {
      throw new Error(
        'Your settings file could not be read, so the change was not saved. Nothing was changed.',
      );
    }
  }
  if (typeof local.schemaVersion !== 'number') local.schemaVersion = CONFIG_SCHEMA_VERSION;
  if (registration) {
    local.quarterd = {
      mode: 'remote',
      serverName: registration.serverName,
      url: registration.url,
      token: registration.token,
    };
  } else {
    // Local-only is the default; no section means nobody remote.
    delete local.quarterd;
  }
  const tmp = `${configPath}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(local, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, configPath);
  try {
    chmodSync(configPath, 0o600);
  } catch {
    /* Windows: POSIX modes unsupported; file is still local-only. */
  }
}

export { registrationFromStored };
