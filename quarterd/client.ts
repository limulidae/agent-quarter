import { runCli } from '../server/adapters.js';
import type { AdapterCommand } from '../server/config.js';
import {
  parseQuarterdTask,
  QUARTERD_PROTOCOL_VERSION,
  type QuarterdResult,
  type QuarterdTask,
} from './protocol.js';

/** Runs one task on a locally registered brain. */
export type BrainExecutor = (
  task: QuarterdTask,
) => Promise<{ ok: boolean; output: string; error: string | null }>;

/** Demo brain: proves the tunnel works, spends no quota, labeled as demo. */
export const mockBrain: BrainExecutor = async (task) => ({
  ok: true,
  output: `[quarterd demo brain] Received task for brain "${task.brain}": ${task.prompt.slice(0, 200)}`,
  error: null,
});

/**
 * Brain backed by a locally signed-in subscription CLI. Reuses the office's
 * own CLI runner: bounded timeout, kill path, secret-stripped environment.
 * The login stays on this computer; only the prompt and result cross the tunnel.
 */
export function cliBrain(template: AdapterCommand, cwd: string): BrainExecutor {
  return async (task) => {
    const r = await runCli(template, {
      prompt: task.prompt,
      model: task.model ?? '',
      cwd,
      employee: 'quarterd',
    });
    return { ok: r.ok, output: r.output, error: r.error };
  };
}

export interface QuarterdOptions {
  /** Remote server WebSocket URL, e.g. wss://office.example.com/quarterd */
  url: string;
  /** Pairing token issued by the remote server. */
  token: string;
  hostId: string;
  /** Allowlist: only these brains can ever run on this host. */
  brains: Record<string, BrainExecutor>;
  /**
   * Host policy for outward actions. Default false: quarterd refuses any
   * task flagged outward, so a compromised remote server cannot send/post
   * as the boss. Even when true, the task must carry a boss-side approvalId.
   */
  allowOutward?: boolean;
  heartbeatMs?: number;
  reconnectBaseMs?: number;
  reconnectMaxMs?: number;
  log?: (line: string) => void;
}

export type QuarterdState = 'connecting' | 'online' | 'offline' | 'stopped';

/**
 * Outbound tunnel client. Dials the remote server, authenticates with the
 * pairing token in the hello message, heartbeats, executes allowlisted
 * tasks, and reconnects with exponential backoff when the connection drops
 * (host asleep, network change, server restart). While offline the remote
 * side must show this host honestly as offline and fall back to API-key
 * brains or queue — never pretend the subscriptions are reachable.
 */
export class QuarterdClient {
  state: QuarterdState = 'offline';
  private socket: WebSocket | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private attempt = 0;
  private running = 0;
  private stopped = false;

  constructor(private opts: QuarterdOptions) {}

  private log(line: string): void {
    (this.opts.log ?? console.log)(line);
  }

  start(): void {
    this.stopped = false;
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    this.state = 'stopped';
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.socket?.close();
    this.socket = null;
  }

  private connect(): void {
    if (this.stopped) return;
    this.state = 'connecting';
    let socket: WebSocket;
    try {
      socket = new WebSocket(this.opts.url);
    } catch (err) {
      this.log(`quarterd: cannot dial ${this.opts.url}: ${String(err)}`);
      this.scheduleReconnect();
      return;
    }
    this.socket = socket;
    socket.addEventListener('open', () => {
      this.attempt = 0;
      this.state = 'online';
      socket.send(
        JSON.stringify({
          type: 'hello',
          protocolVersion: QUARTERD_PROTOCOL_VERSION,
          hostId: this.opts.hostId,
          token: this.opts.token,
          brains: Object.keys(this.opts.brains),
        }),
      );
      this.log(
        `quarterd: connected to ${this.opts.url} as ${this.opts.hostId} ` +
          `(brains: ${Object.keys(this.opts.brains).join(', ') || 'none'}). ` +
          'Your AI subscriptions stay signed in on this computer.',
      );
      const every = this.opts.heartbeatMs ?? 15_000;
      this.heartbeatTimer = setInterval(() => {
        if (socket.readyState === WebSocket.OPEN) {
          socket.send(
            JSON.stringify({
              type: 'heartbeat',
              hostId: this.opts.hostId,
              at: new Date().toISOString(),
              running: this.running,
            }),
          );
        }
      }, every);
    });
    socket.addEventListener('message', (event) => {
      void this.onMessage(String(event.data));
    });
    const onDown = () => {
      if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
      if (this.socket === socket) this.socket = null;
      if (!this.stopped) {
        this.state = 'offline';
        this.scheduleReconnect();
      }
    };
    socket.addEventListener('close', onDown);
    socket.addEventListener('error', () => socket.close());
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;
    const base = this.opts.reconnectBaseMs ?? 1_000;
    const max = this.opts.reconnectMaxMs ?? 60_000;
    const delay = Math.min(max, base * 2 ** this.attempt);
    this.attempt += 1;
    this.log(`quarterd: offline, retrying in ${Math.round(delay / 1000)}s. 本機離線，稍後自動重連。`);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  private send(result: QuarterdResult): void {
    if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify(result));
  }

  private async onMessage(raw: string): Promise<void> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }
    const task = parseQuarterdTask(parsed);
    if (!task) return;
    const refuse = (error: string) =>
      this.send({ type: 'result', taskId: task.taskId, ok: false, output: '', error });

    const executor = this.opts.brains[task.brain];
    if (!executor) {
      refuse(
        `Brain "${task.brain}" is not registered on this host. ` +
          'quarterd only runs brains the host owner allowlisted locally.',
      );
      return;
    }
    if (task.outward && (!this.opts.allowOutward || !task.approvalId)) {
      refuse(
        'Outward actions are refused by this host: they need the boss approval ' +
          'recorded on the office side plus host policy allowing them. ' +
          'The remote server cannot approve its own outward action.',
      );
      return;
    }
    this.running += 1;
    try {
      const r = await executor(task);
      this.send({ type: 'result', taskId: task.taskId, ok: r.ok, output: r.output, error: r.error });
    } catch (err) {
      refuse(`Brain "${task.brain}" failed on the host: ${String(err)}`);
    } finally {
      this.running -= 1;
    }
  }
}
