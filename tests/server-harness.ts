import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Spawn the real server for route tests without ever endangering a real
 * running company (#52):
 * - the port is OS-assigned (listen on 0), never the app default 4600 and
 *   never a guessed random port that could collide with a live install;
 * - the child gets a random AQ_TOKEN and every request carries it, so even
 *   if something else somehow answered on that port, our mutating requests
 *   would be refused by a server that does not know the token;
 * - if the child exits early (e.g. port taken), startup aborts with its
 *   stderr instead of polling whatever else might be listening.
 */
export interface TestServer {
  base: string;
  port: number;
  token: string;
  dataDir: string;
  configPath: string;
  api: (path: string, init?: RequestInit) => Promise<Response>;
  close: () => void;
}

async function freePort(): Promise<number> {
  for (;;) {
    const port = await new Promise<number>((resolve, reject) => {
      const probe = createServer();
      probe.once('error', reject);
      probe.listen(0, '127.0.0.1', () => {
        const address = probe.address();
        const assigned = typeof address === 'object' && address ? address.port : 0;
        probe.close(() => resolve(assigned));
      });
    });
    if (port !== 4600) return port;
  }
}

export async function startTestServer(config: Record<string, unknown> = {}): Promise<TestServer> {
  const dir = mkdtempSync(join(tmpdir(), 'aq-routes-'));
  const dataDir = join(dir, 'data');
  const configPath = join(dir, 'config.local.json');
  writeFileSync(configPath, JSON.stringify(config));
  const port = await freePort();
  const token = randomUUID();
  const child: ChildProcess = spawn(process.execPath, ['--import', 'tsx', 'server/index.ts'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PORT: String(port),
      AQ_DATA_DIR: dataDir,
      AQ_CONFIG_PATH: configPath,
      AQ_TOKEN: token,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr?.on('data', (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  let exitCode: number | null = null;
  child.on('exit', (code) => {
    exitCode = code ?? -1;
  });
  const base = `http://127.0.0.1:${port}`;
  const api = (path: string, init: RequestInit = {}): Promise<Response> =>
    fetch(`${base}${path}`, {
      ...init,
      headers: { authorization: `Bearer ${token}`, ...(init.headers ?? {}) },
    });
  try {
    for (let i = 0; i < 100; i++) {
      if (exitCode !== null) {
        throw new Error(`test server exited early (code ${exitCode}): ${stderr.slice(-500)}`);
      }
      try {
        const res = await api('/api/health');
        if (res.ok) {
          return {
            base,
            port,
            token,
            dataDir,
            configPath,
            api,
            close: () => child.kill('SIGKILL'),
          };
        }
      } catch (err) {
        if (err instanceof Error && err.message.startsWith('test server exited')) throw err;
        /* not up yet */
      }
      await new Promise((r) => setTimeout(r, 200));
    }
    throw new Error(`test server did not start on port ${port}: ${stderr.slice(-500)}`);
  } catch (err) {
    child.kill('SIGKILL');
    throw err;
  }
}
