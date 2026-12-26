import { spawn } from 'cross-spawn';
import { createHash } from 'node:crypto';
import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { delimiter, join } from 'node:path';
import {
  MODEL_LIST_TTL_MS,
  SERVICES,
  modelsSupported,
  serviceDef,
  serviceKeySentinel,
  suggestModelAlternatives,
  type AvailableModel,
  type CliAccountInfo,
  type ServiceDef,
  type ServiceId,
  type ServiceStatus,
} from '../shared/services.js';
import { isActiveTask, type ModelConfig, type OfficeState } from '../shared/types.js';
import { isDemoMode, SETUP_MODEL_ID, type AppConfig, type ServiceConnection } from './config.js';
import {
  maskKey,
  sameUrlOrigin,
  testSetupConnection,
  writeSetupToConfigFile,
  type SetupInput,
} from './setup.js';
import type { Store } from './store.js';
import { childEnv } from './adapters.js';
import { CONFIG_SCHEMA_VERSION } from './migrate.js';
import { modelNameError, moveEmployeeToBrain } from './routing.js';
import { apiKeyError } from './validate.js';
import { readCappedJson } from './readBody.js';
import { MAX_MODELS } from './import.js';

/**
 * Many AI services at once. The user may connect every subscription they
 * have (Claude Max, Cursor Pro, Antigravity, Gemini, API keys, their own
 * endpoint) and give different employees different brains. Connections
 * (and any API keys) live ONLY in config.local.json under `services`;
 * state.json holds just the brain entries employees point at, with a
 * sentinel instead of a key. Status is honest: a CLI found on PATH is
 * "installed, sign-in not verified", never "connected" by itself.
 */

export interface ServiceInfo {
  id: ServiceId;
  status: ServiceStatus;
  /** Brain entry employees use for this service. */
  modelId: string;
  /** CLI version line when probed, e.g. "2.0.14 (Claude Code)". */
  version?: string;
  /** Executable found on PATH (cli services). */
  installed?: boolean;
  /** Masked key, last 4 only (api services). */
  keyMasked?: string;
  model?: string;
  baseUrl?: string;
  /** True when this service provides the default brain for new employees. */
  isDefaultBrain: boolean;
  /** User said it runs on their own machines; confidential work may use it. */
  internal?: boolean;
  /** Account facts the CLI reported about itself (cli services, local only). */
  account?: CliAccountInfo;
  /** Models this account currently offers, from the last live probe. */
  availableModels?: AvailableModel[];
  /** Whether a live model list can be asked for at all. */
  modelsSupported: boolean;
  /** When the model list was last successfully fetched (ISO). */
  modelsUpdatedAt?: string;
  /** True when the list shown is older than the TTL or a refresh failed. */
  modelsStale?: boolean;
  /** Plain-language reason the last refresh failed, if it did. */
  modelsError?: string;
  /**
   * Employees whose chosen model is no longer in the refreshed list.
   * Their setting is kept as-is; this only warns and suggests.
   */
  missingEmployeeModels?: {
    employeeId: string;
    employeeName: string;
    modelName: string;
    suggestions: string[];
  }[];
}

export interface ServicesReport {
  services: ServiceInfo[];
  defaultBrainModelId: string;
  /** Only services proven working (API test success / real CLI task). */
  verifiedCount: number;
  /** Services the user added, verified or not (demo excluded). */
  joinedCount: number;
}

/** Hash of the exact credentials an API test ran against (never the key). */
export function credentialFingerprint(apiKey: string, baseUrl: string, model: string): string {
  return createHash('sha256').update(`${apiKey}\n${baseUrl}\n${model}`).digest('hex');
}

function isJoined(connection: ServiceConnection | undefined): boolean {
  return Boolean(connection?.connectedAt);
}

/** Find an executable on PATH without running it. Windows checks PATHEXT. */
export function findOnPath(
  command: string,
  pathEnv: string = process.env.PATH ?? '',
  platform: string = process.platform,
): string | null {
  if (!command) return null;
  if (command.includes('/') || command.includes('\\')) {
    try {
      accessSync(command, constants.X_OK);
      return command;
    } catch {
      return existsSync(command) ? command : null;
    }
  }
  const pathext = (process.env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean);
  // A command already carrying an executable extension (claude.cmd) is
  // tried as given, not only as claude.cmd.exe / claude.cmd.cmd (#49).
  const alreadyHasExt =
    platform === 'win32' && pathext.some((ext) => command.toLowerCase().endsWith(ext.toLowerCase()));
  const exts = platform === 'win32' ? (alreadyHasExt ? [''] : pathext) : [''];
  for (const dir of pathEnv.split(delimiter).filter(Boolean)) {
    for (const ext of exts) {
      const candidate = join(dir, command + ext.toLowerCase());
      const candidateUpper = join(dir, command + ext.toUpperCase());
      for (const path of ext ? [candidate, candidateUpper] : [candidate]) {
        try {
          accessSync(path, constants.X_OK);
          return path;
        } catch {
          if (platform === 'win32' && existsSync(path)) return path;
        }
      }
    }
  }
  return null;
}

/**
 * Ask a CLI for its version. This never sends a prompt, so it spends no
 * subscription quota and proves nothing about sign-in — the UI labels it
 * exactly that way. Bounded by a timeout and a hard kill.
 */
export function probeVersion(
  commandPath: string,
  timeoutMs = 3000,
): Promise<{ ok: boolean; version?: string }> {
  return new Promise((resolve) => {
    let out = '';
    let settled = false;
    const done = (result: { ok: boolean; version?: string }) => {
      if (!settled) {
        settled = true;
        resolve(result);
      }
    };
    let child;
    try {
      // cross-spawn quotes .cmd/.bat paths correctly on Windows, including
      // user folders with spaces; a bare shell spawn did not (#49).
      child = spawn(commandPath, ['--version'], { stdio: ['ignore', 'pipe', 'pipe'], env: childEnv() });
    } catch {
      return done({ ok: false });
    }
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      done({ ok: false });
    }, timeoutMs);
    child.stdout?.on('data', (chunk: Buffer) => {
      out += chunk.toString();
      if (out.length > 4096) child.kill('SIGKILL');
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      out += chunk.toString();
      if (out.length > 4096) child.kill('SIGKILL');
    });
    child.on('error', () => {
      clearTimeout(timer);
      done({ ok: false });
    });
    child.on('close', (code: number | null) => {
      clearTimeout(timer);
      const firstLine = out.trim().split('\n')[0]?.trim().slice(0, 80);
      done(code === 0 ? { ok: true, version: firstLine || undefined } : { ok: false });
    });
  });
}

/** Run a CLI subcommand, bounded, stdin closed. Never sends a prompt. */
export function runCliProbe(
  commandPath: string,
  args: string[],
  timeoutMs = 8000,
): Promise<{ ok: boolean; code: number | null; out: string }> {
  return new Promise((resolve) => {
    let out = '';
    let settled = false;
    const done = (r: { ok: boolean; code: number | null; out: string }) => {
      if (!settled) {
        settled = true;
        resolve(r);
      }
    };
    let child;
    try {
      child = spawn(commandPath, args, { stdio: ['ignore', 'pipe', 'pipe'], env: childEnv() });
    } catch {
      return done({ ok: false, code: null, out: '' });
    }
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      done({ ok: false, code: null, out });
    }, timeoutMs);
    const onData = (chunk: Buffer) => {
      out += chunk.toString();
      if (out.length > 65536) child.kill('SIGKILL');
    };
    child.stdout?.on('data', onData);
    child.stderr?.on('data', onData);
    child.on('error', () => {
      clearTimeout(timer);
      done({ ok: false, code: null, out });
    });
    child.on('close', (code: number | null) => {
      clearTimeout(timer);
      done({ ok: code === 0, code, out });
    });
  });
}

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;
function parseJsonLoose(out: string): Record<string, unknown> | null {
  const start = out.indexOf('{');
  const end = out.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(out.slice(start, end + 1)) as Record<string, unknown>;
  } catch {
    return null;
  }
}
const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);

/** `claude auth status` JSON: loggedIn, email, subscriptionType, planTier, loginExpiresAt. */
export function parseClaudeAuth(out: string): CliAccountInfo | undefined {
  const d = parseJsonLoose(out);
  if (!d || typeof d.loggedIn !== 'boolean') return undefined;
  if (!d.loggedIn) return { signedIn: false };
  const tier = str(d.planTier);
  const plan = tier
    ? tier.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase())
    : str(d.subscriptionType)?.replace(/\b\w/g, (c) => c.toUpperCase());
  return { signedIn: true, email: str(d.email), plan, loginExpiresAt: str(d.loginExpiresAt) };
}

/** `cursor-agent status --format json` + `about --format json` (subscriptionTier). */
export function parseCursorAccount(statusOut: string, aboutOut = ''): CliAccountInfo | undefined {
  const d = parseJsonLoose(statusOut);
  if (d && typeof d.isAuthenticated === 'boolean') {
    if (!d.isAuthenticated) return { signedIn: false };
    const info = (d.userInfo ?? {}) as Record<string, unknown>;
    const about = parseJsonLoose(aboutOut);
    return {
      signedIn: true,
      email: str(info.email) ?? str(about?.userEmail),
      plan: str(about?.subscriptionTier),
    };
  }
  const m = statusOut.match(/Logged in as\s+(\S+@\S+)/i);
  if (m) return { signedIn: true, email: m[1] };
  if (/not (logged|signed) in/i.test(statusOut)) return { signedIn: false };
  return undefined;
}

/** `agy login --status`: exit 0 signed in, prints "Signed in as <email> (...)". */
export function parseAgyLogin(out: string, code: number | null): CliAccountInfo | undefined {
  const m = out.match(EMAIL_RE);
  // Exit 0 alone is not proof of sign-in: a wrapper or stub that prints
  // anything (a version string, a banner) and exits 0 must stay
  // "unknown", never "verified". Require the signed-in evidence itself.
  if (code === 0 && (m || /signed in/i.test(out))) return { signedIn: true, email: m?.[0] };
  if (code === 1 || /not (logged|signed) in/i.test(out)) return { signedIn: false };
  return undefined;
}

/** `agy usage --json`: quota groups/buckets with remaining_fraction + reset_time. */
export function parseAgyUsage(out: string): CliAccountInfo['quota'] {
  const d = parseJsonLoose(out);
  const groups = ((d?.command as Record<string, unknown>)?.data as Record<string, unknown>)?.groups;
  if (!Array.isArray(groups)) return undefined;
  const quota: NonNullable<CliAccountInfo['quota']> = [];
  for (const g of groups as Record<string, unknown>[]) {
    for (const b of (Array.isArray(g.buckets) ? g.buckets : []) as Record<string, unknown>[]) {
      if (b.disabled) continue;
      quota.push({
        label: `${str(g.name) ?? ''} · ${str(b.name) ?? ''}`.trim(),
        remainingPercent:
          typeof b.remaining_fraction === 'number' ? Math.round(b.remaining_fraction * 100) : undefined,
        resetsAt: str(b.reset_time),
      });
    }
  }
  return quota.length ? quota : undefined;
}

/** `opencode auth list`: provider credential lines, "N credentials". Config-file keys may not show. */
export function parseOpencodeAuth(out: string): CliAccountInfo | undefined {
  const count = out.match(/(\d+)\s+credentials?/i);
  const providers = [...out.matchAll(/^[^\w\n]*([A-Z][\w .+-]*?)\s*\((?:oauth|api)\)/gim)].map((m) =>
    m[1].trim(),
  );
  if (!count && providers.length === 0) return undefined;
  const n = count ? Number(count[1]) : providers.length;
  return { signedIn: n > 0, providers: providers.length ? providers : undefined };
}

/** Model list lines: cursor "id - Label", agy "id\tLabel". */
export function parseModelList(out: string): AvailableModel[] {
  const models: AvailableModel[] = [];
  for (const line of out.split('\n')) {
    const m = line.trim().match(/^([A-Za-z0-9][\w.-]*)(?:\s+-\s+|\t)(.+)$/);
    if (!m || /^(available|fetching)/i.test(m[1])) continue;
    const label = m[2].replace(/\s*\(current.*$/i, '').trim();
    if (!models.some((x) => x.id === m[1])) models.push({ id: m[1], label });
  }
  return models;
}

/** `opencode models`: one `provider/model` id per line (official CLI docs). */
export function parseOpencodeModelList(out: string): AvailableModel[] {
  const models: AvailableModel[] = [];
  for (const line of out.split('\n')) {
    const id = line.trim();
    if (!/^[\w.-]+\/[\w.:-]+$/.test(id)) continue;
    if (!models.some((x) => x.id === id)) models.push({ id, label: id });
  }
  return models;
}

/** OpenAI-compatible `GET /models`: { data: [{ id, display_name? }] }. */
export const MAX_AVAILABLE_MODELS = 1000;

export function parseApiModelList(payload: unknown): AvailableModel[] {
  const root = payload as { data?: unknown; models?: unknown } | null;
  const rows = Array.isArray(root?.data) ? root.data : Array.isArray(root?.models) ? root.models : [];
  const models: AvailableModel[] = [];
  const seen = new Set<string>();
  for (const row of rows as Record<string, unknown>[]) {
    if (models.length >= MAX_AVAILABLE_MODELS) break;
    const id = str(row?.id) ?? str(row?.name)?.replace(/^models\//, '');
    // Endpoint-supplied ids become --model argv later: flag-shaped or
    // control-character ids never enter the picker.
    if (!id || id.length > 200 || seen.has(id) || modelNameError(id)) continue;
    seen.add(id);
    const label = (str(row.display_name) ?? str(row.displayName) ?? id).slice(0, 200);
    models.push({ id, label });
  }
  return models.sort((a, b) => a.id.localeCompare(b.id));
}

const accountCache = new Map<string, { at: number; account?: CliAccountInfo }>();
const accountInFlight = new Map<string, Promise<{ account?: CliAccountInfo }>>();

/**
 * Ask a CLI who is signed in. Verified commands (from each CLI's --help,
 * 2026-12-25): claude auth status; cursor-agent status/about; agy login
 * --status, agy usage --json; opencode auth list. Gemini CLI has no
 * status command — account stays unknown, never guessed. No prompt is
 * sent, so no quota is spent. Model lists are probed separately below:
 * lineups change constantly, so they get their own short-TTL cache and
 * an explicit refresh path.
 */
export async function probeCliAccount(
  serviceId: ServiceId,
  commandPath: string,
): Promise<{ account?: CliAccountInfo }> {
  const key = `${serviceId}:${commandPath}`;
  const cached = accountCache.get(key);
  if (cached && Date.now() - cached.at < 60_000) return cached;
  const inFlight = accountInFlight.get(key);
  if (inFlight) return inFlight;
  const run = probeCliAccountNow(serviceId, commandPath, key);
  accountInFlight.set(key, run);
  try {
    return await run;
  } finally {
    accountInFlight.delete(key);
  }
}

async function probeCliAccountNow(
  serviceId: ServiceId,
  commandPath: string,
  key: string,
): Promise<{ account?: CliAccountInfo }> {
  let result: { account?: CliAccountInfo } = {};
  try {
    if (serviceId === 'claude-code') {
      const r = await runCliProbe(commandPath, ['auth', 'status']);
      result = { account: parseClaudeAuth(r.out) };
    } else if (serviceId === 'cursor') {
      const [status, about] = await Promise.all([
        runCliProbe(commandPath, ['status', '--format', 'json']),
        runCliProbe(commandPath, ['about', '--format', 'json']),
      ]);
      result = { account: parseCursorAccount(status.out, about.out) };
    } else if (serviceId === 'antigravity') {
      const [login, usage] = await Promise.all([
        runCliProbe(commandPath, ['login', '--status']),
        runCliProbe(commandPath, ['usage', '--json'], 15000),
      ]);
      const account = parseAgyLogin(login.out, login.code);
      if (account?.signedIn) account.quota = parseAgyUsage(usage.out);
      result = { account };
    } else if (serviceId === 'opencode') {
      const r = await runCliProbe(commandPath, ['auth', 'list']);
      result = { account: parseOpencodeAuth(r.out) };
    }
  } catch {
    result = {};
  }
  accountCache.set(key, { at: Date.now(), ...result });
  return result;
}

/* ------------------------------------------------------------------ */
/* Live model catalog: short TTL cache + explicit refresh              */
/* ------------------------------------------------------------------ */

export interface ModelListResult {
  ok: boolean;
  supported: boolean;
  models: AvailableModel[];
  /** ISO time of the last successful fetch, if any. */
  updatedAt?: string;
  /** The list shown is past its TTL or the latest refresh failed. */
  stale: boolean;
  /** Plain-language failure reason, when the latest refresh failed. */
  error?: string;
}

interface ModelCacheEntry {
  /** Account identity the list belongs to (CLI path / key fingerprint). */
  ownerKey: string;
  models: AvailableModel[];
  updatedAt: number;
  lastAttemptAt: number;
  error?: string;
}

const modelCache = new Map<ServiceId, ModelCacheEntry>();
/**
 * In-flight refreshes keyed by service AND account owner: a key or
 * endpoint change (or a disconnect) mid-refresh must not join the old
 * account's probe and hand its model list to the new account.
 */
const modelRefreshInFlight = new Map<string, { generation: number; promise: Promise<ModelListResult> }>();
/**
 * Bumped whenever a service's cache is cleared (disconnect): a refresh
 * that started before the clear may not write its result back after it.
 */
const modelCacheGeneration = new Map<ServiceId, number>();

/** Test/ops hook: forget cached model lists (one service, or all). */
export function clearModelCache(id?: ServiceId): void {
  if (id) {
    modelCache.delete(id);
    modelCacheGeneration.set(id, (modelCacheGeneration.get(id) ?? 0) + 1);
  } else {
    const known = new Set<ServiceId>([
      ...modelCache.keys(),
      ...modelCacheGeneration.keys(),
      ...[...modelRefreshInFlight.keys()].map((key) => key.split('\n')[0] as ServiceId),
    ]);
    modelCache.clear();
    for (const key of known) {
      modelCacheGeneration.set(key, (modelCacheGeneration.get(key) ?? 0) + 1);
    }
  }
}

/** Wait for a background refresh (connect triggers one) to settle. */
export async function awaitModelRefresh(id: ServiceId): Promise<ModelListResult | undefined> {
  for (const [key, inFlight] of modelRefreshInFlight) {
    if (key.startsWith(`${id}\n`)) return inFlight.promise;
  }
  const def = serviceDef(id);
  const entry = modelCache.get(id);
  return def && entry ? cachedResult(def, entry, Date.now()) : undefined;
}

function modelOwnerKey(config: AppConfig, def: ServiceDef): string {
  if (def.kind === 'cli') return `cli:${cliCommandFor(config, def)}`;
  const connection = config.services?.[def.id];
  const legacy = legacyServiceId(config) === def.id ? config.setup : null;
  return `api:${credentialFingerprint(
    connection?.apiKey ?? legacy?.apiKey ?? '',
    connection?.baseUrl ?? legacy?.baseUrl ?? def.baseUrl ?? '',
    '',
  )}`;
}

export interface MissingSpecificModel {
  employeeId: string;
  employeeName: string;
  modelName: string;
  suggestions: string[];
}

/**
 * Round 22: every employee whose chosen specific model has vanished
 * from their account's last known model list. Computed from the
 * catalog cache (only lists belonging to the currently connected
 * account count — a previous account's list proves nothing), so the
 * state push, the task form, the org chart and dispatch can all warn
 * plainly. The setting is never changed here: warn, suggest, and let
 * the boss pick — silently swapping models is the bug this prevents.
 * No known list (never refreshed, refresh failed empty) = no warning:
 * absence of evidence is not evidence the model is gone.
 */
export function missingSpecificModels(config: AppConfig, state: OfficeState): MissingSpecificModel[] {
  const warnings: MissingSpecificModel[] = [];
  for (const def of SERVICES) {
    const entry = modelCache.get(def.id);
    if (!entry || entry.models.length === 0) continue;
    if (entry.ownerKey !== modelOwnerKey(config, def)) continue;
    for (const employee of state.employees) {
      const chosen = employee.modelName?.trim();
      if (!chosen || employee.defaultModelId !== def.modelId) continue;
      if (entry.models.some((m) => m.id === chosen)) continue;
      warnings.push({
        employeeId: employee.id,
        employeeName: employee.name,
        modelName: chosen,
        suggestions: suggestModelAlternatives(entry.models, chosen),
      });
    }
  }
  return warnings;
}

/**
 * Round 23: the last known model ids for a brain, for preview-time
 * warnings (architect plan naming a vanished specific model). Null
 * when there is no trustworthy list — never refreshed, refresh failed
 * empty, or the cached list belongs to a different account — so
 * callers warn only on evidence, never on absence of it.
 */
export function knownModelsForBrain(config: AppConfig, brainId: string): string[] | null {
  const def = SERVICES.find((d) => d.modelId === brainId);
  if (!def) return null;
  const entry = modelCache.get(def.id);
  if (!entry || entry.models.length === 0) return null;
  if (entry.ownerKey !== modelOwnerKey(config, def)) return null;
  return entry.models.map((m) => m.id);
}

function cachedResult(def: ServiceDef, entry: ModelCacheEntry | undefined, now: number): ModelListResult {
  if (!entry) return { ok: false, supported: modelsSupported(def), models: [], stale: true };
  return {
    ok: !entry.error,
    supported: true,
    models: entry.models,
    updatedAt: entry.updatedAt ? new Date(entry.updatedAt).toISOString() : undefined,
    stale: Boolean(entry.error) || now - entry.updatedAt >= MODEL_LIST_TTL_MS,
    error: entry.error,
  };
}

async function fetchCliModels(def: ServiceDef, config: AppConfig): Promise<AvailableModel[]> {
  const found = findOnPath(cliCommandFor(config, def));
  if (!found) throw new Error(`${def.name} was not found on this computer.`);
  const r = await runCliProbe(found, ['models'], 15000);
  const models = def.id === 'opencode' ? parseOpencodeModelList(r.out) : parseModelList(r.out);
  if (!r.ok || models.length === 0) {
    throw new Error(`${def.name} did not return a model list. Check it is signed in, then refresh again.`);
  }
  return models;
}

async function fetchApiModels(
  def: ServiceDef,
  config: AppConfig,
  fetchFn: typeof fetch,
): Promise<AvailableModel[]> {
  const connection = config.services?.[def.id];
  const legacy = legacyServiceId(config) === def.id ? config.setup : null;
  const baseUrl = (connection?.baseUrl ?? legacy?.baseUrl ?? def.baseUrl ?? '').replace(/\/+$/, '');
  if (!baseUrl) throw new Error(`Add the ${def.name} service address first, then refresh.`);
  const apiKey = connection?.apiKey ?? legacy?.apiKey;
  const headers: Record<string, string> = { accept: 'application/json' };
  if (apiKey) {
    headers.authorization = `Bearer ${apiKey}`;
    if (def.id === 'anthropic-api') {
      headers['x-api-key'] = apiKey;
      headers['anthropic-version'] = '2023-06-01';
    }
  }
  let res: Response;
  try {
    res = await fetchFn(`${baseUrl}/models`, {
      headers,
      // Never follow redirects: undici strips Authorization cross-origin
      // but not x-api-key, and a redirected reply would be trusted as
      // this service's model list.
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    throw new Error(`Could not reach ${def.name} to ask for its models. Check the address and network.`);
  }
  if (!res.ok) {
    throw new Error(
      res.status === 401 || res.status === 403
        ? `${def.name} refused the key (HTTP ${res.status}). Check the key, then refresh again.`
        : `${def.name} could not list its models (HTTP ${res.status}).`,
    );
  }
  const models = parseApiModelList(await readCappedJson(res));
  if (models.length === 0) throw new Error(`${def.name} returned no models.`);
  return models;
}

/**
 * The current models under this account, live. Within the TTL the cached
 * list is served; past it (or with force) the CLI / endpoint is re-probed.
 * A failed refresh keeps the previous list, labeled stale with the reason
 * — never silently swapped, never presented as fresh.
 */
export const FORCE_REFRESH_BURST = 5;
export const FORCE_REFRESH_WINDOW_MS = 60_000;
const forceRefreshAttempts = new Map<string, number[]>();

export async function refreshServiceModels(
  config: AppConfig,
  id: string,
  opts: { force?: boolean; fetchFn?: typeof fetch; now?: number } = {},
): Promise<ModelListResult> {
  const def = serviceDef(id);
  if (!def || !modelsSupported(def)) {
    return { ok: false, supported: false, models: [], stale: false };
  }
  const now = opts.now ?? Date.now();
  const ownerKey = modelOwnerKey(config, def);
  let entry = modelCache.get(def.id);
  if (entry && entry.ownerKey !== ownerKey) {
    // Different account/address: the old list belongs to someone else.
    modelCache.delete(def.id);
    entry = undefined;
  }
  if (!opts.force && entry && now - entry.lastAttemptAt < MODEL_LIST_TTL_MS) {
    return cachedResult(def, entry, now);
  }
  // Force is the Refresh button, not a loop: re-probing spawns the CLI
  // or calls the endpoint with the saved key. A small burst is fine
  // (fix the key, press Refresh again); sustained hammering serves the
  // last result instead of spawning/calling without bound.
  if (opts.force && entry) {
    const attempts = (forceRefreshAttempts.get(def.id) ?? []).filter(
      (at) => now - at < FORCE_REFRESH_WINDOW_MS,
    );
    if (attempts.length >= FORCE_REFRESH_BURST) {
      forceRefreshAttempts.set(def.id, attempts);
      return cachedResult(def, entry, now);
    }
    attempts.push(now);
    forceRefreshAttempts.set(def.id, attempts);
  }
  const inFlightKey = `${def.id}\n${ownerKey}`;
  const generation = modelCacheGeneration.get(def.id) ?? 0;
  const inFlight = modelRefreshInFlight.get(inFlightKey);
  // Join only a probe from the current generation: after a disconnect
  // (generation bump) the same account reconnecting must re-probe, not
  // inherit the superseded probe's empty result.
  if (inFlight && inFlight.generation === generation) return inFlight.promise;
  // The account this probe belongs to may be gone by the time it
  // answers (key/endpoint changed, service disconnected): then its
  // list is another account's and must neither be cached nor returned
  // as if it were current. An empty stale result makes the caller
  // re-ask under the new account instead.
  const stillCurrent = () =>
    (modelCacheGeneration.get(def.id) ?? 0) === generation && modelOwnerKey(config, def) === ownerKey;
  const superseded = (): ModelListResult => ({ ok: false, supported: true, models: [], stale: true });
  const holder: { generation: number; promise?: Promise<ModelListResult> } = { generation };
  const run = (async (): Promise<ModelListResult> => {
    try {
      const models =
        def.kind === 'cli'
          ? await fetchCliModels(def, config)
          : await fetchApiModels(def, config, opts.fetchFn ?? fetch);
      if (!stillCurrent()) return superseded();
      const fresh: ModelCacheEntry = {
        ownerKey,
        models,
        updatedAt: Date.now(),
        lastAttemptAt: Date.now(),
      };
      modelCache.set(def.id, fresh);
      return cachedResult(def, fresh, Date.now());
    } catch (err) {
      if (!stillCurrent()) return superseded();
      const message = err instanceof Error ? err.message : 'The model list could not be refreshed.';
      const kept: ModelCacheEntry = entry
        ? { ...entry, lastAttemptAt: Date.now(), error: message }
        : { ownerKey, models: [], updatedAt: 0, lastAttemptAt: Date.now(), error: message };
      modelCache.set(def.id, kept);
      return { ...cachedResult(def, kept, Date.now()), ok: false, stale: true, error: message };
    } finally {
      if (modelRefreshInFlight.get(inFlightKey)?.promise === holder.promise) {
        modelRefreshInFlight.delete(inFlightKey);
      }
    }
  })();
  holder.promise = run;
  modelRefreshInFlight.set(inFlightKey, { generation, promise: run });
  return run;
}

/** Attach cached (or, for CLIs, freshly probed) model facts to a card. */
async function attachModels(
  config: AppConfig,
  state: OfficeState,
  def: ServiceDef,
  info: ServiceInfo,
  probe: boolean,
  joined: boolean,
): Promise<void> {
  info.modelsSupported = modelsSupported(def);
  // #60: opening the AI service page must not run account/model
  // commands on programs the user never added. A detected-but-not-
  // added program shows as installed with an Add button; probing
  // starts when it is added (or Test/Refresh is pressed).
  if (!info.modelsSupported || !joined) return;
  let result: ModelListResult;
  if (def.kind === 'cli') {
    const cached = modelCache.get(def.id);
    if (probe && info.installed && cached) {
      // Known list answers immediately; a stale one refreshes in the
      // background instead of blocking the page on a slow CLI (#60).
      result = cachedResult(def, cached, Date.now());
      if (result.stale) void refreshServiceModels(config, def.id);
    } else {
      result =
        probe && info.installed
          ? await refreshServiceModels(config, def.id)
          : cachedResult(def, cached, Date.now());
    }
  } else {
    // API lists are fetched only on Refresh / picker open / connect —
    // a status check must not spend a network call with the user's key.
    result = cachedResult(def, modelCache.get(def.id), Date.now());
    if (result.models.length > 0 && modelCache.get(def.id)?.ownerKey !== modelOwnerKey(config, def)) {
      result = { ok: false, supported: true, models: [], stale: true };
    }
  }
  if (result.models.length > 0) info.availableModels = result.models;
  info.modelsUpdatedAt = result.updatedAt;
  info.modelsStale = result.stale && result.models.length > 0 ? true : undefined;
  info.modelsError = result.error;
  if (result.models.length > 0) {
    const missing = state.employees
      .filter(
        (e) =>
          e.defaultModelId === def.modelId &&
          e.modelName?.trim() &&
          !result.models.some((m) => m.id === e.modelName!.trim()),
      )
      .map((e) => ({
        employeeId: e.id,
        employeeName: e.name,
        modelName: e.modelName!.trim(),
        suggestions: suggestModelAlternatives(result.models, e.modelName!.trim()),
      }));
    if (missing.length > 0) info.missingEmployeeModels = missing;
  }
}

const versionCache = new Map<string, { at: number; version?: string }>();
const versionInFlight = new Map<string, Promise<string | undefined>>();

async function cliVersion(commandPath: string): Promise<string | undefined> {
  const cached = versionCache.get(commandPath);
  if (cached && Date.now() - cached.at < 60_000) return cached.version;
  const inFlight = versionInFlight.get(commandPath);
  if (inFlight) return inFlight;
  const run = (async () => {
    const probed = await probeVersion(commandPath);
    versionCache.set(commandPath, { at: Date.now(), version: probed.version });
    return probed.version;
  })();
  versionInFlight.set(commandPath, run);
  try {
    return await run;
  } finally {
    versionInFlight.delete(commandPath);
  }
}

/**
 * Version/account for the status page (#60): a known value answers
 * immediately and refreshes in the background when stale, so one slow
 * CLI cannot block the page. Only a never-probed (just added) service
 * waits for its first probe.
 */
async function cliVersionForStatus(commandPath: string): Promise<string | undefined> {
  const cached = versionCache.get(commandPath);
  if (cached) {
    if (Date.now() - cached.at >= 60_000) void cliVersion(commandPath);
    return cached.version;
  }
  return cliVersion(commandPath);
}

async function cliAccountForStatus(
  serviceId: ServiceId,
  commandPath: string,
): Promise<CliAccountInfo | undefined> {
  const cached = accountCache.get(`${serviceId}:${commandPath}`);
  if (cached) {
    if (Date.now() - cached.at >= 60_000) void probeCliAccount(serviceId, commandPath);
    return cached.account;
  }
  return (await probeCliAccount(serviceId, commandPath)).account;
}

/** Added by the user (or a legacy setup for the same service). */
export function isServiceJoined(config: AppConfig, id: string): boolean {
  const def = serviceDef(id);
  if (!def) return false;
  return isJoined(config.services?.[def.id]) || legacyServiceId(config) === def.id;
}

/** Legacy single-setup choice mapped onto the service it corresponds to. */
function legacyServiceId(config: AppConfig): ServiceId | null {
  const setup = config.setup;
  if (!setup) return null;
  if (setup.provider === 'demo') return 'demo';
  if (setup.provider === 'cli') {
    return setup.cliKind === 'gemini' ? 'gemini-cli' : ((setup.cliKind ?? null) as ServiceId | null);
  }
  const map: Record<string, ServiceId> = {
    openai: 'openai-api',
    anthropic: 'anthropic-api',
    gemini: 'gemini-api',
    openrouter: 'openrouter',
    custom: 'custom',
  };
  return map[setup.provider] ?? null;
}

export function defaultBrainModelId(config: AppConfig, state: OfficeState): string {
  return config.defaultBrainModelId ?? state.defaultModelId ?? 'mock';
}

function cliCommandFor(config: AppConfig, def: ServiceDef): string {
  return config.adapters[def.adapter]?.command || def.command || '';
}

export async function serviceStatuses(
  config: AppConfig,
  state: OfficeState,
  opts: { probe?: boolean } = {},
): Promise<ServicesReport> {
  const legacy = legacyServiceId(config);
  const defaultBrain = defaultBrainModelId(config, state);
  // Every service in parallel (#60): one slow CLI must not queue the
  // whole page behind it.
  const services = await Promise.all(
    SERVICES.map(async (def): Promise<ServiceInfo> => {
      const connection = config.services?.[def.id];
      const info: ServiceInfo = {
        id: def.id,
        status: 'not-joined',
        modelId: def.modelId,
        isDefaultBrain: defaultBrain === def.modelId,
        modelsSupported: modelsSupported(def),
      };
      let joined = false;
      if (def.kind === 'demo') {
        info.status = isDemoMode(config) ? 'demo' : 'not-joined';
      } else if (def.kind === 'cli') {
        joined = isJoined(connection) || legacy === def.id;
        const found = findOnPath(cliCommandFor(config, def));
        info.installed = Boolean(found);
        // #60: never run a program the user has not added. Detection is
        // a PATH lookup only; version/account/model probing starts on
        // Add (or Test/Refresh, which the user pressed explicitly).
        if (found && joined && opts.probe !== false) {
          [info.version, info.account] = await Promise.all([
            cliVersionForStatus(found),
            cliAccountForStatus(def.id, found),
          ]);
        }
        info.model = connection?.model ?? (legacy === def.id ? config.setup?.model : undefined);
        info.internal =
          state.models.find((m) => m.id === def.modelId)?.internal ?? connection?.internal ?? false;
        // Legacy single-setup and seed brains never prove anything: at most
        // "joined, sign-in unverified". Verified needs a real task.
        if (joined) {
          // Signed-in is NOT verified: quota can be exhausted or the
          // chosen model unavailable while login still probes fine.
          // Verified needs a real task/test success (verifiedAt); a
          // probe proving signed-OUT demotes even that.
          info.status =
            info.account?.signedIn === false
              ? 'joined-unverified'
              : connection?.verifiedAt
                ? 'verified'
                : 'joined-unverified';
        } else info.status = found ? 'installed' : 'not-installed';
      } else {
        const legacyHere = legacy === def.id ? config.setup : null;
        const key = connection?.apiKey ?? legacyHere?.apiKey;
        info.model = connection?.model ?? legacyHere?.model ?? def.defaultModel;
        info.baseUrl = connection?.baseUrl ?? legacyHere?.baseUrl ?? def.baseUrl;
        info.internal =
          state.models.find((m) => m.id === def.modelId)?.internal ?? connection?.internal ?? false;
        if (key) info.keyMasked = maskKey(key);
        joined = isJoined(connection) || Boolean(legacyHere);
        if (joined) {
          const fp = credentialFingerprint(key ?? '', info.baseUrl ?? '', info.model ?? '');
          const failedHere =
            connection?.testFailedAt && connection.testFailedFingerprint === fp
              ? connection.testFailedAt
              : null;
          const verifiedHere =
            connection?.verifiedAt && connection.verifiedFingerprint === fp ? connection.verifiedAt : null;
          if (failedHere && (!verifiedHere || failedHere > verifiedHere)) info.status = 'test-failed';
          else if (verifiedHere) info.status = 'verified';
          else info.status = 'joined-unverified';
        }
      }
      await attachModels(config, state, def, info, opts.probe !== false, joined);
      return info;
    }),
  );
  return {
    services,
    defaultBrainModelId: defaultBrain,
    verifiedCount: services.filter((s) => s.status === 'verified').length,
    joinedCount: services.filter((s) => ['verified', 'joined-unverified', 'test-failed'].includes(s.status))
      .length,
  };
}

/** Persist services + default brain in config.local.json, preserving the rest. */
export function writeServicesToConfigFile(config: AppConfig): void {
  const configPath = config.configPath ?? 'config.local.json';
  let local: Record<string, unknown> = {};
  if (existsSync(configPath)) {
    try {
      local = JSON.parse(readFileSync(configPath, 'utf8')) as Record<string, unknown>;
    } catch {
      throw new Error(
        'Your config.local.json file could not be read. Please fix or remove it, then try again.',
      );
    }
  }
  if (typeof local.schemaVersion !== 'number') local.schemaVersion = CONFIG_SCHEMA_VERSION; // #108
  if (config.services && Object.keys(config.services).length > 0) local.services = config.services;
  else delete local.services;
  if (config.defaultBrainModelId) local.defaultBrainModelId = config.defaultBrainModelId;
  else delete local.defaultBrainModelId;
  if (config.demoMode) local.demoMode = true;
  else delete local.demoMode;
  const tmp = `${configPath}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(local, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, configPath);
  try {
    chmodSync(configPath, 0o600);
  } catch {
    /* Windows: POSIX modes unsupported; file is still gitignored and local. */
  }
}

function serviceModelEntry(
  def: ServiceDef,
  connection: ServiceConnection,
  existing?: ModelConfig,
  internalOverride?: boolean,
): ModelConfig {
  // Internal is never assumed from the service kind (#42/#43): a custom
  // address or OpenCode may point at an outside provider. It is true only
  // when the user explicitly said "runs on my own machines" (or a previous
  // catalog edit set it and this reconnect did not change it) AND an exact
  // model name is known — an empty name would fall back to a runtime
  // default that may be external, and routing refuses such entries anyway.
  const modelName = connection.model ?? (def.kind === 'api' ? (def.defaultModel ?? '') : '');
  const wantsInternal = internalOverride ?? existing?.internal ?? connection.internal ?? false;
  const internal = wantsInternal && modelName.trim() !== '';
  if (def.kind === 'cli') {
    return {
      id: def.modelId,
      name: connection.model ? `${def.name} · ${connection.model}` : def.name,
      adapter: def.adapter,
      model: connection.model ?? '',
      internal,
    };
  }
  return {
    id: def.modelId,
    name: `${def.name} · ${connection.model ?? def.defaultModel ?? ''}`.trim(),
    adapter: 'openai-compatible',
    model: modelName,
    internal,
    endpoint: connection.baseUrl ?? def.baseUrl ?? '',
    apiKeyEnv: serviceKeySentinel(def.id),
  };
}

/** Make sure the brain entry exists and every employee may use it. */
function ensureBrainEntry(
  state: OfficeState,
  def: ServiceDef,
  connection: ServiceConnection,
  internalOverride?: boolean,
): void {
  const existing = state.models.findIndex((m) => m.id === def.modelId);
  const entry = serviceModelEntry(
    def,
    connection,
    existing >= 0 ? state.models[existing] : undefined,
    internalOverride,
  );
  if (existing >= 0) state.models[existing] = entry;
  else state.models.push(entry);
  for (const employee of state.employees) {
    if (!employee.allowedModelIds.includes(def.modelId)) employee.allowedModelIds.push(def.modelId);
  }
}

function normalizeBaseUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new Error('That service address does not look like a web address. Check it and try again.');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('The service address must start with http:// or https://.');
  }
  if (url.username || url.password) {
    throw new Error('Please remove the username/password from the address and paste the key separately.');
  }
  if (url.search || url.hash) {
    throw new Error(
      'Please remove the ?query and #fragment from the address — only the base address belongs here.',
    );
  }
  return url.href.replace(/\/+$/, '');
}

export interface ConnectInput {
  id?: string;
  apiKey?: string;
  baseUrl?: string;
  model?: string;
  /** "This runs on my own machines; confidential work may use it." */
  internal?: boolean;
}

/**
 * One-time migration of a legacy single `setup` into `services` (#45).
 * Employees on `setup-model` move to the service brain, the key moves with
 * it, and `setup` is cleared — so Remove/Test/Edit/default-brain all work
 * on the same record the card shows. A legacy demo setup becomes the
 * separate demo switch (#47) without touching anyone's brain.
 * Returns true when anything was migrated.
 */
export function migrateLegacySetup(store: Store, config: AppConfig): boolean {
  const setup = config.setup;
  if (!setup) return false;
  if (setup.provider === 'demo') {
    config.demoMode = true;
    config.setup = null;
    writeServicesToConfigFile(config);
    writeSetupToConfigFile(config.configPath ?? 'config.local.json', null);
    store.audit('config.migrated', 'Legacy demo setup moved to the separate demo switch');
    store.save();
    return true;
  }
  const id = legacyServiceId(config);
  const def = id ? serviceDef(id) : undefined;
  if (!def || def.kind === 'demo') return false;
  const existing = config.services?.[def.id];
  // A legacy brain the user marked internal keeps that marking (#45).
  const legacyInternal = store.state.models.find((m) => m.id === SETUP_MODEL_ID)?.internal;
  if (!isJoined(existing)) {
    const connection: ServiceConnection = {
      ...existing,
      internal: existing?.internal ?? legacyInternal,
      apiKey: setup.apiKey ?? existing?.apiKey,
      baseUrl: setup.baseUrl ?? existing?.baseUrl,
      model: setup.model ?? existing?.model,
      connectedAt: existing?.connectedAt ?? new Date().toISOString(),
    };
    config.services = { ...config.services, [def.id]: connection };
    ensureBrainEntry(store.state, def, connection, legacyInternal);
  } else {
    // Already joined: fill any missing fields from the legacy setup
    // instead of silently discarding its key/address/model (#45).
    const merged: ServiceConnection = {
      ...existing!,
      apiKey: existing!.apiKey ?? setup.apiKey,
      baseUrl: existing!.baseUrl ?? setup.baseUrl,
      model: existing!.model ?? setup.model,
      internal: existing!.internal ?? legacyInternal,
    };
    config.services = { ...config.services, [def.id]: merged };
    ensureBrainEntry(store.state, def, merged, legacyInternal);
  }
  for (const employee of store.state.employees) {
    if (employee.defaultModelId === SETUP_MODEL_ID) moveEmployeeToBrain(employee, def.modelId);
    employee.allowedModelIds = [
      ...new Set(employee.allowedModelIds.map((m) => (m === SETUP_MODEL_ID ? def.modelId : m))),
    ];
    employee.fallbackModelIds = [
      ...new Set(employee.fallbackModelIds.map((m) => (m === SETUP_MODEL_ID ? def.modelId : m))),
    ];
    if (!employee.allowedModelIds.includes(def.modelId)) employee.allowedModelIds.push(def.modelId);
  }
  if (store.state.defaultModelId === SETUP_MODEL_ID) store.state.defaultModelId = def.modelId;
  if (config.defaultBrainModelId === SETUP_MODEL_ID) config.defaultBrainModelId = def.modelId;
  store.state.models = store.state.models.filter((m) => m.id !== SETUP_MODEL_ID);
  config.setup = null;
  // Services (with the key) land on disk before setup is cleared, so a
  // failed second write cannot lose the credential (#45).
  writeServicesToConfigFile(config);
  writeSetupToConfigFile(config.configPath ?? 'config.local.json', null);
  store.audit('config.migrated', `Legacy setup moved into AI services: ${def.name}`);
  store.save();
  return true;
}

/**
 * One-time startup migration (#55): services joined before internal became
 * an explicit choice kept an assumed `internal: true` brain mark for
 * "My own AI service" / OpenCode, so confidential work could leave the
 * building and an empty-model OpenCode was refused as unconfigured. When a
 * joined custom/OpenCode connection carries no explicit internal value,
 * the user never chose it: record internal=false on the connection (which
 * makes the migration run once) and clear the brain mark. An explicit
 * true/false from the user is never overridden.
 * Returns true when anything was migrated.
 */
export function migrateAssumedInternalMarks(store: Store, config: AppConfig): boolean {
  const cleared: string[] = [];
  for (const id of ['custom', 'opencode'] as const) {
    const connection = config.services?.[id];
    if (!isJoined(connection) || connection!.internal !== undefined) continue;
    connection!.internal = false;
    const def = serviceDef(id)!;
    const brain = store.state.models.find((m) => m.id === def.modelId);
    if (brain) brain.internal = false;
    cleared.push(def.name);
  }
  if (cleared.length === 0) return false;
  writeServicesToConfigFile(config);
  store.audit(
    'config.migrated',
    `Cleared assumed internal mark (never explicitly chosen) for: ${cleared.join(', ')}`,
  );
  store.save();
  return true;
}

/** Recreate brains for connected services missing from the catalog (#50, e.g. after import). */
export function restoreConnectedServiceBrains(state: OfficeState, config: AppConfig): void {
  for (const def of SERVICES) {
    if (def.kind === 'demo') continue;
    const connection = config.services?.[def.id];
    // Only recreate what is missing: an imported brain (restricted allowed
    // lists, edited model/internal) must not be overwritten (#50).
    if (isJoined(connection) && !state.models.some((m) => m.id === def.modelId)) {
      ensureBrainEntry(state, def, connection!);
    }
  }
}

export async function connectService(
  store: Store,
  config: AppConfig,
  input: ConnectInput,
  opts: { fetchFn?: typeof fetch } = {},
): Promise<ServicesReport> {
  const def = serviceDef(input.id ?? '');
  if (!def) throw new Error('Please choose which AI service to connect.');
  // Legacy setup becomes a normal service first, so reconnecting edits the
  // same record (and keeps its saved key/address/model) instead of a
  // parallel one (#45/#46). Demo migration likewise preserves real setup.
  migrateLegacySetup(store, config);
  if (def.kind === 'demo') {
    // Separate on/off switch (#47): setup, keys, default brain and every
    // employee's brain stay exactly as they are. Dispatch forces mock
    // while it is on; turning it off restores real answers as-is.
    config.demoMode = true;
    writeServicesToConfigFile(config);
    store.audit('service.connected', 'Demo mode turned on (pretend answers; real setup untouched)');
    store.save();
    return serviceStatuses(config, store.state);
  }
  const existing = config.services?.[def.id];
  // Was any real service already joined before this one? (#54)
  const hadRealService =
    Object.values(config.services ?? {}).some((c) => isJoined(c)) ||
    (config.setup != null && config.setup.provider !== 'demo');
  const connection: ServiceConnection = { ...existing, connectedAt: new Date().toISOString() };
  if (input.internal !== undefined) {
    // Only a user's own endpoint/OpenCode may be marked internal (#42);
    // an outside provider must never become confidential-eligible.
    connection.internal = input.internal === true && (def.id === 'custom' || def.id === 'opencode');
  }
  if (def.kind === 'cli') {
    if (!findOnPath(cliCommandFor(config, def))) {
      throw new Error(
        `${def.name} was not found on this computer yet. Install it, sign in once, then come back and press Connect.`,
      );
    }
    // An explicitly sent empty model clears it; an absent field keeps the
    // saved one (#46). The wizard/cards always send the field they show.
    connection.model =
      input.model !== undefined ? input.model.trim() || undefined : existing?.model || undefined;
    const cliModelError = connection.model ? modelNameError(connection.model) : null;
    if (cliModelError) throw new Error(cliModelError);
    // A verified mark was earned by the old model; a different model
    // has proved nothing yet.
    if ((existing?.model ?? undefined) !== connection.model) connection.verifiedAt = undefined;
  } else {
    // Empty address/model fields fall back to the saved ones, then the
    // catalog default — editing only a key must not reset the model (#46).
    const baseUrl = input.baseUrl?.trim()
      ? normalizeBaseUrl(input.baseUrl)
      : existing?.baseUrl || def.baseUrl;
    if (!baseUrl) throw new Error('Please paste the service address (it starts with http).');
    const model = input.model?.trim() || existing?.model || def.defaultModel;
    if (!model) throw new Error('Please enter the model name your service expects.');
    const apiModelError = modelNameError(model);
    if (apiModelError) throw new Error(apiModelError);
    const connectKeyError = apiKeyError(input.apiKey?.trim());
    if (connectKeyError) throw new Error(connectKeyError);
    // A saved key is only reused for the address it was saved with; a
    // different server address requires re-pasting the key (see setup.ts).
    if (
      !input.apiKey?.trim() &&
      existing?.apiKey &&
      !sameUrlOrigin(baseUrl, existing.baseUrl || def.baseUrl)
    ) {
      throw new Error(
        'The server address changed, so for safety please paste your API key again for the new address. Your saved key is never sent to a different server automatically.',
      );
    }
    const apiKey = input.apiKey?.trim() || existing?.apiKey;
    if (!apiKey && def.id !== 'custom') {
      throw new Error(`Please paste your ${def.name} key first.`);
    }
    connection.baseUrl = baseUrl;
    connection.model = model;
    connection.apiKey = apiKey;
    // A previous test only counts for the exact credentials it tested.
    const fp = credentialFingerprint(apiKey ?? '', baseUrl, model);
    if (connection.verifiedFingerprint !== fp) {
      connection.verifiedAt = undefined;
      connection.verifiedFingerprint = undefined;
    }
    if (connection.testFailedFingerprint !== fp) {
      connection.testFailedAt = undefined;
      connection.testFailedFingerprint = undefined;
    }
  }
  if (connection.internal && !(connection.model ?? '').trim()) {
    throw new Error(
      `Please enter the exact model name before marking ${def.name} as running on your own machines — confidential work must never fall back to a runtime default that may be external.`,
    );
  }
  // #65: never create a brain entry past the restore cap.
  if (!store.state.models.some((m) => m.id === def.modelId) && store.state.models.length >= MAX_MODELS) {
    throw new Error(
      `This company already has the maximum of ${MAX_MODELS} brains; remove one before adding another service.`,
    );
  }
  config.services = { ...config.services, [def.id]: connection };
  writeServicesToConfigFile(config);
  ensureBrainEntry(
    store.state,
    def,
    connection,
    input.internal !== undefined ? connection.internal : undefined,
  );
  // Adding the first real service ends demo mode (#54): the banner promised
  // "add your AI key to make it real", so pretend answers must not continue
  // behind the user's back. Editing/reconnecting when a real service was
  // already joined leaves a deliberately-on demo switch alone.
  if (!hadRealService && isDemoMode(config)) {
    config.demoMode = false;
    writeServicesToConfigFile(config);
    store.audit('service.disconnected', 'Demo mode turned off: first real AI service added');
  }
  // First real brain while the default is still pretend demo: make it the
  // default and move demo employees onto it — joining must just work.
  const currentDefault = config.defaultBrainModelId ?? store.state.defaultModelId ?? 'mock';
  if (currentDefault === 'mock') {
    config.defaultBrainModelId = def.modelId;
    store.state.defaultModelId = def.modelId;
    for (const employee of store.state.employees) {
      if (employee.defaultModelId === 'mock') moveEmployeeToBrain(employee, def.modelId);
    }
    writeServicesToConfigFile(config);
  }
  store.audit('service.connected', `Added AI service (not yet verified): ${def.name}`);
  store.save();
  // Background-refresh the account's current model lineup so the picker
  // is ready the moment it opens. API services only when the caller
  // supplied fetch (the HTTP route does; library/test callers must opt
  // in, so a fake key in a test never reaches a real endpoint).
  if (modelsSupported(def) && (def.kind === 'cli' || opts.fetchFn)) {
    void refreshServiceModels(config, def.id, { force: true, fetchFn: opts.fetchFn });
  }
  return serviceStatuses(config, store.state);
}

export async function disconnectService(
  store: Store,
  config: AppConfig,
  id: string,
): Promise<ServicesReport> {
  const def = serviceDef(id);
  if (!def) throw new Error('Please choose which AI service to disconnect.');
  migrateLegacySetup(store, config);
  if (def.kind === 'demo') {
    // Only the switch goes off; setup/keys/brains were never touched (#47).
    config.demoMode = false;
    writeServicesToConfigFile(config);
    store.audit('service.disconnected', 'Demo mode turned off');
    store.save();
    return serviceStatuses(config, store.state);
  }
  // Queued/running work must not be silently re-brained to Demo when
  // its service disappears mid-flight.
  const busyEmployees = new Set(
    store.state.employees.filter((e) => e.defaultModelId === def.modelId).map((e) => e.id),
  );
  const active = store.state.tasks.filter(
    (task) =>
      isActiveTask(task) &&
      (task.modelOverrideId === def.modelId ||
        task.modelUsedId === def.modelId ||
        busyEmployees.has(task.employeeId)),
  );
  if (active.length > 0) {
    throw new Error(
      `${def.name} still has ${active.length} unfinished task(s) (${active
        .slice(0, 3)
        .map((task) => `"${task.title}"`)
        .join(
          ', ',
        )}). Finish or cancel them first, then remove the service — removing it now would quietly switch that work to a different brain.`,
    );
  }
  const previousServices = config.services;
  const previousDefault = config.defaultBrainModelId;
  const services = { ...config.services };
  delete services[def.id];
  config.services = services;
  if (config.defaultBrainModelId === def.modelId) config.defaultBrainModelId = undefined;
  try {
    // The key must actually leave the file before success is reported (#45).
    writeServicesToConfigFile(config);
  } catch (err) {
    config.services = previousServices;
    config.defaultBrainModelId = previousDefault;
    throw err;
  }
  // Nobody may keep pointing at a brain whose key/connection is gone.
  const fallbackBrain = store.state.models.some((m) => m.id === 'mock')
    ? 'mock'
    : (store.state.models.find((m) => m.id !== def.modelId)?.id ?? 'mock');
  for (const employee of store.state.employees) {
    if (employee.defaultModelId === def.modelId) moveEmployeeToBrain(employee, fallbackBrain);
    employee.allowedModelIds = employee.allowedModelIds.filter((m) => m !== def.modelId);
    employee.fallbackModelIds = employee.fallbackModelIds.filter((m) => m !== def.modelId);
    if (!employee.allowedModelIds.includes(employee.defaultModelId)) {
      employee.allowedModelIds.push(employee.defaultModelId);
    }
  }
  if (store.state.defaultModelId === def.modelId) store.state.defaultModelId = undefined;
  clearModelCache(def.id);
  store.state.models = store.state.models.filter((m) => m.id !== def.modelId);
  store.audit(
    'service.disconnected',
    `Removed AI service: ${def.name} (its key was removed from config.local.json; older settings backups have their keys stripped on start)`,
  );
  store.save();
  return serviceStatuses(config, store.state);
}

export interface ServiceTestResult {
  ok: boolean;
  message: string;
}

/**
 * The Test button. CLI: version probe only — no prompt, no quota spent,
 * and the message says sign-in is still unverified. API: one tiny real
 * request, only because the user pressed Test.
 */
export async function testService(
  config: AppConfig,
  input: ConnectInput,
  fetchFn: typeof fetch = fetch,
): Promise<ServiceTestResult> {
  const def = serviceDef(input.id ?? '');
  if (!def) return { ok: false, message: 'Please choose which AI service to test.' };
  if (def.kind === 'demo') {
    return { ok: true, message: 'Demo always works — answers are pretend, nothing real happens.' };
  }
  if (def.kind === 'cli') {
    const found = findOnPath(cliCommandFor(config, def));
    if (!found) {
      return {
        ok: false,
        message: `${def.name} was not found on this computer. Install it and sign in once, then test again.`,
      };
    }
    const probed = await probeVersion(found);
    if (!probed.ok) {
      return {
        ok: false,
        message: `${def.name} is installed but did not answer. Open it once in a terminal to finish signing in, then test again.`,
      };
    }
    const { account } = await probeCliAccount(def.id, found);
    if (account?.signedIn) {
      const who = account.email ? ` as ${account.email}` : '';
      const plan = account.plan ? ` (${account.plan})` : '';
      return { ok: true, message: `${def.name} is signed in${who}${plan}. This test spent no quota.` };
    }
    if (account?.signedIn === false) {
      return {
        ok: false,
        message: `${def.name} is installed but not signed in. Open it once in a terminal and sign in, then test again.`,
      };
    }
    return {
      ok: true,
      message: `${def.name} is installed${probed.version ? ` (${probed.version})` : ''}. This CLI does not report its account, so sign-in is only proven by a real task. This test spent no quota.`,
    };
  }
  const providerMap: Record<string, string> = {
    'openai-api': 'openai',
    'anthropic-api': 'anthropic',
    'gemini-api': 'gemini',
    openrouter: 'openrouter',
    custom: 'custom',
  };
  const existing = config.services?.[def.id];
  // Legacy single-setup installs: Test uses the saved key/address/model
  // instead of demanding the key again (#45).
  const legacy = legacyServiceId(config) === def.id ? config.setup : null;
  const testBaseUrl = input.baseUrl?.trim() || existing?.baseUrl || legacy?.baseUrl || def.baseUrl;
  // The saved key only travels to the address it was saved with. Testing a
  // different address without re-pasting the key tests it keyless (custom)
  // or asks for the key (named providers) — never leaks the stored one.
  const savedKey = existing?.apiKey || legacy?.apiKey;
  const savedBase = existing?.baseUrl || legacy?.baseUrl || def.baseUrl;
  const setupInput: SetupInput = {
    provider: providerMap[def.id],
    apiKey: input.apiKey?.trim() || (sameUrlOrigin(testBaseUrl, savedBase) ? savedKey : undefined),
    baseUrl: testBaseUrl,
    model: input.model?.trim() || existing?.model || legacy?.model || def.defaultModel,
  };
  const result = await testSetupConnection(setupInput, null, fetchFn);
  // The test took time; the boss may have disconnected (deleting the
  // saved key) or reconnected with a different key meanwhile. Writing
  // the pre-test snapshot back would resurrect the deleted key or
  // clobber the new connection, so only record the outcome when the
  // stored connection is still the one that was tested.
  const current = config.services?.[def.id];
  const unchanged =
    (current?.connectedAt ?? null) === (existing?.connectedAt ?? null) &&
    (current?.apiKey ?? null) === (existing?.apiKey ?? null) &&
    (current?.baseUrl ?? null) === (existing?.baseUrl ?? null) &&
    (current?.model ?? null) === (existing?.model ?? null);
  if (!unchanged) {
    return {
      ok: result.ok,
      message: result.ok
        ? `${def.name} answered the test, but its connection changed while testing, so nothing was saved. Test again to verify the current connection.`
        : (result.error ?? 'The test did not work. Check the key and try again.'),
    };
  }
  // Record the outcome against the exact credentials tested, so status can
  // say "verified" / "test failed" truthfully. Testing alone does not join
  // the service and never saves the key (only its hash).
  const fp = credentialFingerprint(setupInput.apiKey ?? '', setupInput.baseUrl ?? '', setupInput.model ?? '');
  const record: ServiceConnection = { ...current };
  if (result.ok) {
    record.verifiedAt = new Date().toISOString();
    record.verifiedFingerprint = fp;
    record.testFailedAt = undefined;
    record.testFailedFingerprint = undefined;
  } else {
    record.testFailedAt = new Date().toISOString();
    record.testFailedFingerprint = fp;
  }
  config.services = { ...config.services, [def.id]: record };
  writeServicesToConfigFile(config);
  return result.ok
    ? {
        ok: true,
        message: isJoined(existing)
          ? `It works! ${def.name} answered the test — now verified.`
          : `It works! ${def.name} answered the test. Press Add to start using it.`,
      }
    : { ok: false, message: result.error ?? 'The test did not work. Check the key and try again.' };
}

/**
 * A real task just completed through this service's brain — that is proof
 * it works (for a CLI, proof of sign-in). Mark it verified. Mock/demo and
 * seed brains that were never joined prove nothing and are ignored.
 */
export function markServiceVerified(config: AppConfig, modelId: string): void {
  const def = SERVICES.find((s) => s.modelId === modelId && s.kind !== 'demo');
  if (!def) return;
  const connection = config.services?.[def.id];
  if (!isJoined(connection)) return;
  connection!.verifiedAt = new Date().toISOString();
  if (def.kind === 'api') {
    connection!.verifiedFingerprint = credentialFingerprint(
      connection!.apiKey ?? '',
      connection!.baseUrl ?? def.baseUrl ?? '',
      connection!.model ?? def.defaultModel ?? '',
    );
  }
  connection!.testFailedAt = undefined;
  connection!.testFailedFingerprint = undefined;
  writeServicesToConfigFile(config);
}

/**
 * "Who is the default brain for new employees?" Also moves employees still
 * on the pretend demo brain onto it, so connecting a service and picking a
 * default is enough to make the whole office real.
 */
export async function setDefaultBrain(
  store: Store,
  config: AppConfig,
  modelId: string,
): Promise<ServicesReport> {
  migrateLegacySetup(store, config);
  const model = store.state.models.find((m) => m.id === modelId);
  if (!model) throw new Error('Please choose a connected AI service as the default brain.');
  // The catalog lists seed brains nobody connected; making one the
  // default would point the whole office at a dead brain.
  const svc = SERVICES.find((s) => s.modelId === modelId && s.kind !== 'demo');
  if (svc && !isJoined(config.services?.[svc.id])) {
    throw new Error(
      `${svc.name} is not connected on this computer yet, so it cannot be the default brain. Connect it first, then choose it.`,
    );
  }
  if (
    model.adapter === 'openai-compatible' &&
    !(model.endpoint ?? '').trim() &&
    !(model.apiKeyEnv ?? '').startsWith('AQ_')
  ) {
    throw new Error(
      `"${model.name}" has no server address saved on this computer yet, so it cannot be the default brain. Connect it first, then choose it.`,
    );
  }
  config.defaultBrainModelId = modelId;
  writeServicesToConfigFile(config);
  store.state.defaultModelId = modelId;
  if (modelId !== 'mock') {
    for (const employee of store.state.employees) {
      if (employee.defaultModelId === 'mock') moveEmployeeToBrain(employee, modelId);
      if (!employee.allowedModelIds.includes(modelId)) employee.allowedModelIds.push(modelId);
    }
  }
  store.audit('service.default_brain', `Default brain for new employees: ${model.name}`);
  store.save();
  return serviceStatuses(config, store.state);
}
