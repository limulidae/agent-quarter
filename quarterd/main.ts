import { readFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { cliBrain, mockBrain, QuarterdClient, type BrainExecutor } from './client.js';
import {
  PAIRING_CODE_ERRORS,
  parsePairingCode,
  sanitizeServerName,
  validateRemoteUrl,
  type QuarterdRegistration,
} from './deployment.js';

/**
 * quarterd — the gatekeeper deciding WHO may use this computer's AI
 * agents. Two deployments, owner's choice:
 *
 * Local-only (default): agents serve only the office on this
 * computer. quarterd dials nothing; running it with no registration
 * just says so and exits.
 *
 *   npm run quarterd
 *
 * Remote server: the owner registers this host to ONE named server
 * with the pairing code that server issued (address + token inside):
 *
 *   AQ_QUARTERD_PAIRING=<pairing code> npm run quarterd
 *
 * (AQ_QUARTERD_URL + AQ_QUARTERD_TOKEN still work as the explicit
 * form of the same registration.) Only that server may dispatch, and
 * only to brains allowlisted here. Most owners never run this by
 * hand: the office's "Who can use this computer's AI?" setting does
 * the same registration and can disconnect instantly.
 *
 * Optional AQ_QUARTERD_CONFIG points at a JSON file registering local
 * CLI brains (never commit it — it names your local programs):
 *
 *   { "brains": { "claude-code": { "command": "claude",
 *       "args": ["-p", "{prompt}"], "cwd": "/path/to/work" } } }
 *
 * Without a config file only the demo brain runs, which spends no
 * quota. 本機專用是預設：不對外連線。要讓遠端 server 用這台電腦的
 * AI，主人必須明確註冊（貼配對碼），隨時可切回本機專用。
 */
interface QuarterdConfigFile {
  brains?: Record<string, { command: string; args?: string[]; cwd?: string; timeoutMs?: number }>;
  allowOutward?: boolean;
}

function registrationFromEnv(): QuarterdRegistration | null {
  const pairing = process.env.AQ_QUARTERD_PAIRING;
  if (pairing) {
    const parsed = parsePairingCode(pairing);
    if (!parsed.ok) {
      console.error(`quarterd: ${PAIRING_CODE_ERRORS[parsed.error]}`);
      process.exit(2);
    }
    return parsed.registration;
  }
  const url = process.env.AQ_QUARTERD_URL;
  const token = process.env.AQ_QUARTERD_TOKEN;
  if (!url && !token) return null;
  if (!url || !token) {
    console.error(
      'quarterd: registering a remote server needs both AQ_QUARTERD_URL and ' +
        'AQ_QUARTERD_TOKEN, or one AQ_QUARTERD_PAIRING code. ' +
        '註冊遠端 server 需要網址加 token，或一組配對碼。',
    );
    process.exit(2);
  }
  const checked = validateRemoteUrl(url);
  if (!checked.ok) {
    console.error(`quarterd: ${PAIRING_CODE_ERRORS[checked.error]}`);
    process.exit(2);
  }
  return {
    serverName: sanitizeServerName(process.env.AQ_QUARTERD_SERVER_NAME, checked.url),
    url: checked.url,
    token,
  };
}

function main(): void {
  // Explicit local-only wins over any stray registration in the env:
  // the owner said nobody remote may use these agents.
  const registration = process.env.AQ_QUARTERD_MODE === 'local-only' ? null : registrationFromEnv();
  if (!registration) {
    console.log(
      "quarterd: local-only mode (the default). This computer's AI agents serve " +
        'only the office on this computer; no outbound connection was made. ' +
        'To let a remote server use them, register it in the office under ' +
        '"Who can use this computer\'s AI?", or run with AQ_QUARTERD_PAIRING=<code>. ' +
        '本機專用模式（預設）：不對外連線。',
    );
    return;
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
    mode: 'remote',
    registration,
    hostId: process.env.AQ_QUARTERD_HOST_ID ?? hostname(),
    brains,
    allowOutward,
    onAudit: (action, detail) => console.log(`quarterd audit ${action}: ${detail}`),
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
