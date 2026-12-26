import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { randomBytes } from 'node:crypto';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AdapterKind } from '../shared/types.js';
import type { ServiceId } from '../shared/services.js';
import { parseOfficeAddress, type OfficeAddress } from './officeAddress.js';
import { registrationFromStored, type QuarterdRegistration } from '../quarterd/deployment.js';
import {
  CONFIG_SCHEMA_VERSION,
  MigrationError,
  assertNotFromFuture,
  backupBeforeMigration,
  migrateConfig,
  scrubConfigBackups,
} from './migrate.js';

export interface AdapterCommand {
  command: string;
  args: string[];
  timeoutMs: number;
  /** Extra environment variables for this command (never secrets from the repo). */
  env?: Record<string, string>;
  /**
   * Names (never values) of variables to copy from the server process
   * environment into this adapter's CLI child only (#80). For a CLI that
   * signs in through an env var (ANTHROPIC_API_KEY, GH_TOKEN, ...): the
   * ambient environment is stripped of secret-looking variables, and
   * naming one here hands that one variable to that one program without
   * writing the secret itself into config.local.json. AQ_* names are
   * always refused (the approval token must never reach an agent).
   */
  passEnv?: string[];
}

/** Most passEnv names one adapter may list; a sign-in needs a handful. */
export const MAX_PASS_ENV_NAMES = 32;
const PASS_ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

/**
 * Validate a hand-written `passEnv` list from config.local.json. Anything
 * malformed (not a list, non-text entries, names that are not plain
 * environment-variable names, AQ_* names, code-loader variables) is
 * dropped, never a startup crash and never passed through. Returns
 * undefined when nothing usable remains.
 */
export function sanitizePassEnv(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const names: string[] = [];
  for (const entry of value) {
    if (names.length >= MAX_PASS_ENV_NAMES) break;
    if (typeof entry !== 'string' || !PASS_ENV_NAME.test(entry)) continue;
    // AQ_* is Agent Quarter's own namespace (AQ_TOKEN approves outward
    // tasks); NODE_OPTIONS/LD_*/DYLD_* load code into the child. Neither
    // may be handed over, whatever the config says. Case-insensitive:
    // Windows environment names are.
    if (/^AQ_/i.test(entry) || /^(NODE_OPTIONS|LD_|DYLD_)/i.test(entry)) continue;
    if (!names.includes(entry)) names.push(entry);
  }
  return names.length ? names : undefined;
}

/** Model-catalog id created by the setup wizard. */
export const SETUP_MODEL_ID = 'setup-model';
/**
 * Sentinel stored in the setup model's `apiKeyEnv` field. It is NOT a real
 * environment variable: adapters.ts resolves it from the setup key in
 * config.local.json, so the key itself never enters state.json or exports.
 */
export const SETUP_API_KEY_ENV = 'AQ_SETUP_API_KEY';

export type SetupProvider = 'openai' | 'anthropic' | 'gemini' | 'openrouter' | 'custom' | 'cli' | 'demo';
export type AdapterCliKind = Exclude<AdapterKind, 'mock' | 'openai-compatible'>;

/**
 * First-run setup, stored under `setup` in config.local.json (gitignored).
 * This is the ONLY place a wizard API key is persisted.
 */
export interface SetupConfig {
  provider: SetupProvider;
  apiKey?: string;
  baseUrl?: string;
  model?: string;
  cliKind?: AdapterCliKind;
  demo?: boolean;
}

/** One connected AI service, stored under `services` in config.local.json. */
export interface ServiceConnection {
  /** API key (api services only). Local config only, never state/export. */
  apiKey?: string;
  baseUrl?: string;
  model?: string;
  /** When the user added this service. Absent = not joined (a test-only
   * verification record may exist without the service being joined). */
  connectedAt?: string;
  /** When proof arrived: API test success or a real CLI task completing. */
  verifiedAt?: string;
  /** Hash of the exact key/address/model that passed the API test. */
  verifiedFingerprint?: string;
  /** When the latest API test failed, and for which exact credentials. */
  testFailedAt?: string;
  testFailedFingerprint?: string;
  /**
   * User explicitly said this service runs on their own machines, so
   * confidential work may use it (#42/#43). Absent/false = not internal:
   * an outside address must never silently receive confidential work.
   */
  internal?: boolean;
}

/** Demo is a separate on/off switch (#47), never a setup replacement. */
export function isDemoMode(config: AppConfig): boolean {
  return config.demoMode === true || config.setup?.provider === 'demo';
}

export interface AppConfig {
  port: number;
  token: string;
  dataDir: string;
  /** Absolute directories CLI adapters may run in. Employee workspaces must be inside one. */
  workspaces: string[];
  adapters: Partial<Record<AdapterKind, AdapterCommand>>;
  /**
   * User-configured draft-phase command templates (config.local.json
   * `draftAdapters`). Required for adapters whose tool restriction cannot be
   * guaranteed by a built-in template (gemini, opencode) unless the risk is
   * explicitly acknowledged below.
   */
  draftAdapters: Partial<Record<AdapterKind, AdapterCommand>>;
  /** Adapter kinds whose draft-phase tool risk the user explicitly accepted. */
  draftRiskAcknowledged: AdapterKind[];
  /**
   * Draft phase runs in the employee workspace (read-only tools) so it can
   * see the repo/PR context; set false in local config to isolate drafts in
   * an empty directory instead.
   */
  draftUseEmployeeWorkspace: boolean;
  /** Override Claude Code draft read-only tool allowlist (config.local.json). */
  draftReadOnlyTools?: string[];
  /** Extra exact Host values allowed by the Origin/Host guard. */
  allowedHosts: string[];
  /** Extra exact Origin values allowed by the Origin/Host guard. */
  allowedOrigins: string[];
  /**
   * The owner's office web address (their tunnel/VPN domain), saved
   * from the Connect-phone screen. The guard allows exactly this
   * host/origin; pairing QR codes use it. Local config only — never
   * in a company backup export. Mutated when the owner saves/removes
   * it, effective immediately.
   */
  officeAddress?: OfficeAddress | null;
  /**
   * quarterd deployment: who may use this computer's AI agents.
   * Absent/null = local-only (the default; quarterd dials nothing).
   * Set only when the owner registered a named remote server with
   * its pairing code. Token lives in config.local.json only — never
   * state, exports, or the browser. Mutated on register/disconnect.
   */
  quarterdRegistration?: QuarterdRegistration | null;
  /** Dev mode allows the Vite dev origin (5173) through the guard. */
  devMode: boolean;
  /** Path of config.local.json (AQ_CONFIG_PATH overrides; used by tests). */
  configPath?: string;
  /** Setup-wizard choice loaded from config.local.json; mutated on save. */
  setup?: SetupConfig | null;
  /**
   * Every AI service the user connected (they may connect many at once),
   * loaded from config.local.json `services`; mutated on connect/disconnect.
   */
  services?: Partial<Record<ServiceId, ServiceConnection>>;
  /** Model id new employees start with ("default brain"). */
  defaultBrainModelId?: string;
  /** Demo switch: pretend answers for everyone; setup/keys/brains untouched. */
  demoMode?: boolean;
  /** Set when config.local.json was migrated from an older format at startup. */
  migratedFromVersion?: number;
  /**
   * Set by the shutdown handler in index.ts before anything is stopped
   * (#78). While true, no new work may start: index.ts refuses mutating
   * API calls and parks queued tasks so the dispatch pump's next turn
   * finds nothing queued. Dispatch/adapters should also check this
   * before starting a run or a fallback retry.
   */
  stopping?: boolean;
}

/**
 * App root = nearest ancestor containing package.json. Built code lives in
 * dist-server/server/ (two levels below root) while dev mode runs
 * server/*.ts directly (one level below root), so a fixed '..','..' put
 * config.local.json and data/ outside the repo in dev mode.
 */
export function findAppRoot(fromDir: string): string {
  let dir = resolve(fromDir);
  for (let i = 0; i < 8; i++) {
    if (existsSync(join(dir, 'package.json'))) return dir;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return resolve(fromDir, '..', '..');
}

const root = findAppRoot(dirname(fileURLToPath(import.meta.url)));

const defaultAdapters: Partial<Record<AdapterKind, AdapterCommand>> = {
  'claude-code': { command: 'claude', args: ['-p', '{prompt}', '--model', '{model}'], timeoutMs: 300_000 },
  cursor: { command: 'cursor-agent', args: ['-p', '{prompt}', '--model', '{model}'], timeoutMs: 300_000 },
  antigravity: { command: 'agy', args: ['-p', '{prompt}', '--model', '{model}'], timeoutMs: 300_000 },
  gemini: { command: 'gemini', args: ['-p', '{prompt}', '--model', '{model}'], timeoutMs: 300_000 },
  opencode: { command: 'opencode', args: ['run', '{prompt}', '--model', '{model}'], timeoutMs: 300_000 },
};

/**
 * Local configuration lives in config.local.json (gitignored) next to package.json,
 * or in environment variables. The setup-wizard API key lives only in that
 * file's `setup` section; other secrets are read from the environment.
 */
/**
 * `.env` next to package.json (gitignored; see .env.example) fills in
 * variables the shell did not set — PORT, AQ_TOKEN, and API keys referenced
 * by name from the model catalog. Shell values always win. Path-steering
 * variables are never taken from the file, so a stray .env cannot redirect
 * the data directory or config location.
 */
export function loadDotEnv(envPath: string, env: NodeJS.ProcessEnv = process.env): void {
  if (!existsSync(envPath)) return;
  for (const line of readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!match) continue;
    const [, key, rawValue] = match;
    // Path-steering, dev-mode, token-disabling, and code-loading
    // variables are shell-only: a copied .env must not redirect data,
    // open the dev origin, turn the access token off, or inject code
    // into the server or its CLI children.
    if (
      key === 'AQ_CONFIG_PATH' ||
      key === 'AQ_DATA_DIR' ||
      key === 'AQ_DEV' ||
      key === 'AQ_NO_TOKEN' ||
      key === 'NODE_OPTIONS' ||
      key.startsWith('LD_') ||
      key.startsWith('DYLD_')
    )
      continue;
    if (env[key] !== undefined && env[key] !== '') continue;
    let value = rawValue.trim();
    const quoted =
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2);
    if (quoted) {
      value = value.slice(1, -1);
    } else {
      // `PORT=4600 # office` — the comment is not part of the value
      // (#64). Only an unquoted value gets this treatment, and only
      // when whitespace precedes the #, so a token containing #
      // directly (abc#123) survives.
      value = value.replace(/\s+#.*$/, '').trim();
    }
    // An empty value means "not set" (#64): `PORT=` in .env (the
    // shipped example has empty values) must not become port 0, and
    // `AQ_TOKEN=` must not shadow a real token from elsewhere.
    if (value === '') continue;
    env[key] = value;
  }
}

/**
 * Port from the environment / local config, with an honest fallback
 * (#64): an empty or invalid PORT (e.g. `PORT=` copied from
 * .env.example, or `PORT=abc`) falls back instead of becoming port 0
 * (a random port the start script never opens) or NaN.
 */
export function resolvePort(envPort: string | undefined, localPort: unknown): number {
  for (const candidate of [envPort, localPort]) {
    if (candidate === undefined || candidate === null || candidate === '') continue;
    const n = Number(candidate);
    if (Number.isInteger(n) && n >= 1 && n <= 65535) return n;
  }
  return 4600;
}

/**
 * Access token for the local API. The approval gate is only real if
 * something other than the boss's browser cannot call the API: with no
 * token, any local process — including a prompt-injected agent employee
 * running curl — could read pending drafts and approve its own outward
 * task. So a token always exists unless the user explicitly opts out:
 * AQ_TOKEN from the shell/.env wins; otherwise a random token is
 * generated once and kept in data/.session-token (0600) so the start
 * scripts can open the browser signed in and bookmarks keep working via
 * the session cookie. AQ_NO_TOKEN=1 (shell only, never .env) disables
 * it for trusted local scripts, accepting the self-approval risk.
 * Honest limit: an agent running as the same OS user can read the
 * token file — this is defense in depth, not a sandbox.
 */
export function resolveToken(dataDir: string, env: NodeJS.ProcessEnv = process.env): string {
  if (env.AQ_TOKEN) return env.AQ_TOKEN;
  if (env.AQ_NO_TOKEN === '1') return '';
  const tokenFile = join(dataDir, '.session-token');
  try {
    const existing = readFileSync(tokenFile, 'utf8').trim();
    if (/^[A-Za-z0-9_-]{16,}$/.test(existing)) {
      try {
        chmodSync(tokenFile, 0o600);
      } catch {
        /* Windows / odd filesystems: mode is best-effort */
      }
      return existing;
    }
  } catch {
    /* first run: generate below */
  }
  const token = randomBytes(24).toString('base64url');
  try {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    writeFileSync(tokenFile, `${token}\n`, { mode: 0o600 });
  } catch {
    /* unwritable data dir: token still guards this run; the console
       URL carries it so the user can still open the office */
  }
  return token;
}

/**
 * Load a persisted JSON file (state.json, config.local.json) without
 * ever destroying a good file (#77).
 *
 * - Missing file: returns null (first run).
 * - Read error (locked by a virus scanner/sync program on Windows,
 *   too many open files, permissions): the content may be perfectly
 *   good, so retry briefly, then throw a clear error and leave the
 *   file exactly as it was. Quarantining here renamed a healthy
 *   company away and reseeded over it.
 * - Bad content (JSON syntax or the caller's shape check): quarantine
 *   the file beside the original for rescue and return null so the
 *   caller starts fresh. If the rename itself fails, throw instead —
 *   the caller must never save fresh defaults over a file it could
 *   not move out of the way.
 */
export function loadPersistedJson<T>(
  file: string,
  label: string,
  validate: (parsed: unknown) => T,
): T | null {
  let text: string | null = null;
  let lastReadError: unknown = null;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      text = readFileSync(file, 'utf8');
      lastReadError = null;
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
      lastReadError = err;
      if (attempt < 4) sleepSync(200);
    }
  }
  if (text === null) {
    throw new Error(
      `Agent Quarter could not read ${label} at ${file} ` +
        `(${lastReadError instanceof Error ? lastReadError.message : String(lastReadError)}). ` +
        'The file was left untouched. Close anything that may be locking it ' +
        '(a virus scanner, sync program, or another copy of Agent Quarter), ' +
        'check the folder permissions, and start again.',
    );
  }
  try {
    return validate(JSON.parse(text) as unknown);
  } catch (err) {
    const quarantine = `${file}.corrupt-${new Date().toISOString().replace(/[:.]/g, '-')}`;
    try {
      renameSync(file, quarantine);
    } catch (renameErr) {
      throw new Error(
        `Agent Quarter found ${label} at ${file} unreadable ` +
          `(${err instanceof Error ? err.message : String(err)}), and could not move it aside to ` +
          `${quarantine} (${renameErr instanceof Error ? renameErr.message : String(renameErr)}). ` +
          'Nothing was overwritten. Move or rename the file yourself, then start again.',
        { cause: renameErr },
      );
    }
    console.error(
      `Agent Quarter could not read ${label} at ${file} ` +
        `(${err instanceof Error ? err.message : String(err)}). ` +
        `The broken file was kept as ${quarantine}.`,
    );
    return null;
  }
}

/** Synchronous startup-only pause between read retries (#77). */
function sleepSync(ms: number): void {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    /* SharedArrayBuffer unavailable: retry immediately instead */
  }
}

export function loadConfig(): AppConfig {
  loadDotEnv(join(root, '.env'));
  const localPath = process.env.AQ_CONFIG_PATH
    ? resolve(process.env.AQ_CONFIG_PATH)
    : join(root, 'config.local.json');
  // A hand-edit typo must not brick startup (the start script would
  // blame the port): bad content is quarantined by loadPersistedJson
  // (it may hold API keys worth rescuing) and defaults take over. A
  // read error is different (#77): it throws, file untouched, rather
  // than silently dropping every connected service.
  // Downgrade guard before the quarantine path: settings saved by a
  // newer app are refused untouched, never renamed away as broken.
  if (existsSync(localPath)) {
    try {
      const peek = JSON.parse(readFileSync(localPath, 'utf8')) as Record<string, unknown>;
      assertNotFromFuture(peek, 'settings', CONFIG_SCHEMA_VERSION);
    } catch (err) {
      if (err instanceof Error && (err.name === 'DowngradeError' || err.name === 'MigrationError')) throw err;
      /* unparseable: loadPersistedJson quarantines it below */
    }
  }
  let local: Record<string, unknown> =
    loadPersistedJson(localPath, 'its settings file', (parsed) => {
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('config is not a JSON object');
      }
      return parsed as Record<string, unknown>;
    }) ?? {};
  const dataDir = resolve(process.env.AQ_DATA_DIR ?? join(root, 'data'));
  // Upgrade path: migrate older settings step by step. Backup first,
  // pure transform, atomic write-back preserving every key (API keys
  // included). Any failure throws plainly with the original intact.
  let migratedFromVersion: number | undefined;
  if (existsSync(localPath)) {
    const loadedVersion = typeof local.schemaVersion === 'number' ? local.schemaVersion : 1;
    const backup =
      loadedVersion < CONFIG_SCHEMA_VERSION
        ? backupBeforeMigration(localPath, join(dataDir, 'backups'), 'config', loadedVersion)
        : null;
    let result: ReturnType<typeof migrateConfig>;
    try {
      result = migrateConfig(local);
    } catch (err) {
      // Only now may the message mention the backup: it exists.
      if (err instanceof MigrationError && backup && !err.backupSaved) {
        throw new MigrationError(err.what, err.detail, true);
      }
      throw err;
    }
    if (result.migrated) {
      const tmp = `${localPath}.tmp`;
      writeFileSync(tmp, `${JSON.stringify(result.value, null, 2)}\n`, { mode: 0o600 });
      renameSync(tmp, localPath);
      try {
        chmodSync(localPath, 0o600);
      } catch {
        /* Windows: POSIX modes unsupported */
      }
      local = result.value;
      migratedFromVersion = result.fromVersion;
      console.log(
        `Agent Quarter updated your settings file (format ${result.fromVersion} -> ` +
          `${CONFIG_SCHEMA_VERSION}). Connected services and keys carried over; ` +
          `a backup of the old format is in ${backup}`,
      );
    }
  }
  // #108: settings loaded fine, so any pre-migration settings backup
  // no longer needs its copy of the API keys.
  scrubConfigBackups(join(dataDir, 'backups'));
  const workspaces = Array.isArray(local.workspaces)
    ? local.workspaces
        .filter((p): p is string => typeof p === 'string' && p.trim() !== '')
        .map((p) => resolve(p))
    : [];
  // The app's own data/workspaces area is always allowed so the mock/demo works out of the box.
  workspaces.push(join(dataDir, 'workspaces'));

  const adapters = { ...defaultAdapters };
  if (local.adapters && typeof local.adapters === 'object') {
    for (const [kind, value] of Object.entries(local.adapters as Record<string, Partial<AdapterCommand>>)) {
      const base = adapters[kind as AdapterKind] ?? { command: '', args: ['{prompt}'], timeoutMs: 300_000 };
      adapters[kind as AdapterKind] = {
        ...base,
        ...value,
        passEnv: sanitizePassEnv((value as Partial<AdapterCommand> | null)?.passEnv),
      };
    }
  }

  const draftAdapters: Partial<Record<AdapterKind, AdapterCommand>> = {};
  if (local.draftAdapters && typeof local.draftAdapters === 'object') {
    for (const [kind, value] of Object.entries(
      local.draftAdapters as Record<string, Partial<AdapterCommand>>,
    )) {
      const base = adapters[kind as AdapterKind] ?? { command: '', args: ['{prompt}'], timeoutMs: 300_000 };
      draftAdapters[kind as AdapterKind] = {
        ...base,
        ...value,
        // A draft template inherits the adapter's passEnv (same CLI, same
        // sign-in) unless it lists its own.
        passEnv:
          (value as Partial<AdapterCommand> | null)?.passEnv !== undefined
            ? sanitizePassEnv((value as Partial<AdapterCommand>).passEnv)
            : base.passEnv,
      };
    }
  }
  const draftRiskAcknowledged: AdapterKind[] =
    local.acknowledgeDraftRisk === true
      ? ['claude-code', 'cursor', 'antigravity', 'gemini', 'opencode']
      : Array.isArray(local.acknowledgeDraftRisk)
        ? (local.acknowledgeDraftRisk as AdapterKind[])
        : [];
  const stringList = (value: unknown): string[] =>
    Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];

  let setup: SetupConfig | null = null;
  if (local.setup && typeof local.setup === 'object') {
    const raw = local.setup as Record<string, unknown>;
    const providers: SetupProvider[] = [
      'openai',
      'anthropic',
      'gemini',
      'openrouter',
      'custom',
      'cli',
      'demo',
    ];
    if (providers.includes(raw.provider as SetupProvider)) {
      const str = (v: unknown) => (typeof v === 'string' && v ? v : undefined);
      setup = {
        provider: raw.provider as SetupProvider,
        apiKey: str(raw.apiKey),
        baseUrl: str(raw.baseUrl),
        model: str(raw.model),
        cliKind: str(raw.cliKind) as AdapterCliKind | undefined,
        demo: raw.demo === true,
      };
    }
  }

  const services: Partial<Record<ServiceId, ServiceConnection>> = {};
  if (local.services && typeof local.services === 'object') {
    for (const [id, value] of Object.entries(local.services as Record<string, unknown>)) {
      if (!value || typeof value !== 'object') continue;
      const raw = value as Record<string, unknown>;
      const str = (v: unknown) => (typeof v === 'string' && v ? v : undefined);
      services[id as ServiceId] = {
        apiKey: str(raw.apiKey),
        baseUrl: str(raw.baseUrl),
        model: str(raw.model),
        connectedAt: str(raw.connectedAt),
        verifiedAt: str(raw.verifiedAt),
        verifiedFingerprint: str(raw.verifiedFingerprint),
        testFailedAt: str(raw.testFailedAt),
        testFailedFingerprint: str(raw.testFailedFingerprint),
        internal: raw.internal === true ? true : raw.internal === false ? false : undefined,
      };
    }
  }

  return {
    services,
    defaultBrainModelId:
      typeof local.defaultBrainModelId === 'string' && local.defaultBrainModelId
        ? local.defaultBrainModelId
        : undefined,
    port: resolvePort(process.env.PORT, local.port),
    token: resolveToken(dataDir),
    dataDir,
    workspaces,
    adapters,
    draftAdapters,
    draftRiskAcknowledged,
    draftUseEmployeeWorkspace: local.draftUseEmployeeWorkspace !== false,
    draftReadOnlyTools: Array.isArray(local.draftReadOnlyTools)
      ? (local.draftReadOnlyTools as string[]).filter((v) => typeof v === 'string')
      : undefined,
    allowedHosts: stringList(local.allowedHosts),
    allowedOrigins: stringList(local.allowedOrigins),
    // A hand-edited invalid address is ignored, never a startup crash
    // and never partially allowed.
    officeAddress: (() => {
      const parsed = parseOfficeAddress(local.officeAddress);
      return parsed.ok ? parsed.address : null;
    })(),
    // Fail closed: a hand-edited or half-written quarterd section is
    // local-only, never a half-registered remote server.
    quarterdRegistration: registrationFromStored(local.quarterd),
    // Shell-explicit only: NODE_ENV=development in a copied environment
    // must not silently open the Vite dev origin to every local app.
    devMode: process.env.AQ_DEV === '1',
    configPath: localPath,
    setup,
    demoMode: local.demoMode === true,
    migratedFromVersion,
  };
}

/**
 * Resolve symlinks for the nearest existing ancestor, then re-attach
 * the not-yet-created remainder. A purely lexical check let
 * `<allowed>/link` (a symlink to somewhere else) pass and the CLI then
 * ran outside the allowlist.
 */
function realResolve(path: string): string {
  let current = resolve(path);
  const rest: string[] = [];
  for (;;) {
    try {
      const real = realpathSync(current);
      return rest.length ? join(real, ...rest.reverse()) : real;
    } catch {
      const parent = dirname(current);
      if (parent === current) return resolve(path);
      rest.push(basename(current));
      current = parent;
    }
  }
}

export function isInsideAllowlist(path: string, allowlist: string[]): boolean {
  const target = realResolve(path);
  // Windows and macOS default filesystems are case-insensitive.
  const fold = (p: string) =>
    process.platform === 'win32' || process.platform === 'darwin' ? p.toLowerCase() : p;
  return allowlist.some((base) => {
    const rel = relative(fold(realResolve(base)), fold(target));
    return rel === '' || (!rel.startsWith('..' + sep) && rel !== '..' && !isAbsolute(rel));
  });
}
