import type { Department, Employee, Task } from './types.js';

/**
 * Walk-inside mode + live desk-monitor content, as pure logic so the
 * masking and bounds rules are unit-testable without a browser.
 *
 * A monitor is a shoulder-surfing surface: it shows WHAT phase an
 * employee is in and (for ordinary work) the task title, but never
 * prompt text, and for confidential work not even the title. The
 * boss-only detail card is the place for specifics.
 */

export type ScreenKind = 'idle' | 'working' | 'waiting' | 'error' | 'confidential';

export interface ScreenContent {
  kind: ScreenKind;
  /** Big line on the monitor. Never prompt text; masked when confidential. */
  headline: string;
  /** Phase + brain line, e.g. "Drafting · Claude Code". */
  subline: string;
  /** True when the typing/shimmer animation should run. */
  animated: boolean;
}

export type WalkLocale = 'en' | 'zh-TW';

const TEXT = {
  en: {
    idle: 'Available',
    idleSub: 'Waiting for work',
    confidential: 'Confidential work',
    confidentialSub: 'Details hidden on screen',
    waiting: 'Waiting for boss',
    waitingSub: 'Draft ready for approval',
    error: 'Needs attention',
    queued: 'Queued',
    drafting: 'Drafting',
    executing: 'Working',
    verifying: 'Needs verification',
    working: 'Working',
  },
  'zh-TW': {
    idle: '待命中',
    idleSub: '等老闆派工作',
    confidential: '機密工作中',
    confidentialSub: '螢幕不顯示細節',
    waiting: '等老闆核准',
    waitingSub: '草稿好了，等你看',
    error: '需要處理',
    queued: '排隊中',
    drafting: '寫草稿中',
    executing: '執行中',
    verifying: '待確認',
    working: '工作中',
  },
} as const;

/** Human phase for a task, shared by monitor, detail card and tests. */
export function taskPhaseText(task: Task, locale: WalkLocale): string {
  const t = TEXT[locale];
  switch (task.status) {
    case 'queued':
      return t.queued;
    case 'awaiting_approval':
      return t.waiting;
    case 'needs_verification':
      return t.verifying;
    case 'running':
      return task.phase === 'draft' ? t.drafting : t.executing;
    default:
      return t.working;
  }
}

export function isConfidentialWork(task: Task | undefined, department: Department | undefined): boolean {
  return Boolean(task && (task.confidential || department?.confidentialOnlyInternal));
}

export function deriveScreenContent(input: {
  employee: Pick<Employee, 'status' | 'name'>;
  task?: Task;
  department?: Department;
  brainName?: string;
  locale: WalkLocale;
}): ScreenContent {
  const t = TEXT[input.locale];
  const { employee, task } = input;
  const active =
    task &&
    (task.status === 'running' ||
      task.status === 'queued' ||
      task.status === 'awaiting_approval' ||
      task.status === 'needs_verification')
      ? task
      : undefined;

  if (active && isConfidentialWork(active, input.department)) {
    return {
      kind: 'confidential',
      headline: t.confidential,
      subline: `${taskPhaseText(active, input.locale)} · ${t.confidentialSub}`,
      animated: active.status === 'running',
    };
  }
  if (active?.status === 'awaiting_approval' || employee.status === 'waiting') {
    return {
      kind: 'waiting',
      headline: t.waiting,
      subline: active ? `${t.waitingSub}${input.brainName ? ` · ${input.brainName}` : ''}` : t.waitingSub,
      animated: false,
    };
  }
  if (active) {
    return {
      kind: 'working',
      headline: active.title,
      subline: `${taskPhaseText(active, input.locale)}${input.brainName ? ` · ${input.brainName}` : ''}`,
      animated: active.status === 'running',
    };
  }
  if (employee.status === 'error') {
    return { kind: 'error', headline: t.error, subline: employee.name, animated: false };
  }
  if (employee.status === 'working') {
    return {
      kind: 'working',
      headline: t.working,
      subline: input.brainName ?? employee.name,
      animated: true,
    };
  }
  return { kind: 'idle', headline: t.idle, subline: t.idleSub, animated: false };
}

/* ------------------------------------------------------------------ */
/* Walk bounds + movement                                              */
/* ------------------------------------------------------------------ */

/** Interior walkable rectangle of one floor slab (16.6 × 10.6). */
export const WALK_BOUNDS = { minX: -7.7, maxX: 7.7, minZ: -4.55, maxZ: 4.85 } as const;
export const WALK_EYE_HEIGHT = 1.62;
export const WALK_SPEED = 3.1; // units/sec, brisk office pace
export const WALK_FAST_SPEED = 5.2;

export function clampWalkPosition(x: number, z: number): { x: number; z: number } {
  return {
    x: Math.min(WALK_BOUNDS.maxX, Math.max(WALK_BOUNDS.minX, x)),
    z: Math.min(WALK_BOUNDS.maxZ, Math.max(WALK_BOUNDS.minZ, z)),
  };
}

/**
 * One movement step. yaw=0 faces -Z (into the office from the front);
 * forward/strafe are -1..1. Diagonal input is normalised so it is
 * not faster than straight walking.
 */
export function walkStep(
  pos: { x: number; z: number },
  yaw: number,
  forward: number,
  strafe: number,
  dtSeconds: number,
  fast = false,
): { x: number; z: number } {
  const len = Math.hypot(forward, strafe);
  if (len === 0 || dtSeconds <= 0) return clampWalkPosition(pos.x, pos.z);
  const f = forward / Math.max(1, len);
  const s = strafe / Math.max(1, len);
  const speed = (fast ? WALK_FAST_SPEED : WALK_SPEED) * Math.min(dtSeconds, 0.25);
  // Forward vector for yaw (0 = -Z); right vector is forward rotated -90°.
  const fx = -Math.sin(yaw);
  const fz = -Math.cos(yaw);
  const rx = Math.cos(yaw);
  const rz = -Math.sin(yaw);
  return clampWalkPosition(pos.x + (fx * f + rx * s) * speed, pos.z + (fz * f + rz * s) * speed);
}

export interface SeatPoint {
  id: string;
  x: number;
  z: number;
  /** Collision radius in world units (scaled by department size). */
  radius?: number;
}

/** Nearest employee seat within reach, for the "press E" prompt. */
export function nearestSeat(
  pos: { x: number; z: number },
  seats: SeatPoint[],
  reach = 2.6,
): SeatPoint | null {
  let best: SeatPoint | null = null;
  let bestDist = reach;
  for (const seat of seats) {
    const dist = Math.hypot(seat.x - pos.x, seat.z - pos.z);
    if (dist < bestDist) {
      best = seat;
      bestDist = dist;
    }
  }
  return best;
}

/** Push the walker out of seat circles so they cannot stand inside a desk. */
export function resolveSeatCollision(
  pos: { x: number; z: number },
  seats: Array<{ x: number; z: number; radius?: number }>,
  radius = 0.85,
): { x: number; z: number } {
  let { x, z } = pos;
  for (const seat of seats) {
    // #105: seats are world positions; radius scales with the pod.
    const r = seat.radius ?? radius;
    const dx = x - seat.x;
    const dz = z - seat.z;
    const dist = Math.hypot(dx, dz);
    if (dist >= r) continue;
    if (dist < 1e-6) {
      z = seat.z + r;
    } else {
      x = seat.x + (dx / dist) * r;
      z = seat.z + (dz / dist) * r;
    }
  }
  return clampWalkPosition(x, z);
}
