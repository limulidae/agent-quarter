import { readFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { cliBrain, mockBrain, QuarterdClient, type BrainExecutor } from './client.js';

/**
 * quarterd — the host agent for a remote Agent Quarter office.
 *
 * Run it on the computer where your AI subscriptions are signed in:
 *
 *   AQ_QUARTERD_URL=wss://office.example.com/quarterd \
 *   AQ_QUARTERD_TOKEN=<token from your office> \
 *   npm run quarterd
 *
 * Optional AQ_QUARTERD_CONFIG points at a JSON file registering local CLI
 * brains (never commit it — it names your local programs):
 *
 *   { "brains": { "claude-code": { "command": "claude",
 *       "args": ["-p", "{prompt}"], "cwd": "/path/to/work" } } }
 *
 * Without a config file only the demo brain runs, which spends no quota.
 * 在你訂閱登入的那台電腦執行 quarterd，遠端辦公室就能借用本機訂閱，
 * 登入資訊不會離開這台電腦。
 */
interface QuarterdConfigFile {
  brains?: Record<string, { command: string; args?: string[]; cwd?: string; timeoutMs?: number }>;
  allowOutward?: boolean;
}

function main(): void {
  const url = process.env.AQ_QUARTERD_URL;
  const token = process.env.AQ_QUARTERD_TOKEN;
  if (!url || !token) {
    console.error(
      'quarterd needs AQ_QUARTERD_URL (your office address, wss://…) and ' +
        'AQ_QUARTERD_TOKEN (the pairing token your office issued). ' +
        '需要辦公室網址和配對 token，請到辦公室設定取得。',
    );
    process.exit(2);
  }
  if (!url.startsWith('wss://') && !/^ws:\/\/(127\.0\.0\.1|localhost)(:|\/|$)/.test(url)) {
    console.error(
      'quarterd refuses plain ws:// beyond this computer: the token and task ' +
        'text would travel unencrypted. Use wss://. 遠端連線請用 wss:// 加密。',
    );
    process.exit(2);
  }

  const brains: Record<string, BrainExecutor> = { demo: mockBrain };
  let allowOutward = false;
  const configPath = process.env.AQ_QUARTERD_CONFIG;
  if (configPath) {
    const cfg = JSON.parse(readFileSync(configPath, 'utf8')) as QuarterdConfigFile;
    allowOutward = cfg.allowOutward === true;
    for (const [id, b] of Object.entries(cfg.brains ?? {})) {
      brains[id] = cliBrain(
        { command: b.command, args: b.args ?? ['{prompt}'], timeoutMs: b.timeoutMs ?? 600_000 },
        b.cwd ?? process.cwd(),
      );
    }
  }

  const client = new QuarterdClient({
    url,
    token,
    hostId: process.env.AQ_QUARTERD_HOST_ID ?? hostname(),
    brains,
    allowOutward,
  });
  client.start();
  const shutdown = () => {
    client.stop();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main();
