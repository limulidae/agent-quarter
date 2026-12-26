/**
 * quarterd wire protocol v1.
 *
 * quarterd runs on the host computer (where the AI subscription CLIs are
 * signed in) and dials OUT to the remote Agent Quarter server, the same
 * shape as cloudflared: no inbound port is opened on the host, and the
 * subscription logins never leave the host. The remote side can only ask
 * quarterd to run a task on a brain the host registered locally.
 *
 * Transport is one WebSocket. The first message from quarterd is `hello`
 * carrying the pairing token; the server must close the socket without
 * dispatching anything if the token is wrong. Use wss:// for anything
 * beyond localhost so the token and task text are encrypted in transit.
 */
export const QUARTERD_PROTOCOL_VERSION = 1;

export interface QuarterdHello {
  type: 'hello';
  protocolVersion: number;
  hostId: string;
  /** Pairing token issued by the remote server. Never logged. */
  token: string;
  /**
   * Deployment mode the host owner chose. quarterd only ever dials
   * out in `remote` mode (owner registered this server); local-only
   * hosts never connect at all. See quarterd/deployment.ts.
   */
  mode: 'remote';
  /** Brain ids this host is willing to run. Anything else is refused. */
  brains: string[];
}

export interface QuarterdHeartbeat {
  type: 'heartbeat';
  hostId: string;
  at: string;
  running: number;
}

export interface QuarterdTask {
  type: 'task';
  taskId: string;
  /** Must match a brain id from the hello allowlist. */
  brain: string;
  prompt: string;
  model?: string;
  /**
   * True when executing would act on the outside world (send, post, merge…).
   * quarterd refuses these unless the host policy explicitly allows them
   * AND the message carries a boss-side approvalId. The remote side can
   * never approve its own outward action through quarterd.
   */
  outward?: boolean;
  approvalId?: string;
}

export interface QuarterdResult {
  type: 'result';
  taskId: string;
  ok: boolean;
  output: string;
  error: string | null;
}

export type QuarterdInbound = QuarterdTask;
export type QuarterdOutbound = QuarterdHello | QuarterdHeartbeat | QuarterdResult;

const MAX_PROMPT_CHARS = 200_000;

/** Validate an untrusted inbound message. Returns null when malformed. */
export function parseQuarterdTask(raw: unknown): QuarterdTask | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const m = raw as Record<string, unknown>;
  if (m.type !== 'task') return null;
  if (typeof m.taskId !== 'string' || m.taskId.length === 0 || m.taskId.length > 200) return null;
  if (typeof m.brain !== 'string' || m.brain.length === 0 || m.brain.length > 200) return null;
  if (typeof m.prompt !== 'string' || m.prompt.length === 0 || m.prompt.length > MAX_PROMPT_CHARS)
    return null;
  if (m.model !== undefined && (typeof m.model !== 'string' || m.model.length > 200)) return null;
  if (m.outward !== undefined && typeof m.outward !== 'boolean') return null;
  if (m.approvalId !== undefined && (typeof m.approvalId !== 'string' || m.approvalId.length > 200))
    return null;
  return {
    type: 'task',
    taskId: m.taskId,
    brain: m.brain,
    prompt: m.prompt,
    ...(typeof m.model === 'string' ? { model: m.model } : {}),
    ...(m.outward === true ? { outward: true } : {}),
    ...(typeof m.approvalId === 'string' ? { approvalId: m.approvalId } : {}),
  };
}
