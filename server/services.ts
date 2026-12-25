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
  SERVICES,
  serviceDef,
  serviceKeySentinel,
  type CliAccountInfo,
  type ServiceDef,
  type ServiceId,
  type ServiceStatus,
} from '../shared/services.js';
import type { ModelConfig, OfficeState } from '../shared/types.js';
import { isDemoMode, SETUP_MODEL_ID, type AppConfig, type ServiceConnection } from './config.js';
import { maskKey, testSetupConnection, writeSetupToConfigFile, type SetupInput } from './setup.js';
import type { Store } from './store.js';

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
  /** Model names the CLI lists as available (cli services). */
  availableModels?: { id: string; label: string }[];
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
      child = spawn(commandPath, ['--version'], { stdio: ['ignore', 'pipe', 'pipe'] });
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
      child = spawn(commandPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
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
export function parseModelList(out: string): { id: string; label: string }[] {
  const models: { id: string; label: string }[] = [];
  for (const line of out.split('\n')) {
    const m = line.trim().match(/^([A-Za-z0-9][\w.-]*)(?:\s+-\s+|\t)(.+)$/);
    if (!m || /^(available|fetching)/i.test(m[1])) continue;
    const label = m[2].replace(/\s*\(current.*$/i, '').trim();
    if (!models.some((x) => x.id === m[1])) models.push({ id: m[1], label });
  }
  return models;
}

const accountCache = new Map<
  string,
  { at: number; account?: CliAccountInfo; models?: { id: string; label: string }[] }
>();

/**
 * Ask a CLI who is signed in and which models it offers. Verified commands
 * (from each CLI's --help, 2026-12-25): claude auth status; cursor-agent
 * status/about/models; agy login --status, agy usage --json, agy models;
 * opencode auth list. Gemini CLI has no status command — account stays
 * unknown, never guessed. No prompt is sent, so no quota is spent.
 */
export async function probeCliAccount(
  serviceId: ServiceId,
  commandPath: string,
): Promise<{ account?: CliAccountInfo; models?: { id: string; label: string }[] }> {
  const key = `${serviceId}:${commandPath}`;
  const cached = accountCache.get(key);
  if (cached && Date.now() - cached.at < 60_000) return cached;
  let result: { account?: CliAccountInfo; models?: { id: string; label: string }[] } = {};
  try {
    if (serviceId === 'claude-code') {
      const r = await runCliProbe(commandPath, ['auth', 'status']);
      result = { account: parseClaudeAuth(r.out) };
    } else if (serviceId === 'cursor') {
      const [status, about, models] = await Promise.all([
        runCliProbe(commandPath, ['status', '--format', 'json']),
        runCliProbe(commandPath, ['about', '--format', 'json']),
        runCliProbe(commandPath, ['models'], 15000),
      ]);
      result = { account: parseCursorAccount(status.out, about.out), models: parseModelList(models.out) };
    } else if (serviceId === 'antigravity') {
      const [login, usage, models] = await Promise.all([
        runCliProbe(commandPath, ['login', '--status']),
        runCliProbe(commandPath, ['usage', '--json'], 15000),
        runCliProbe(commandPath, ['models'], 15000),
      ]);
      const account = parseAgyLogin(login.out, login.code);
      if (account?.signedIn) account.quota = parseAgyUsage(usage.out);
      result = { account, models: parseModelList(models.out) };
    } else if (serviceId === 'opencode') {
      const r = await runCliProbe(commandPath, ['auth', 'list']);
      result = { account: parseOpencodeAuth(r.out) };
    }
  } catch {
    result = {};
  }
  if (result.models && result.models.length === 0) result.models = undefined;
  accountCache.set(key, { at: Date.now(), ...result });
  return result;
}

const versionCache = new Map<string, { at: number; version?: string }>();

async function cliVersion(commandPath: string): Promise<string | undefined> {
  const cached = versionCache.get(commandPath);
  if (cached && Date.now() - cached.at < 60_000) return cached.version;
  const probed = await probeVersion(commandPath);
  versionCache.set(commandPath, { at: Date.now(), version: probed.version });
  return probed.version;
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
  const services: ServiceInfo[] = [];
  for (const def of SERVICES) {
    const connection = config.services?.[def.id];
    const info: ServiceInfo = {
      id: def.id,
      status: 'not-joined',
      modelId: def.modelId,
      isDefaultBrain: defaultBrain === def.modelId,
    };
    if (def.kind === 'demo') {
      info.status = isDemoMode(config) ? 'demo' : 'not-joined';
    } else if (def.kind === 'cli') {
      const found = findOnPath(cliCommandFor(config, def));
      info.installed = Boolean(found);
      if (found && opts.probe !== false) {
        info.version = await cliVersion(found);
        const probed = await probeCliAccount(def.id, found);
        info.account = probed.account;
        info.availableModels = probed.models;
      }
      info.model = connection?.model ?? (legacy === def.id ? config.setup?.model : undefined);
      info.internal =
        state.models.find((m) => m.id === def.modelId)?.internal ?? connection?.internal ?? false;
      // Legacy single-setup and seed brains never prove anything: at most
      // "joined, sign-in unverified". Verified needs a real task.
      if (isJoined(connection) || legacy === def.id) {
        // An auth probe proving sign-in is verification too; a probe
        // proving signed-OUT demotes a stale verified mark.
        info.status =
          info.account?.signedIn === false
            ? 'joined-unverified'
            : connection?.verifiedAt || info.account?.signedIn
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
      if (isJoined(connection) || legacyHere) {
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
    services.push(info);
  }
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
  return raw.trim().replace(/\/+$/, '');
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
    if (employee.defaultModelId === SETUP_MODEL_ID) employee.defaultModelId = def.modelId;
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
    connection.internal = input.internal && (def.id === 'custom' || def.id === 'opencode');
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
  } else {
    // Empty address/model fields fall back to the saved ones, then the
    // catalog default — editing only a key must not reset the model (#46).
    const baseUrl = input.baseUrl?.trim()
      ? normalizeBaseUrl(input.baseUrl)
      : existing?.baseUrl || def.baseUrl;
    if (!baseUrl) throw new Error('Please paste the service address (it starts with http).');
    const model = input.model?.trim() || existing?.model || def.defaultModel;
    if (!model) throw new Error('Please enter the model name your service expects.');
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
      if (employee.defaultModelId === 'mock') employee.defaultModelId = def.modelId;
    }
    writeServicesToConfigFile(config);
  }
  store.audit('service.connected', `Added AI service (not yet verified): ${def.name}`);
  store.save();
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
    if (employee.defaultModelId === def.modelId) employee.defaultModelId = fallbackBrain;
    employee.allowedModelIds = employee.allowedModelIds.filter((m) => m !== def.modelId);
    employee.fallbackModelIds = employee.fallbackModelIds.filter((m) => m !== def.modelId);
    if (!employee.allowedModelIds.includes(employee.defaultModelId)) {
      employee.allowedModelIds.push(employee.defaultModelId);
    }
  }
  if (store.state.defaultModelId === def.modelId) store.state.defaultModelId = undefined;
  store.state.models = store.state.models.filter((m) => m.id !== def.modelId);
  store.audit('service.disconnected', `Removed AI service: ${def.name}`);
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
  const setupInput: SetupInput = {
    provider: providerMap[def.id],
    apiKey: input.apiKey?.trim() || existing?.apiKey || legacy?.apiKey,
    baseUrl: input.baseUrl?.trim() || existing?.baseUrl || legacy?.baseUrl || def.baseUrl,
    model: input.model?.trim() || existing?.model || legacy?.model || def.defaultModel,
  };
  const result = await testSetupConnection(setupInput, null, fetchFn);
  // Record the outcome against the exact credentials tested, so status can
  // say "verified" / "test failed" truthfully. Testing alone does not join
  // the service and never saves the key (only its hash).
  const fp = credentialFingerprint(setupInput.apiKey ?? '', setupInput.baseUrl ?? '', setupInput.model ?? '');
  const record: ServiceConnection = { ...existing };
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
  if (!isJoined(connection) || connection!.verifiedAt) return;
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
  config.defaultBrainModelId = modelId;
  writeServicesToConfigFile(config);
  store.state.defaultModelId = modelId;
  if (modelId !== 'mock') {
    for (const employee of store.state.employees) {
      if (employee.defaultModelId === 'mock') employee.defaultModelId = modelId;
      if (!employee.allowedModelIds.includes(modelId)) employee.allowedModelIds.push(modelId);
    }
  }
  store.audit('service.default_brain', `Default brain for new employees: ${model.name}`);
  store.save();
  return serviceStatuses(config, store.state);
}
