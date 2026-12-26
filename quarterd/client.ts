import { runCli } from '../server/adapters.js';
import type { AdapterCommand } from '../server/config.js';
import {
  parseQuarterdTask,
  QUARTERD_PROTOCOL_VERSION,
  type QuarterdResult,
  type QuarterdTask,
} from './protocol.js';
import type { QuarterdMode, QuarterdRegistration } from './deployment.js';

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
  /**
   * Deployment mode — who may use this computer's AI agents.
   * Default `local-only`: no outbound connection is attempted and
   * remote tasks are refused, whatever url/token say. `remote` only
   * after the owner explicitly registers a named server (pairing
   * code). See quarterd/deployment.ts.
   */
  mode?: QuarterdMode;
  /** The one registered remote server (remote mode only). */
  registration?: QuarterdRegistration | null;
  hostId: string;
  /** Allowlist: only these brains can ever run on this host. */
  brains: Record<string, BrainExecutor>;
  /**
   * Host policy for outward actions. Default false: quarterd refuses any
   * task flagged outward, so a compromised remote server cannot send/post
   * as the boss. Even when true, the task must carry a boss-side approvalId.
   */
  allowOutward?: boolean;
  /** Audit sink: mode changes and remote dispatches (never prompts). */
  onAudit?: (action: string, detail: string) => void;
  heartbeatMs?: number;
  reconnectBaseMs?: number;
  reconnectMaxMs?: number;
  log?: (line: string) => void;
}

export type QuarterdState = 'local-only' | 'connecting' | 'online' | 'offline' | 'stopped';

/**
 * Outbound tunnel client. Dials the remote server, authenticates with the
 * pairing token in the hello message, heartbeats, executes allowlisted
 * tasks, and reconnects with exponential backoff when the connection drops
 * (host asleep, network change, server restart). While offline the remote
 * side must show this host honestly as offline and fall back to API-key
 * brains or queue — never pretend the subscriptions are reachable.
 */
export class QuarterdClient {
  state: QuarterdState = 'local-only';
  /** Current deployment mode. Starts local-only unless told otherwise. */
  mode: QuarterdMode;
  private registration: QuarterdRegistration | null;
  /** Bumped on every mode switch so stale sockets/results die quietly. */
  private generation = 0;
  private socket: WebSocket | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private attempt = 0;
  private running = 0;
  private stopped = false;

  constructor(private opts: QuarterdOptions) {
    this.mode = opts.mode ?? 'local-only';
    this.registration = this.mode === 'remote' ? (opts.registration ?? null) : null;
    if (this.mode === 'remote' && !this.registration) this.mode = 'local-only';
    this.state = this.mode === 'remote' ? 'offline' : 'local-only';
  }

  /** The registered server's public face (never the token), or null. */
  get server(): { name: string; url: string } | null {
    return this.registration ? { name: this.registration.serverName, url: this.registration.url } : null;
  }

  private audit(action: string, detail: string): void {
    try {
      this.opts.onAudit?.(action, detail);
    } catch {
      /* audit must never break dispatch */
    }
  }

  private log(line: string): void {
    (this.opts.log ?? console.log)(line);
  }

  start(): void {
    this.stopped = false;
    if (this.mode !== 'remote' || !this.registration) {
      // Local-only is a real deployment, not an error: the agents
      // serve this computer's office and quarterd dials nothing.
      this.state = 'local-only';
      this.log(
        "quarterd: local-only mode — this computer's AI agents serve only the office " +
          'on this computer. No outbound connection. 本機專用模式，不對外連線。',
      );
      return;
    }
    this.connect();
  }

  /**
   * Owner explicitly registers this host to one named remote server.
   * Replaces any previous registration; the old tunnel dies first.
   */
  registerRemote(registration: QuarterdRegistration): void {
    this.teardownSocket();
    this.generation += 1;
    this.mode = 'remote';
    this.registration = registration;
    this.stopped = false;
    this.attempt = 0;
    this.audit(
      'quarterd.registered',
      `This computer's AI agents were registered to remote server "${registration.serverName}" (${registration.url}); only that server may now dispatch to allowlisted brains`,
    );
    this.connect();
  }

  /**
   * Switch back to local-only: kill the tunnel, erase the stored
   * token from memory, and refuse every further remote task. This is
   * the owner's revoke — instant, no server cooperation needed.
   */
  switchToLocalOnly(): void {
    const previous = this.registration;
    this.teardownSocket();
    this.generation += 1;
    this.mode = 'local-only';
    this.registration = null;
    this.state = 'local-only';
    if (previous) {
      this.audit(
        'quarterd.local-only',
        `Remote server "${previous.serverName}" was disconnected; this computer's AI agents are local-only again and remote tasks are refused`,
      );
    }
  }

  stop(): void {
    this.stopped = true;
    this.state = 'stopped';
    this.teardownSocket();
  }

  private teardownSocket(): void {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.heartbeatTimer = null;
    this.reconnectTimer = null;
    const socket = this.socket;
    this.socket = null;
    try {
      socket?.close();
    } catch {
      /* already gone */
    }
  }

  private connect(): void {
    if (this.stopped || this.mode !== 'remote' || !this.registration) return;
    const registration = this.registration;
    const generation = this.generation;
    this.state = 'connecting';
    let socket: WebSocket;
    try {
      socket = new WebSocket(registration.url);
    } catch (err) {
      this.log(`quarterd: cannot dial ${registration.url}: ${String(err)}`);
      this.scheduleReconnect();
      return;
    }
    this.socket = socket;
    socket.addEventListener('open', () => {
      if (generation !== this.generation || this.socket !== socket) {
        socket.close();
        return;
      }
      this.attempt = 0;
      this.state = 'online';
      socket.send(
        JSON.stringify({
          type: 'hello',
          protocolVersion: QUARTERD_PROTOCOL_VERSION,
          hostId: this.opts.hostId,
          token: registration.token,
          mode: 'remote',
          brains: Object.keys(this.opts.brains),
        }),
      );
      this.log(
        `quarterd: connected to ${registration.serverName} (${registration.url}) as ${this.opts.hostId} ` +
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
      if (generation !== this.generation || this.socket !== socket) return;
      void this.onMessage(String(event.data));
    });
    const onDown = () => {
      if (generation !== this.generation) return;
      if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
      if (this.socket === socket) this.socket = null;
      if (!this.stopped && this.mode === 'remote') {
        this.state = 'offline';
        this.scheduleReconnect();
      }
    };
    socket.addEventListener('close', onDown);
    socket.addEventListener('error', () => socket.close());
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.mode !== 'remote' || this.reconnectTimer) return;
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
    const generation = this.generation;
    const result = await this.handleRemoteTask(task);
    // Mode switched while the brain ran: the registration that asked
    // for this result no longer exists, so nothing is sent back.
    if (generation === this.generation) this.send(result);
  }

  /**
   * The who-can-use gate, enforced in quarterd itself. A remote task
   * is executed only when the owner has registered this host to a
   * remote server AND the brain is allowlisted here AND outward work
   * carries boss approval plus host policy. Local-only refuses
   * everything, however the task arrived.
   */
  async handleRemoteTask(task: QuarterdTask): Promise<QuarterdResult> {
    const refuse = (error: string): QuarterdResult => {
      this.audit(
        'quarterd.task-refused',
        `Remote task ${task.taskId} for brain "${task.brain}" refused: ${error}`,
      );
      return { type: 'result', taskId: task.taskId, ok: false, output: '', error };
    };
    if (this.mode !== 'remote' || !this.registration) {
      return refuse(
        'This computer is in local-only mode: its AI agents serve only the office ' +
          'on this computer. The owner must explicitly register a remote server before ' +
          'any remote task can run.',
      );
    }
    const executor = this.opts.brains[task.brain];
    if (!executor) {
      return refuse(
        `Brain "${task.brain}" is not registered on this host. ` +
          'quarterd only runs brains the host owner allowlisted locally.',
      );
    }
    if (task.outward && (!this.opts.allowOutward || !task.approvalId)) {
      return refuse(
        'Outward actions are refused by this host: they need the boss approval ' +
          'recorded on the office side plus host policy allowing them. ' +
          'The remote server cannot approve its own outward action.',
      );
    }
    this.audit(
      'quarterd.task',
      `Remote server "${this.registration.serverName}" dispatched task ${task.taskId} to brain "${task.brain}"${task.outward ? ' (outward, boss-approved)' : ''}`,
    );
    this.running += 1;
    try {
      const r = await executor(task);
      return { type: 'result', taskId: task.taskId, ok: r.ok, output: r.output, error: r.error };
    } catch (err) {
      const error = `Brain "${task.brain}" failed on the host: ${String(err)}`;
      this.audit(
        'quarterd.task-failed',
        `Remote task ${task.taskId} for brain "${task.brain}" failed on the host`,
      );
      return { type: 'result', taskId: task.taskId, ok: false, output: '', error };
    } finally {
      this.running -= 1;
    }
  }
}
