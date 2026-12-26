import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  isActiveTask,
  type Department,
  type Employee,
  type ModelConfig,
  type OfficeState,
} from '../shared/types.js';
import {
  SETUP_API_KEY_ENV,
  SETUP_MODEL_ID,
  type AdapterCliKind,
  type AppConfig,
  type SetupConfig,
  type SetupProvider,
  isDemoMode,
} from './config.js';
import { hasExistingData } from './seed.js';
import { modelNameError, moveEmployeeToBrain } from './routing.js';
import { apiKeyError } from './validate.js';
import { readCappedJson } from './readBody.js';
import { pruneBackups, type Store } from './store.js';
import { CONFIG_SCHEMA_VERSION } from './migrate.js';
import { resolveDraftPlan } from './adapters.js';
import { themeFromState } from '../shared/theme.js';
import type { AdapterKind } from '../shared/types.js';

/**
 * First-run setup wizard backend.
 *
 * Secret handling rules (do not weaken):
 * - The API key is stored ONLY in config.local.json (gitignored, written
 *   with mode 0o600 where the OS supports it), under the `setup` key.
 * - The key never enters data/state.json, the config export, the audit log,
 *   or any API response. Status reports only the last 4 characters.
 * - The model catalog entry created here (`setup-model`) carries the
 *   provider base URL and model name (not secrets) and points at the
 *   sentinel env name AQ_SETUP_API_KEY; adapters.ts resolves that sentinel
 *   from the local config instead of the environment.
 */

export { SETUP_API_KEY_ENV, SETUP_MODEL_ID };
export type { SetupConfig, SetupProvider };

export const PROVIDER_BASE_URLS: Partial<Record<SetupProvider, string>> = {
  openai: 'https://api.openai.com/v1',
  // Anthropic and Gemini both expose OpenAI-compatible chat endpoints.
  anthropic: 'https://api.anthropic.com/v1',
  gemini: 'https://generativelanguage.googleapis.com/v1beta/openai',
  openrouter: 'https://openrouter.ai/api/v1',
};

export const PROVIDER_DEFAULT_MODELS: Partial<Record<SetupProvider, string>> = {
  openai: 'gpt-4o-mini',
  anthropic: 'claude-sonnet-4-5',
  gemini: 'gemini-2.5-flash',
  openrouter: 'openai/gpt-4o-mini',
};

export const PROVIDER_LABELS: Record<SetupProvider, string> = {
  openai: 'OpenAI',
  anthropic: 'Anthropic (Claude)',
  gemini: 'Google Gemini',
  openrouter: 'OpenRouter',
  custom: 'Custom endpoint',
  cli: 'Local CLI',
  demo: 'Demo',
};

const CLI_KINDS: AdapterCliKind[] = ['claude-code', 'cursor', 'antigravity', 'gemini', 'opencode'];
const CLI_LABELS: Record<AdapterCliKind, string> = {
  'claude-code': 'Claude Code',
  cursor: 'Cursor',
  antigravity: 'Antigravity',
  gemini: 'Gemini CLI',
  opencode: 'OpenCode',
};

const API_PROVIDERS: SetupProvider[] = ['openai', 'anthropic', 'gemini', 'openrouter', 'custom'];

export interface SetupInput {
  provider?: string;
  apiKey?: string;
  baseUrl?: string;
  model?: string;
  cliKind?: string;
  /** True when demo mode comes from closing/skipping the wizard, not an explicit choice. */
  fromSkip?: boolean;
}

export interface SetupStatus {
  /** True once setup is complete (key, CLI, or demo chosen); false shows the wizard. */
  configured: boolean;
  demo: boolean;
  /** True when a real (non-demo) service/setup exists (#54 banner wording). */
  hasRealService: boolean;
  provider?: SetupProvider;
  model?: string;
  baseUrl?: string;
  cliKind?: AdapterCliKind;
  /** Last 4 characters only, e.g. "••••a1b2". Never the full key. */
  keyMasked?: string;
  companyName?: string;
  companyCreated?: boolean;
  /**
   * True when saved data already holds a real company (including legacy
   * installs from before the wizard). Closing/skipping the wizard must
   * then change nothing; demo mode requires an explicit choice (#22).
   */
  existingInstall?: boolean;
  /**
   * Adapter kinds that may write a real outward draft right now
   * (#62): the approval queue uses this to avoid promising a real
   * draft when every runtime the employee has is draft-blocked
   * (Antigravity/Gemini/OpenCode without local draft config).
   */
  draftCapableAdapters: AdapterKind[];
}

export function maskKey(key: string): string {
  return `••••${key.slice(-4)}`;
}

export function setupStatus(config: AppConfig, state: OfficeState): SetupStatus {
  const setup = config.setup ?? null;
  const status: SetupStatus = {
    // Connected services (many at once) count as configured too.
    configured:
      setup !== null ||
      isDemoMode(config) ||
      Object.values(config.services ?? {}).some((c) => Boolean(c?.connectedAt)),
    demo: isDemoMode(config),
    hasRealService:
      (setup !== null && setup.provider !== 'demo') ||
      Object.values(config.services ?? {}).some((c) => Boolean(c?.connectedAt)),
    companyName: state.companyName,
    companyCreated: hasExistingData(state),
    existingInstall: hasExistingData(state),
    draftCapableAdapters: (
      ['claude-code', 'cursor', 'antigravity', 'gemini', 'opencode', 'openai-compatible'] as AdapterKind[]
    ).filter(
      (adapter) =>
        resolveDraftPlan(config, { id: '', name: '', adapter, model: '', internal: false }).kind !==
        'blocked',
    ),
  };
  if (setup) {
    status.provider = setup.provider;
    if (setup.model) status.model = setup.model;
    if (setup.baseUrl) status.baseUrl = setup.baseUrl;
    if (setup.cliKind) status.cliKind = setup.cliKind;
    if (setup.apiKey) status.keyMasked = maskKey(setup.apiKey);
  }
  return status;
}

/** True when two base URLs share scheme+host+port (the key's destination). */
export function sameUrlOrigin(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false;
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}

function normalizeBaseUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new Error('That server address does not look like a valid URL. Check it and try again.');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('The server address must start with http:// or https://.');
  }
  if (url.username || url.password) {
    throw new Error(
      'Please remove the username/password from the server address and paste the key separately.',
    );
  }
  if (url.search || url.hash) {
    throw new Error(
      'Please remove the ?query and #fragment from the server address — only the base address belongs here.',
    );
  }
  // Return the parsed, normalized address (dot segments resolved), not
  // the raw text: "/v1/../admin" must not quietly aim requests elsewhere.
  return url.href.replace(/\/+$/, '');
}

/**
 * Validate wizard input and turn it into a stored setup. When the key field
 * is left empty for the same provider, the previously saved key is kept (so
 * changing only the model does not force re-pasting the key).
 */
export function resolveSetupInput(input: SetupInput, existing: SetupConfig | null): SetupConfig {
  const provider = input.provider as SetupProvider | undefined;
  if (!provider || !Object.hasOwn(PROVIDER_LABELS, provider)) {
    throw new Error('Please choose how your company should run: an API key, a local CLI, or demo mode.');
  }
  if (provider === 'demo') return { provider: 'demo', demo: true };
  if (provider === 'cli') {
    const cliKind = input.cliKind as AdapterCliKind | undefined;
    if (!cliKind || !CLI_KINDS.includes(cliKind)) {
      throw new Error(
        'Please choose which installed CLI to use (Claude Code, Cursor, Antigravity, Gemini CLI, or OpenCode).',
      );
    }
    const cliModel = input.model?.trim() || undefined;
    const cliModelError = cliModel ? modelNameError(cliModel) : null;
    if (cliModelError) throw new Error(cliModelError);
    return { provider: 'cli', cliKind, model: cliModel };
  }
  // API-key providers (including custom OpenAI-compatible endpoints).
  const baseUrl = input.baseUrl?.trim()
    ? normalizeBaseUrl(input.baseUrl)
    : existing?.provider === provider && existing.baseUrl
      ? existing.baseUrl
      : PROVIDER_BASE_URLS[provider];
  if (!baseUrl) {
    throw new Error('Please enter the server address (base URL) for your custom endpoint.');
  }
  const model =
    input.model?.trim() ||
    (existing?.provider === provider ? existing.model : undefined) ||
    PROVIDER_DEFAULT_MODELS[provider];
  if (!model) {
    throw new Error('Please enter the model name your endpoint expects.');
  }
  const modelError = modelNameError(model);
  if (modelError) throw new Error(modelError);
  const keyError = apiKeyError(input.apiKey?.trim());
  if (keyError) throw new Error(keyError);
  let apiKey = input.apiKey?.trim() || undefined;
  if (!apiKey && existing?.provider === provider && existing.apiKey) {
    // A saved key may only be reused for the address it was saved with.
    // Pointing the same provider at a different server must not quietly
    // send the stored key there — the user re-pastes it for the new
    // address, which is also the confirmation that they mean to.
    const savedBase = existing.baseUrl ?? PROVIDER_BASE_URLS[provider];
    if (!sameUrlOrigin(baseUrl, savedBase)) {
      throw new Error(
        'The server address changed, so for safety please paste your API key again for the new address. Your saved key is never sent to a different server automatically.',
      );
    }
    apiKey = existing.apiKey;
  }
  if (!apiKey && provider !== 'custom') {
    throw new Error(`Please paste your ${PROVIDER_LABELS[provider]} API key.`);
  }
  return { provider, apiKey, baseUrl, model };
}

/**
 * Persist (or clear) the setup in config.local.json, preserving every other
 * setting already in the file. Written via tmp+rename with mode 0o600;
 * chmod is best-effort because Windows does not support POSIX modes.
 */
export function writeSetupToConfigFile(
  configPath: string,
  setup: SetupConfig | null,
  opts: { clearDemoMode?: boolean } = {},
): void {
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
  // #108: a file we create carries the current format number, or
  // the next start mistakes a brand-new install for an old one and
  // backs the keys up into backups/.
  if (typeof local.schemaVersion !== 'number') local.schemaVersion = CONFIG_SCHEMA_VERSION;
  if (setup) local.setup = setup;
  else delete local.setup;
  if (opts.clearDemoMode) delete local.demoMode;
  const tmp = `${configPath}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(local, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, configPath);
  try {
    chmodSync(configPath, 0o600);
  } catch {
    /* Windows: POSIX modes unsupported; file is still gitignored and local. */
  }
}

function setupModelEntry(setup: SetupConfig): ModelConfig {
  if (setup.provider === 'cli' && setup.cliKind) {
    return {
      id: SETUP_MODEL_ID,
      name: setup.model ? `${CLI_LABELS[setup.cliKind]} · ${setup.model}` : CLI_LABELS[setup.cliKind],
      adapter: setup.cliKind,
      model: setup.model ?? '',
      internal: false,
    };
  }
  return {
    id: SETUP_MODEL_ID,
    name: `${PROVIDER_LABELS[setup.provider]} · ${setup.model ?? ''}`.trim(),
    adapter: 'openai-compatible',
    model: setup.model ?? '',
    internal: false,
    endpoint: setup.baseUrl ?? '',
    // Sentinel, not a real env var: adapters.ts resolves it from local config.
    apiKeyEnv: SETUP_API_KEY_ENV,
  };
}

/**
 * Reflect a setup choice in the org state. Employees still on the mock/demo
 * default move to the new setup model; employees deliberately assigned to
 * another runtime are left alone. Demo / cleared setup moves setup-model
 * employees back to mock and removes the catalog entry, so nobody is left
 * pointing at a key that no longer exists.
 */
export function applySetupToState(state: OfficeState, setup: SetupConfig | null): void {
  if (!setup || setup.provider === 'demo') {
    for (const employee of state.employees) {
      if (employee.defaultModelId === SETUP_MODEL_ID) moveEmployeeToBrain(employee, 'mock');
      employee.allowedModelIds = employee.allowedModelIds.filter((id) => id !== SETUP_MODEL_ID);
      employee.fallbackModelIds = employee.fallbackModelIds.filter((id) => id !== SETUP_MODEL_ID);
    }
    state.models = state.models.filter((m) => m.id !== SETUP_MODEL_ID);
    return;
  }
  const entry = setupModelEntry(setup);
  const existing = state.models.findIndex((m) => m.id === SETUP_MODEL_ID);
  if (existing >= 0) state.models[existing] = entry;
  else state.models.push(entry);
  for (const employee of state.employees) {
    if (employee.defaultModelId === 'mock') moveEmployeeToBrain(employee, SETUP_MODEL_ID);
    if (!employee.allowedModelIds.includes(SETUP_MODEL_ID)) {
      employee.allowedModelIds.push(SETUP_MODEL_ID);
    }
  }
}

export function saveSetup(store: Store, config: AppConfig, input: SetupInput): SetupStatus & { ok: true } {
  // Closing/skipping the auto-opened wizard on an existing install must
  // never switch the whole company to demo mode (#22). Demo via skip is
  // only for a true first run; an explicit demo choice still works.
  if (input.provider === 'demo' && input.fromSkip && hasExistingData(store.state)) {
    return { ok: true, ...setupStatus(config, store.state) };
  }
  if (input.provider === 'demo') {
    // Demo is a separate on/off switch (#47): turning it on must not
    // overwrite the saved setup/key or move anyone's brain. Persist the
    // switch alongside (never instead of) the existing local config.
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
    local.demoMode = true;
    const tmp = `${configPath}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(local, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, configPath);
    try {
      chmodSync(configPath, 0o600);
    } catch {
      /* Windows */
    }
    config.demoMode = true;
    store.audit('service.connected', 'Demo mode turned on (pretend answers; real setup untouched)');
    store.save();
    return { ok: true, ...setupStatus(config, store.state) };
  }
  const setup = resolveSetupInput(input, config.setup ?? null);
  // Choosing a real setup ends demo mode (#47): a persisted demo switch
  // must not keep the company on pretend answers.
  config.demoMode = false;
  writeSetupToConfigFile(config.configPath ?? 'config.local.json', setup, { clearDemoMode: true });
  config.setup = setup;
  applySetupToState(store.state, setup);
  // Audit names the provider/model only — never the key.
  store.audit(
    'setup.saved',
    `Setup saved: ${PROVIDER_LABELS[setup.provider]}${setup.model ? ` (${setup.model})` : ''}`,
  );
  store.save();
  return { ok: true, ...setupStatus(config, store.state) };
}

export function deleteSetupKey(store: Store, config: AppConfig): SetupStatus & { ok: true } {
  writeSetupToConfigFile(config.configPath ?? 'config.local.json', null);
  config.setup = null;
  applySetupToState(store.state, null);
  store.audit('setup.key_deleted', 'Stored API key removed; setup is unconfigured again');
  store.save();
  return { ok: true, ...setupStatus(config, store.state) };
}

export interface SetupTestResult {
  ok: boolean;
  error?: string;
}

function plainHttpError(status: number, providerLabel: string, detail: string | null): string {
  const suffix = detail ? ` (${detail})` : '';
  if (status === 401 || status === 403) {
    return `That key doesn't seem to work with ${providerLabel}. Check that you copied the whole key and that it is still active, then try again.${suffix}`;
  }
  if (status === 404) {
    return `${providerLabel} could not find that model or address. Check the model name and server address, then try again.${suffix}`;
  }
  if (status === 429) {
    return `${providerLabel} says the key is rate-limited or out of credit. Check your account balance/limits, then try again.${suffix}`;
  }
  if (status === 400) {
    return `${providerLabel} rejected the test request. The model name is the usual culprit — check it and try again.${suffix}`;
  }
  return `${providerLabel} answered with an error (HTTP ${status}). Try again in a moment.${suffix}`;
}

/**
 * Tiny chat-completion probe for the wizard. Accepts an unsaved key so the
 * user can verify before saving. Never echoes the key: provider error text
 * is truncated and any occurrence of the key is stripped.
 */
export async function testSetupConnection(
  input: SetupInput,
  existing: SetupConfig | null,
  fetchFn: typeof fetch = fetch,
): Promise<SetupTestResult> {
  let setup: SetupConfig;
  try {
    setup = resolveSetupInput(input, existing);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  if (setup.provider === 'demo') {
    return { ok: false, error: 'Demo mode needs no key — just save and start exploring.' };
  }
  if (setup.provider === 'cli') {
    return {
      ok: false,
      error:
        'A local CLI uses its own sign-in, so there is no key to test here. Save, then dispatch a small task to check it.',
    };
  }
  const label = PROVIDER_LABELS[setup.provider];
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (setup.apiKey) headers.authorization = `Bearer ${setup.apiKey}`;
  let res: Response;
  try {
    res = await fetchFn(`${setup.baseUrl}/chat/completions`, {
      method: 'POST',
      // Never follow redirects: the key must only ever go to the
      // address the user typed, and only that server may prove itself.
      redirect: 'error',
      headers,
      body: JSON.stringify({
        model: setup.model,
        messages: [{ role: 'user', content: 'Reply with the single word: ok' }],
        max_tokens: 16,
      }),
      signal: AbortSignal.timeout(20_000),
    });
  } catch {
    return {
      ok: false,
      error: `Couldn't reach ${label}. Check your internet connection and the server address, then try again.`,
    };
  }
  if (res.ok) {
    // Any web server can answer 200; only a real completion proves
    // this address+key+model actually works.
    try {
      const body = (await readCappedJson(res, 65536)) as {
        choices?: {
          finish_reason?: unknown;
          message?: { content?: unknown; reasoning?: unknown; reasoning_content?: unknown };
        }[];
      } | null;
      const choice = body?.choices?.[0];
      const message = choice?.message;
      const content = message?.content;
      if (typeof content === 'string' && content.trim()) return { ok: true };
      // Thinking models (Gemini 2.5, qwen3, deepseek-r1…) can spend the
      // whole 16-token probe thinking and return a well-formed choice
      // with no visible text yet (#74): finish_reason "length", or
      // reasoning text in `reasoning`/`reasoning_content`. That proves
      // address+key+model just as well. HTML and JSON without choices
      // still refuse below.
      const reasoning = message?.reasoning_content ?? message?.reasoning;
      if (
        message &&
        (choice?.finish_reason === 'length' || (typeof reasoning === 'string' && reasoning.trim()))
      ) {
        return { ok: true };
      }
    } catch {
      /* fall through to the plain failure below */
    }
    return {
      ok: false,
      error: `${label} answered, but not like an AI service — the reply had no answer in it. Check the server address and model name, then try again.`,
    };
  }
  let detail: string | null = null;
  try {
    const body = (await readCappedJson(res, 65536)) as { error?: { message?: unknown }; message?: unknown };
    const message = body.error?.message ?? body.message;
    if (typeof message === 'string' && message.trim()) {
      detail = message.trim().slice(0, 200);
      if (setup.apiKey) detail = detail.split(setup.apiKey).join('[key]');
    }
  } catch {
    /* non-JSON error body: the plain-language message is enough */
  }
  return { ok: false, error: plainHttpError(res.status, label, detail) };
}

export type TemplateKind = 'solo' | 'small-business' | 'newsroom' | 'software' | 'blank';

interface TemplateDept {
  id: string;
  name: string;
  floor: number;
  color: string;
  description: string;
}
interface TemplatePerson {
  id: string;
  name: string;
  title: string;
  departmentId: string;
  managerId: string | null;
  isLead: boolean;
  color: string;
}

const TEMPLATES: Record<TemplateKind, { departments: TemplateDept[]; people: TemplatePerson[] }> = {
  solo: {
    departments: [
      {
        id: 'office',
        name: 'Office',
        floor: 1,
        color: '#8b6f47',
        description: 'Your virtual stand-in and right hands',
      },
    ],
    people: [
      {
        id: 'chief',
        name: 'Echo',
        title: 'Chief of Staff (virtual stand-in)',
        departmentId: 'office',
        managerId: null,
        isLead: true,
        color: '#8b6f47',
      },
      {
        id: 'assistant',
        name: 'Ada',
        title: 'Assistant',
        departmentId: 'office',
        managerId: 'chief',
        isLead: false,
        color: '#a3b18a',
      },
      {
        id: 'researcher',
        name: 'Ruth',
        title: 'Research & Writing',
        departmentId: 'office',
        managerId: 'chief',
        isLead: false,
        color: '#9a8c98',
      },
    ],
  },
  'small-business': {
    departments: [
      {
        id: 'office',
        name: "Owner's Office",
        floor: 1,
        color: '#8b6f47',
        description: 'Breaks down work, dispatches, reports back',
      },
      {
        id: 'operations',
        name: 'Operations',
        floor: 1,
        color: '#7a8b6f',
        description: 'Day-to-day operations and documents',
      },
      {
        id: 'customers',
        name: 'Customer Care',
        floor: 1,
        color: '#b56576',
        description: 'Customer replies and FAQ',
      },
      {
        id: 'marketing',
        name: 'Marketing',
        floor: 2,
        color: '#a26769',
        description: 'Content, posts, and campaigns',
      },
      {
        id: 'finance',
        name: 'Finance & Admin',
        floor: 2,
        color: '#355070',
        description: 'Invoices, expenses, reports',
      },
    ],
    people: [
      {
        id: 'chief',
        name: 'Echo',
        title: 'Chief of Staff (virtual stand-in)',
        departmentId: 'office',
        managerId: null,
        isLead: true,
        color: '#8b6f47',
      },
      {
        id: 'ops-lead',
        name: 'Owen',
        title: 'Operations Lead',
        departmentId: 'operations',
        managerId: 'chief',
        isLead: true,
        color: '#7a8b6f',
      },
      {
        id: 'ops-1',
        name: 'Mia',
        title: 'Operations Specialist',
        departmentId: 'operations',
        managerId: 'ops-lead',
        isLead: false,
        color: '#a3b18a',
      },
      {
        id: 'care-lead',
        name: 'Cara',
        title: 'Customer Care Lead',
        departmentId: 'customers',
        managerId: 'chief',
        isLead: true,
        color: '#b56576',
      },
      {
        id: 'care-1',
        name: 'Sue',
        title: 'Support Specialist',
        departmentId: 'customers',
        managerId: 'care-lead',
        isLead: false,
        color: '#d08c9e',
      },
      {
        id: 'mkt-lead',
        name: 'Mara',
        title: 'Marketing Lead',
        departmentId: 'marketing',
        managerId: 'chief',
        isLead: true,
        color: '#a26769',
      },
      {
        id: 'mkt-1',
        name: 'Ivy',
        title: 'Content Specialist',
        departmentId: 'marketing',
        managerId: 'mkt-lead',
        isLead: false,
        color: '#c98a8d',
      },
      {
        id: 'fin-1',
        name: 'Lena',
        title: 'Finance Specialist',
        departmentId: 'finance',
        managerId: 'chief',
        isLead: true,
        color: '#5e7a99',
      },
    ],
  },
  newsroom: {
    departments: [
      {
        id: 'editorial',
        name: 'Editorial',
        floor: 1,
        color: '#8b6f47',
        description: 'Editor-in-chief: assignments and final calls',
      },
      {
        id: 'reporting',
        name: 'Reporting',
        floor: 1,
        color: '#4f772d',
        description: 'Finds and gathers the news',
      },
      {
        id: 'editing',
        name: 'Editing',
        floor: 2,
        color: '#577590',
        description: 'Filters, fact-checks, copy-edits',
      },
      {
        id: 'audience',
        name: 'Audience',
        floor: 2,
        color: '#a26769',
        description: 'Publishing, social, newsletters',
      },
    ],
    people: [
      {
        id: 'editor-in-chief',
        name: 'Nora',
        title: 'Editor-in-Chief (virtual stand-in)',
        departmentId: 'editorial',
        managerId: null,
        isLead: true,
        color: '#8b6f47',
      },
      {
        id: 'reporting-lead',
        name: 'Cole',
        title: 'Reporting Lead',
        departmentId: 'reporting',
        managerId: 'editor-in-chief',
        isLead: true,
        color: '#4f772d',
      },
      {
        id: 'reporter-1',
        name: 'Faye',
        title: 'Reporter',
        departmentId: 'reporting',
        managerId: 'reporting-lead',
        isLead: false,
        color: '#90a955',
      },
      {
        id: 'reporter-2',
        name: 'Wren',
        title: 'Reporter',
        departmentId: 'reporting',
        managerId: 'reporting-lead',
        isLead: false,
        color: '#b5c99a',
      },
      {
        id: 'editing-lead',
        name: 'Rhea',
        title: 'Editing Lead',
        departmentId: 'editing',
        managerId: 'editor-in-chief',
        isLead: true,
        color: '#577590',
      },
      {
        id: 'copy-editor',
        name: 'Chad',
        title: 'Copy Editor',
        departmentId: 'editing',
        managerId: 'editing-lead',
        isLead: false,
        color: '#8ea8c3',
      },
      {
        id: 'audience-lead',
        name: 'Mara',
        title: 'Audience Lead',
        departmentId: 'audience',
        managerId: 'editor-in-chief',
        isLead: true,
        color: '#a26769',
      },
      {
        id: 'social-1',
        name: 'Ivy',
        title: 'Social & Newsletter Specialist',
        departmentId: 'audience',
        managerId: 'audience-lead',
        isLead: false,
        color: '#c98a8d',
      },
    ],
  },
  software: {
    departments: [
      {
        id: 'office',
        name: 'Office',
        floor: 1,
        color: '#8b6f47',
        description: 'Your virtual stand-in: triage and dispatch',
      },
      {
        id: 'engineering',
        name: 'Engineering',
        floor: 1,
        color: '#31572c',
        description: 'Issues, bug fixes, code',
      },
      {
        id: 'review',
        name: 'Review',
        floor: 2,
        color: '#577590',
        description: 'Code review and quality gates',
      },
      {
        id: 'product',
        name: 'Product & Support',
        floor: 2,
        color: '#6d597a',
        description: 'Specs, research, support drafts',
      },
    ],
    people: [
      {
        id: 'chief',
        name: 'Echo',
        title: 'Chief of Staff (virtual stand-in)',
        departmentId: 'office',
        managerId: null,
        isLead: true,
        color: '#8b6f47',
      },
      {
        id: 'eng-lead',
        name: 'Evan',
        title: 'Engineering Lead',
        departmentId: 'engineering',
        managerId: 'chief',
        isLead: true,
        color: '#31572c',
      },
      {
        id: 'eng-1',
        name: 'Finn',
        title: 'Engineer',
        departmentId: 'engineering',
        managerId: 'eng-lead',
        isLead: false,
        color: '#40916c',
      },
      {
        id: 'eng-2',
        name: 'Cody',
        title: 'Engineer',
        departmentId: 'engineering',
        managerId: 'eng-lead',
        isLead: false,
        color: '#74c69d',
      },
      {
        id: 'review-lead',
        name: 'Rhea',
        title: 'Review Lead',
        departmentId: 'review',
        managerId: 'chief',
        isLead: true,
        color: '#577590',
      },
      {
        id: 'reviewer-1',
        name: 'Chad',
        title: 'Reviewer',
        departmentId: 'review',
        managerId: 'review-lead',
        isLead: false,
        color: '#8ea8c3',
      },
      {
        id: 'product-1',
        name: 'Ruth',
        title: 'Product Specialist',
        departmentId: 'product',
        managerId: 'chief',
        isLead: true,
        color: '#6d597a',
      },
      {
        id: 'support-1',
        name: 'Cara',
        title: 'Support Specialist',
        departmentId: 'product',
        managerId: 'product-1',
        isLead: false,
        color: '#b56576',
      },
    ],
  },
  blank: {
    departments: [
      {
        id: 'office',
        name: 'Office',
        floor: 1,
        color: '#8b6f47',
        description: 'Start here — rename and grow as you like',
      },
    ],
    people: [
      {
        id: 'assistant',
        name: 'Echo',
        title: 'Assistant (virtual stand-in)',
        departmentId: 'office',
        managerId: null,
        isLead: true,
        color: '#8b6f47',
      },
    ],
  },
};

export function buildTemplateOrg(
  template: TemplateKind,
  defaultModelId: string,
  allowedModelIds: string[],
): { departments: Department[]; employees: Employee[] } {
  const spec = TEMPLATES[template];
  return {
    departments: spec.departments.map((d) => ({
      ...d,
      confidentialOnlyInternal: false,
      allowedAdapters: [],
    })),
    employees: spec.people.map((p) => ({
      ...p,
      defaultModelId,
      allowedModelIds: [...allowedModelIds],
      // Never an implicit mock fallback: failed real runs must fail visibly.
      fallbackModelIds: [],
      workspace: '',
      status: 'idle' as const,
      currentTaskId: null,
    })),
  };
}

export interface ApplyTemplateResult extends SetupStatus {
  ok: true;
  template: TemplateKind;
  departments: number;
  employees: number;
}

/**
 * Replace the org with a starter template. This call is the user's explicit
 * confirmation (the wizard asks first); the model catalog is kept, routines
 * pointing at the old org are cleared, and active tasks block the replace
 * so nothing is orphaned mid-flight.
 */
export function applyTemplate(
  store: Store,
  config: AppConfig,
  input: { companyName?: string; template?: string; confirmReplace?: boolean },
): ApplyTemplateResult {
  const template = input.template as TemplateKind | undefined;
  if (!template || !Object.hasOwn(TEMPLATES, template)) {
    throw new Error(
      'Please choose a starter company: solo, small business, newsroom, software team, or blank.',
    );
  }
  const active = store.state.tasks.filter((t) => isActiveTask(t));
  if (active.length > 0) {
    throw new Error(
      `There are ${active.length} task(s) still in progress. Let them finish (or reject the pending approvals) before replacing the company.`,
    );
  }
  // Re-running setup to change a key/provider must never silently replace
  // an existing company. Once a company exists (name set by a previous
  // setup), replacing it requires explicit confirmation, and a backup
  // export is written first either way.
  // Legacy installs may lack companyCreated and keep the default name;
  // judge by the data itself so they get the same protection (#22).
  const existingCompany = hasExistingData(store.state);
  if (existingCompany && store.state.employees.length > 0 && !input.confirmReplace) {
    throw new Error(
      'You already have a company set up. Replacing it with a starter template would remove your departments, employees, and routines. Confirm the replacement explicitly if that is really what you want.',
    );
  }
  // Validate everything before the first mutation: a bad companyName
  // used to throw after departments/employees were already replaced in
  // memory, and the next save persisted the half-applied replace.
  const companyName = typeof input.companyName === 'string' ? input.companyName.trim() : '';
  if (input.companyName !== undefined && typeof input.companyName !== 'string') {
    throw new Error('companyName must be text.');
  }
  if (companyName.length > 200) throw new Error('companyName is too long (max 200 characters).');
  const setup = config.setup ?? null;
  // Make sure the catalog entry exists even if state was reset after setup.
  if (setup && setup.provider !== 'demo') applySetupToState(store.state, setup);
  const defaultModelId =
    config.defaultBrainModelId && store.state.models.some((m) => m.id === config.defaultBrainModelId)
      ? config.defaultBrainModelId
      : setup && setup.provider !== 'demo' && store.state.models.some((m) => m.id === SETUP_MODEL_ID)
        ? SETUP_MODEL_ID
        : store.state.models.some((m) => m.id === 'mock')
          ? 'mock'
          : (store.state.models[0]?.id ?? 'mock');
  const org = buildTemplateOrg(
    template,
    defaultModelId,
    store.state.models.map((m) => m.id),
  );
  // Backup the current org before replacing it (export format, no secrets).
  let backupFile: string | null = null;
  if (store.state.employees.length > 0) {
    const backupDir = join(config.dataDir, 'backups');
    mkdirSync(backupDir, { recursive: true, mode: 0o700 });
    backupFile = `org-before-template-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
    writeFileSync(join(backupDir, backupFile), JSON.stringify(buildConfigExport(store.state), null, 2), {
      mode: 0o600,
    });
    pruneBackups(backupDir);
  }
  store.state.departments = org.departments;
  store.state.employees = org.employees;
  store.state.routines = [];
  store.state.meta = { ...store.state.meta, companyCreated: true };
  if (companyName) store.state.companyName = companyName;
  else if (!store.state.companyName) store.state.companyName = 'My Company';
  store.audit(
    'setup.template_applied',
    `Starter company "${template}" applied for ${store.state.companyName}: ${org.departments.length} departments, ${org.employees.length} employees${backupFile ? ` (previous org backed up to data/backups/${backupFile})` : ''}`,
  );
  store.save();
  return {
    ok: true,
    template,
    departments: org.departments.length,
    employees: org.employees.length,
    ...setupStatus(config, store.state),
  };
}

/**
 * Org export for backup/moving machines. EVERY entity is mapped
 * field-by-field from a whitelist: a hand-added field in state (an
 * apiKey or internalNote someone pasted onto an employee, a local
 * workspace path, a routine's missedCount) must never ride along into
 * a file meant to be shared or moved. Models carry no endpoint and no
 * key env name — the key lives only in config.local.json and is never
 * part of state in the first place. Employee workspace paths stay
 * behind too (they are this machine's folders; import defaults them
 * to the built-in workspace). Theme/designs pass through theme
 * validation, which rebuilds them field-by-field the same way.
 */
export function buildConfigExport(state: OfficeState) {
  return {
    version: 1,
    companyName: state.companyName,
    defaultModelId: state.defaultModelId,
    theme: state.theme ? themeFromState(state.theme) : undefined,
    themePresets: (state.themePresets ?? [])
      .filter(
        (preset) =>
          preset && typeof preset.id === 'string' && typeof preset.name === 'string' && preset.theme,
      )
      .map((preset) => ({ id: preset.id, name: preset.name, theme: themeFromState(preset.theme) })),
    departments: state.departments.map((d) => ({
      id: d.id,
      name: d.name,
      floor: d.floor,
      color: d.color,
      description: d.description,
      confidentialOnlyInternal: d.confidentialOnlyInternal === true,
      allowedAdapters: [...(d.allowedAdapters ?? [])],
    })),
    employees: state.employees.map((e) => ({
      id: e.id,
      name: e.name,
      title: e.title,
      departmentId: e.departmentId,
      managerId: e.managerId,
      isLead: e.isLead === true,
      defaultModelId: e.defaultModelId,
      ...(e.modelName ? { modelName: e.modelName } : {}),
      ...(e.instructions ? { instructions: e.instructions } : {}),
      allowedModelIds: [...(e.allowedModelIds ?? [])],
      fallbackModelIds: [...(e.fallbackModelIds ?? [])],
      color: e.color,
    })),
    models: state.models.map((m) => ({
      id: m.id,
      name: m.name,
      adapter: m.adapter,
      model: m.model,
      internal: m.internal === true,
    })),
    routines: state.routines.map((r) => ({
      id: r.id,
      name: r.name,
      cron: r.cron,
      employeeId: r.employeeId,
      title: r.title,
      prompt: r.prompt,
      outward: r.outward === true,
      confidential: r.confidential === true,
      enabled: r.enabled === true,
    })),
  };
}

export { API_PROVIDERS };
