import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AdapterKind } from '../shared/types.js';

export interface AdapterCommand {
  command: string;
  args: string[];
  timeoutMs: number;
}

export interface AppConfig {
  port: number;
  token: string;
  dataDir: string;
  /** Absolute directories CLI adapters may run in. Employee workspaces must be inside one. */
  workspaces: string[];
  adapters: Partial<Record<AdapterKind, AdapterCommand>>;
}

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

const defaultAdapters: Partial<Record<AdapterKind, AdapterCommand>> = {
  'claude-code': { command: 'claude', args: ['-p', '{prompt}', '--model', '{model}'], timeoutMs: 300_000 },
  cursor: { command: 'cursor-agent', args: ['-p', '{prompt}'], timeoutMs: 300_000 },
  antigravity: { command: 'agy', args: ['-p', '{prompt}'], timeoutMs: 300_000 },
  gemini: { command: 'gemini', args: ['-p', '{prompt}', '--model', '{model}'], timeoutMs: 300_000 },
  opencode: { command: 'opencode', args: ['run', '{prompt}', '--model', '{model}'], timeoutMs: 300_000 },
};

/**
 * Local configuration lives in config.local.json (gitignored) next to package.json,
 * or in environment variables. Secrets are only ever read from the environment.
 */
export function loadConfig(): AppConfig {
  const localPath = join(root, 'config.local.json');
  let local: Record<string, unknown> = {};
  if (existsSync(localPath)) {
    local = JSON.parse(readFileSync(localPath, 'utf8')) as Record<string, unknown>;
  }
  const dataDir = resolve(process.env.AQ_DATA_DIR ?? join(root, 'data'));
  const workspaces = Array.isArray(local.workspaces)
    ? (local.workspaces as string[]).map((p) => resolve(p))
    : [];
  // The app's own data/workspaces area is always allowed so the mock/demo works out of the box.
  workspaces.push(join(dataDir, 'workspaces'));

  const adapters = { ...defaultAdapters };
  if (local.adapters && typeof local.adapters === 'object') {
    for (const [kind, value] of Object.entries(local.adapters as Record<string, Partial<AdapterCommand>>)) {
      const base = adapters[kind as AdapterKind] ?? { command: '', args: ['{prompt}'], timeoutMs: 300_000 };
      adapters[kind as AdapterKind] = { ...base, ...value };
    }
  }

  return {
    port: Number(process.env.PORT ?? local.port ?? 4600),
    token: process.env.AQ_TOKEN ?? '',
    dataDir,
    workspaces,
    adapters,
  };
}

export function isInsideAllowlist(path: string, allowlist: string[]): boolean {
  const resolved = resolve(path);
  return allowlist.some(
    (base) => resolved === base || resolved.startsWith(base + '/') || resolved.startsWith(base + '\\'),
  );
}
