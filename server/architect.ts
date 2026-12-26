import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Department, Employee, OfficeState, Routine } from '../shared/types.js';
import { isActiveTask } from '../shared/types.js';
import {
  MAX_SAVED_PRESETS,
  THEME_PRESETS,
  themeFromState,
  validateTheme,
  type OfficeTheme,
} from '../shared/theme.js';
import { cronHasNextRun, isValidCron } from '../shared/schedule.js';
import {
  deleteDepartmentCascade,
  moveEmployeeToDepartment,
  pinRoutinesConfidential,
  validateReportingLines,
} from './org.js';
import { modelNameError, moveEmployeeToBrain } from './routing.js';
import { parseBody, type BodySpec } from './validate.js';
import { MAX_DEPARTMENTS, MAX_EMPLOYEES, MAX_ROUTINES } from './import.js';
import { newId } from './dispatch.js';
import type { Store } from './store.js';

/**
 * AI architect: the boss talks, the AI proposes, the boss approves.
 *
 * The model never writes state. It returns a structured plan (JSON ops)
 * which this module validates field-by-field with the same strictness
 * as the live routes and the backup importer, simulates on a clone to
 * build the preview diff, and only applies — transactionally, with a
 * backup and an undo snapshot — after the boss taps Approve in chat.
 *
 * Hard boundaries, enforced here rather than by prompt wording:
 * - No op can set internal/confidential trust marks, touch API keys or
 *   endpoints, connect/disconnect services, approve tasks, or grant
 *   permissions. Those fields are not in any op spec, so a plan that
 *   carries them is refused as an unknown field.
 * - Routine outward/confidential flags can be raised by a plan, never
 *   lowered: turning an outward routine into a silent one, or a
 *   confidential routine into an external one, stays a manual edit.
 * - Deletes name their cascade in the preview and reuse the same
 *   cascade code as the manual UI (running work blocks, queued work
 *   is cancelled visibly, reports move up, routines are disabled).
 * - A plan is bound to a fingerprint of the company it was made
 *   against; if the company changed since the preview, apply refuses
 *   and asks for a fresh plan instead of guessing.
 */

export const MAX_PLAN_OPS = 40;
export const MAX_CHAT_MESSAGE_CHARS = 2000;

export type PlanGroup = 'org' | 'people' | 'routines' | 'office' | 'tasks';

export interface PreviewConsequence {
  code:
    | 'deleted-employees'
    | 'cancelled-tasks'
    | 'moved-tasks'
    | 'disabled-routines'
    | 'reassigned-reports'
    | 'reports-move-up'
    | 'kept-confidential';
  names: string[];
}

export interface PreviewOp {
  index: number;
  group: PlanGroup;
  kind: string;
  /** Resolved display names/values the client drops into its localized template. */
  params: Record<string, string>;
  consequences: PreviewConsequence[];
  warning?:
    'delete' | 'brain-change' | 'routine-enabled' | 'outward' | 'confidential' | 'dispatch' | 'model-missing';
}

export interface ArchitectPlan {
  id: string;
  request: string;
  brainId: string;
  brainName: string;
  ops: Record<string, unknown>[];
  preview: PreviewOp[];
  fingerprint: string;
  createdAt: string;
}

const HEX = /^#[0-9a-fA-F]{6}$/;
const REF = /^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/;

const str = (max: number, nonEmpty = false) => ({ kind: 'string' as const, max, nonEmpty });
const nstr = (max: number) => ({ kind: 'nullableString' as const, max });
const bool = { kind: 'boolean' as const };

/** Op specs: exactly the fields a plan may carry, nothing else. */
const OP_SPECS: Record<string, { spec: BodySpec; required: string[]; group: PlanGroup }> = {
  create_department: {
    group: 'org',
    required: ['ref', 'name'],
    spec: {
      ref: str(40, true),
      name: str(200, true),
      floor: { kind: 'floor' },
      color: str(32),
      description: str(2000),
    },
  },
  update_department: {
    group: 'org',
    required: ['id'],
    spec: {
      id: str(100, true),
      name: str(200, true),
      floor: { kind: 'floor' },
      color: str(32),
      description: str(2000),
    },
  },
  delete_department: { group: 'org', required: ['id'], spec: { id: str(100, true) } },
  create_employee: {
    group: 'people',
    required: ['ref', 'name', 'departmentId'],
    spec: {
      ref: str(40, true),
      name: str(200, true),
      title: str(200),
      departmentId: str(100, true),
      managerId: nstr(100),
      brainId: str(100, true),
      modelName: nstr(200),
      instructions: str(4000),
      isLead: bool,
      color: str(32),
    },
  },
  update_employee: {
    group: 'people',
    required: ['id'],
    spec: {
      id: str(100, true),
      name: str(200, true),
      title: str(200),
      departmentId: str(100, true),
      managerId: nstr(100),
      brainId: str(100, true),
      modelName: nstr(200),
      instructions: str(4000),
      isLead: bool,
      color: str(32),
    },
  },
  delete_employee: { group: 'people', required: ['id'], spec: { id: str(100, true) } },
  create_routine: {
    group: 'routines',
    required: ['ref', 'name', 'cron', 'employeeId', 'prompt'],
    spec: {
      ref: str(40, true),
      name: str(200, true),
      cron: str(100, true),
      employeeId: str(100, true),
      title: str(500),
      prompt: str(20000, true),
      outward: bool,
      confidential: bool,
      enabled: bool,
    },
  },
  update_routine: {
    group: 'routines',
    required: ['id'],
    spec: {
      id: str(100, true),
      name: str(200, true),
      cron: str(100, true),
      employeeId: str(100, true),
      title: str(500),
      prompt: str(20000),
      outward: bool,
      confidential: bool,
      enabled: bool,
    },
  },
  delete_routine: { group: 'routines', required: ['id'], spec: { id: str(100, true) } },
  set_theme: { group: 'office', required: [], spec: { presetId: str(60, true) } },
  save_theme_preset: { group: 'office', required: ['name'], spec: { name: str(60, true) } },
  set_company_name: { group: 'office', required: ['name'], spec: { name: str(200, true) } },
  dispatch_task: {
    group: 'tasks',
    required: ['employeeId', 'title', 'prompt'],
    spec: {
      employeeId: str(100, true),
      title: str(500, true),
      prompt: str(20000, true),
      outward: bool,
      confidential: bool,
      flowEmployeeIds: { kind: 'idList' as const },
    },
  },
  cancel_task: { group: 'tasks', required: ['taskId'], spec: { taskId: str(100, true) } },
};

export const PLAN_OP_KINDS = Object.keys(OP_SPECS);

/** Fingerprint of everything a plan can touch (not task history/audit). */
export function companyFingerprint(state: OfficeState): string {
  // Tasks are deliberately excluded (#87): work starting/finishing
  // while the boss reads a preview must not stale the whole plan.
  // applyPlan re-simulates against current state, which re-checks
  // deletes/cancels against whatever work is active then.
  const slice = {
    companyName: state.companyName ?? '',
    defaultModelId: state.defaultModelId ?? '',
    theme: themeFromState(state.theme),
    themePresets: state.themePresets ?? [],
    departments: state.departments,
    employees: state.employees.map(({ status, currentTaskId, ...rest }) => rest),
    routines: state.routines.map(
      ({
        lastRunAt,
        lastRunMinute,
        missedCount,
        lastMissedAt,
        skippedCount,
        lastSkippedAt,
        lastSkipReason,
        lastSkipError,
        ...rest
      }) => rest,
    ),
    models: state.models.map((m) => ({ id: m.id, name: m.name, adapter: m.adapter, model: m.model })),
  };
  return createHash('sha256').update(JSON.stringify(slice)).digest('hex');
}

/**
 * Company summary for the planning prompt: names, structure, brains and
 * schedules — never keys, endpoints, env names, workspaces, or task text.
 */
export function companySummary(state: OfficeState): string {
  const brainName = (id: string) => state.models.find((m) => m.id === id)?.name ?? id;
  const summary = {
    companyName: state.companyName ?? 'Agent Quarter',
    defaultBrainId: state.defaultModelId ?? 'mock',
    brains: state.models.map((m) => ({ id: m.id, name: m.name, adapter: m.adapter, model: m.model })),
    departments: state.departments.map((d) => ({
      id: d.id,
      name: d.name,
      floor: d.floor,
      // A confidential department's description can itself be the
      // secret ("Project X acquisition"); it stays on this computer.
      description: d.confidentialOnlyInternal ? '[redacted: confidential]' : d.description,
      confidentialOnlyInternal: d.confidentialOnlyInternal,
    })),
    employees: state.employees.map((e) => {
      // Standing instructions are sent to the employee's own brain on
      // every task; a confidential department's instructions stay
      // internal the same way its routine prompts do — the planning
      // brain only learns that they exist.
      const confidential = state.departments.find((d) => d.id === e.departmentId)?.confidentialOnlyInternal;
      const instructions = typeof e.instructions === 'string' ? e.instructions : '';
      const truncated = !confidential && instructions.length > 500;
      return {
        id: e.id,
        name: e.name,
        title: e.title,
        departmentId: e.departmentId,
        managerId: e.managerId,
        isLead: e.isLead,
        brainId: e.defaultModelId,
        brainName: brainName(e.defaultModelId),
        modelName: e.modelName ?? null,
        instructions: confidential
          ? instructions
            ? '[redacted: confidential]'
            : null
          : truncated
            ? `${instructions.slice(0, 500)}\n[truncated: showing the first 500 of ${instructions.length} characters — the rest is not shown and must not be rewritten]`
            : instructions || null,
      };
    }),
    routines: state.routines.map((r) => {
      // Confidential work must not ride along to the planning brain:
      // a confidential routine (or one in a confidential department)
      // keeps its name, title and prompt on this computer; the
      // architect sees only that it exists and its schedule.
      const confidential =
        r.confidential ||
        state.departments.find(
          (d) => d.id === state.employees.find((e) => e.id === r.employeeId)?.departmentId,
        )?.confidentialOnlyInternal;
      const truncated = !confidential && r.prompt.length > 500;
      return {
        id: r.id,
        name: confidential ? '[redacted: confidential]' : r.name,
        cron: r.cron,
        employeeId: r.employeeId,
        title: confidential ? '[redacted: confidential]' : r.title,
        // #85: a cut prompt must say so, with its full length, or the
        // brain rewrites the whole instruction from the visible part.
        prompt: confidential
          ? '[redacted: confidential]'
          : truncated
            ? `${r.prompt.slice(0, 500)}\n[truncated: showing the first 500 of ${r.prompt.length} characters — the rest is not shown and must not be rewritten]`
            : r.prompt,
        promptChars: confidential ? undefined : r.prompt.length,
        promptTruncated: truncated || undefined,
        outward: r.outward,
        confidential: r.confidential,
        enabled: r.enabled,
      };
    }),
    activeTasks: state.tasks
      .filter(isActiveTask)
      .slice(0, 50)
      .map((t) => ({
        id: t.id,
        title:
          t.confidential || state.departments.find((d) => d.id === t.departmentId)?.confidentialOnlyInternal
            ? '[redacted: confidential]'
            : t.title,
        employeeId: t.employeeId,
        status: t.status,
      })),
    theme: themeFromState(state.theme),
    themePresets: THEME_PRESETS.map((p) => ({ id: p.id, name: p.nameEn })),
    savedDesigns: (state.themePresets ?? []).map((p) => ({ id: p.id, name: p.name })),
  };
  return JSON.stringify(summary);
}

export function architectSystemPrompt(state: OfficeState): string {
  return [
    'You are the AI architect inside Agent Quarter, a virtual AI company office.',
    'The boss talks to you in chat to run the whole company by telling you, instead of editing forms by hand.',
    'You PROPOSE changes; you never apply them. The boss sees a preview and approves.',
    '',
    'Reply with STRICT JSON only, no markdown fences, exactly this shape:',
    '{"reply":"<short friendly answer in the boss\'s language>","plan":{"ops":[ ... ]}}',
    'Omit "plan" (or use "ops":[]) when the boss only asks a question or chats.',
    'When the boss asks for a change, include the FULL revised plan in every reply (not a delta):',
    'if a pending plan exists and the boss says "add one more reporter", return the whole updated ops list.',
    '',
    'Ops (each op is an object with "op" plus exactly the listed fields; unknown fields are refused):',
    '- {"op":"create_department","ref":"dept-x","name":"...","floor":2,"color":"#rrggbb","description":"..."}',
    '- {"op":"update_department","id":"<existing id>","name":"...","floor":2,"color":"#rrggbb","description":"..."}',
    '- {"op":"delete_department","id":"<existing id>"}  (deletes its employees too)',
    '- {"op":"create_employee","ref":"emp-x","name":"...","title":"...","departmentId":"<id or ref>","managerId":"<id or ref or null>","brainId":"<brain id>","modelName":"<specific model or null>","instructions":"<standing instructions sent before every task, or omit>","isLead":true}',
    '- {"op":"update_employee","id":"<existing id>", ...same optional fields as create_employee except ref...}',
    '- {"op":"delete_employee","id":"<existing id>"}',
    '- {"op":"create_routine","ref":"routine-x","name":"...","cron":"0 9 * * 1-5","employeeId":"<id or ref>","title":"...","prompt":"...","outward":false,"confidential":false,"enabled":true}',
    '- {"op":"update_routine","id":"<existing id>", ...optional routine fields...}',
    '- {"op":"delete_routine","id":"<existing id>"}',
    '- {"op":"set_theme","presetId":"night-neon"}  (or a saved design id/name) and/or "theme":{...partial theme fields...}',
    '- {"op":"save_theme_preset","name":"My Planet"}  (saves the office design after earlier ops under that name)',
    '- {"op":"set_company_name","name":"..."}',
    '- {"op":"dispatch_task","employeeId":"<id or ref>","title":"...","prompt":"...","outward":false,"confidential":false,"flowEmployeeIds":["<id or ref>", "..."]}',
    '  flowEmployeeIds (optional) is the passing order after the first employee: each colleague gets the work',
    '  with the conversation so far when the previous one finishes. Use it when the boss asks for a sequence',
    '  like "Cody fixes it, then Rhea reviews". At most 7 more people; confidential work only flows to',
    '  colleagues who can run it on an internal model (the office refuses otherwise, visibly).',
    '- {"op":"cancel_task","taskId":"<active task id>"}',
    '',
    'Rules:',
    '- Order ops so departments exist before employees join them, employees before their routines/tasks.',
    '- "ref" is a temporary name you invent for a new department/employee/routine so later ops can point at it.',
    '- Use only brain ids from the company summary. Never invent a brain, key, endpoint, or service.',
    '- You cannot connect/disconnect AI services, set API keys, mark anything internal/confidential-trusted,',
    '  approve outward drafts, or change permissions. If asked, say so plainly in "reply" and propose what you can.',
    '- Cron is 5 fields: minute hour day-of-month month day-of-week. "Every weekday 9am" = "0 9 * * 1-5".',
    '- Keep the plan minimal: only what the boss asked for. At most 40 ops.',
    '- Employee "instructions" are standing instructions sent to that employee\'s brain before every task.',
    '  Set them when the boss describes how someone should always work; "" clears them. Instructions marked',
    '  [truncated: ...] or [redacted: confidential] are NOT fully visible: never rewrite or clear those.',
    '- A routine prompt marked [truncated: ...] or [redacted: confidential] is NOT fully visible:',
    '  never send a replacement prompt (or the placeholder text) for it; say it needs a manual edit.',
    '- set_theme presetId may be a built-in preset id OR a saved design id/name from savedDesigns.',
    '',
    'Office design: theme fields are presetId, frameColor, floorMaterial (wood|concrete|carpet), floorColor,',
    'glassTint, accentPalette (up to 12 #rrggbb), furniture (cozy|modern|minimal), plantDensity (0|1|2),',
    'lighting (day|sunset|night), roofSignText (<=40 chars), roofSignColor, groundColor, treeColor,',
    'floorOverrides ({"1":"#rrggbb"}), and "shape" — the parametric building blocks:',
    '  shape.base: plinth|planet|island|hull|platform   (what the building stands on)',
    '  shape.roof: pergola|dome|castle|spire|sail|antenna|none',
    '  shape.pillars: wood|stone|metal|none',
    '  shape.towers: 0-4 corner towers; shape.towerHeight: 0.6-1.8; shape.spires: 0-6 roofline spires',
    '  shape.ring: true/false Saturn ring; shape.ringTilt: -40..40; shape.ringSize: 0.85-1.5',
    '  shape.baseColor / roofColor / ringColor: #rrggbb; shape.scale: 0.9-1.15',
    'Compose novel buildings from these blocks — there is no fixed shape list to pick from. Examples:',
    '  planet: {"theme":{"lighting":"night","shape":{"base":"planet","baseColor":"#2e6f9e","roof":"dome","roofColor":"#a8d8ea","ring":true,"ringTilt":18,"ringColor":"#e8d9b0","pillars":"metal"}}}',
    '  castle: {"theme":{"shape":{"base":"plinth","roof":"castle","roofColor":"#9a958c","towers":4,"towerHeight":1.25,"spires":4,"pillars":"stone"}}}',
    '  space station: {"theme":{"lighting":"night","shape":{"base":"platform","baseColor":"#5a6472","roof":"antenna","roofColor":"#c8d2dc","ring":true,"ringTilt":0,"pillars":"metal","towers":2}}}',
    '  pirate ship: {"theme":{"shape":{"base":"hull","baseColor":"#6b4a2f","roof":"sail","roofColor":"#f2ead8","pillars":"wood"}}}',
    '  treehouse: {"theme":{"plantDensity":2,"shape":{"base":"island","baseColor":"#7d6a55","roof":"spire","roofColor":"#a8763e","pillars":"wood"}}}',
    'Shapes beyond these blocks (a real animal, a moving machine, freeform sculpture) cannot be built:',
    'say so honestly in "reply" and propose the closest composition instead of pretending.',
    '- Answer questions about the company from the summary below; do not invent people or numbers.',
    '',
    'Current company (JSON):',
    companySummary(state),
  ].join('\n');
}

/** Extract the JSON object from a brain reply, tolerating fences/prose around it. */
export function parseArchitectReply(output: string): { reply: string; ops: unknown[] } | { error: string } {
  const text = output.trim();
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start)
    return {
      error:
        'The AI answer was not readable as a plan. Nothing was changed — try asking again, a little more specifically.',
    };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.slice(start, end + 1));
  } catch {
    return {
      error:
        'The AI answer was not readable as a plan. Nothing was changed — try asking again, a little more specifically.',
    };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { error: 'The AI answer was not readable as a plan. Nothing was changed — try asking again.' };
  }
  const record = parsed as Record<string, unknown>;
  const reply = typeof record.reply === 'string' ? record.reply.slice(0, 4000) : '';
  const plan = record.plan;
  if (plan === undefined || plan === null) return { reply, ops: [] };
  if (typeof plan !== 'object' || Array.isArray(plan)) {
    return { error: 'The AI plan had an unexpected shape. Nothing was changed — try asking again.' };
  }
  const ops = (plan as Record<string, unknown>).ops;
  if (ops === undefined) return { reply, ops: [] };
  if (!Array.isArray(ops))
    return { error: 'The AI plan had an unexpected shape. Nothing was changed — try asking again.' };
  return { reply, ops };
}

interface SimResult {
  state: OfficeState;
  preview: PreviewOp[];
  dispatches: {
    employeeId: string;
    title: string;
    prompt: string;
    outward: boolean;
    confidential: boolean;
    flowEmployeeIds: string[];
  }[];
  cancels: string[];
}

const cloneState = (state: OfficeState): OfficeState => JSON.parse(JSON.stringify(state)) as OfficeState;

/**
 * Validate raw ops and simulate them on a clone. Returns the preview
 * (with cascade consequences named) or a plain-language error. The
 * real state is never touched here.
 */
export function simulatePlan(
  state: OfficeState,
  rawOps: unknown[],
  selected?: number[],
  /**
   * Last known model ids per brain (round 23), or null when the
   * catalog is unknown. A plan naming a specific model that is not
   * in a KNOWN list gets a 'model-missing' preview warning; an
   * unknown catalog never warns (no false alarms).
   */
  knownModels?: (brainId: string) => string[] | null,
): { result: SimResult; ops: Record<string, unknown>[] } | { error: string } {
  if (rawOps.length > MAX_PLAN_OPS) {
    return {
      error: `That plan has ${rawOps.length} changes; the limit is ${MAX_PLAN_OPS} at a time. Ask for it in smaller steps.`,
    };
  }
  const ops: Record<string, unknown>[] = [];
  for (const raw of rawOps) {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      return { error: 'One step of the AI plan was not readable. Nothing was changed.' };
    }
    const record = raw as Record<string, unknown>;
    const kind = record.op;
    if (typeof kind !== 'string' || !Object.hasOwn(OP_SPECS, kind)) {
      return {
        error: `The AI proposed a change this app does not allow (${String(kind).slice(0, 40)}). Nothing was changed.`,
      };
    }
    const { spec, required } = OP_SPECS[kind];
    const fields = { ...record };
    delete fields.op;
    // set_theme also carries a partial theme object, validated separately.
    let themePatch: unknown;
    if (kind === 'set_theme' && 'theme' in fields) {
      themePatch = fields.theme;
      delete fields.theme;
    }
    const parsed = parseBody(fields, spec, {
      required,
      // A set_theme carrying only a theme object (no preset) is a
      // complete step; partial's at-least-one-field rule would refuse it.
      partial: kind === 'set_theme' && themePatch === undefined,
      what: `a ${kind.replace(/_/g, ' ')} step`,
    });
    if ('error' in parsed) return { error: `The AI plan was refused: ${parsed.error} Nothing was changed.` };
    const op: Record<string, unknown> = { op: kind, ...parsed.value };
    if (themePatch !== undefined) op.theme = themePatch;
    if (kind === 'set_theme' && op.presetId === undefined && themePatch === undefined) {
      return {
        error:
          'The AI plan was refused: a theme change must name a preset or theme fields. Nothing was changed.',
      };
    }
    ops.push(op);
  }

  const sim = cloneState(state);
  const preview: PreviewOp[] = [];
  const dispatches: SimResult['dispatches'] = [];
  const cancels: string[] = [];
  const refs = new Map<string, string>();
  const pendingManagers: { employeeId: string; managerRef: string }[] = [];
  const audit = () => {};
  const wanted = selected ? new Set(selected) : null;

  const resolve = (value: unknown): string | null =>
    typeof value === 'string' ? (refs.get(value) ?? value) : null;
  const deptName = (id: string | null) => sim.departments.find((d) => d.id === id)?.name ?? String(id);
  const empName = (id: string | null) =>
    id === null ? 'the boss' : (sim.employees.find((e) => e.id === id)?.name ?? String(id));
  const brainName = (id: string) => sim.models.find((m) => m.id === id)?.name ?? id;
  const colorError = (color: unknown) =>
    color !== undefined && (typeof color !== 'string' || !HEX.test(color))
      ? 'Colors must look like #rrggbb.'
      : null;
  const modelMissing = (brainId: string, modelName: string | undefined): boolean => {
    const chosen = modelName?.trim();
    if (!chosen || !knownModels) return false;
    const known = knownModels(brainId);
    return known !== null && known.length > 0 && !known.includes(chosen);
  };

  // #97: preview before/after is built from the fields that actually
  // change, one "field: value" per changed field, so nothing a plan
  // carries can hide behind an identical before/after pair.
  type Change = [field: string, before: string, after: string];
  const diffParams = (changes: Change[]) => ({
    before: changes.map(([f, b]) => `${f}: ${b}`).join('; '),
    after: changes.map(([f, , a]) => `${f}: ${a}`).join('; '),
    changes: changes.map(([f]) => f).join(','),
  });
  const yesNo = (v: boolean) => (v ? 'yes' : 'no');
  const deptOfEmployee = (employeeId: string) =>
    sim.departments.find((d) => d.id === sim.employees.find((e) => e.id === employeeId)?.departmentId);
  // #95: a routine protected only by its (internal-only) department
  // keeps that protection as its own mark when it leaves.
  const pinRoutinesLeaving = (routines: Routine[], notes: string[]) => {
    notes.push(...pinRoutinesConfidential(routines));
  };

  for (let index = 0; index < ops.length; index++) {
    if (wanted && !wanted.has(index)) continue;
    const op = ops[index];
    const kind = op.op as string;
    const group = OP_SPECS[kind].group;
    const push = (
      params: Record<string, string>,
      consequences: PreviewConsequence[] = [],
      warning?: PreviewOp['warning'],
    ) => preview.push({ index, group, kind, params, consequences, warning });

    if (kind === 'create_department' || kind === 'create_employee' || kind === 'create_routine') {
      const ref = op.ref as string;
      if (!REF.test(ref))
        return {
          error: `The AI plan was refused: "${ref}" is not a usable temporary name. Nothing was changed.`,
        };
      if (refs.has(ref))
        return {
          error: `The AI plan was refused: temporary name "${ref}" is used twice. Nothing was changed.`,
        };
      const clash =
        sim.departments.some((d) => d.id === ref) ||
        sim.employees.some((e) => e.id === ref) ||
        sim.routines.some((r) => r.id === ref);
      if (clash)
        return {
          error: `The AI plan was refused: temporary name "${ref}" collides with an existing id. Nothing was changed.`,
        };
    }

    switch (kind) {
      case 'create_department': {
        if (sim.departments.length >= MAX_DEPARTMENTS)
          return { error: 'This company already has the maximum number of departments.' };
        const bad = colorError(op.color);
        if (bad) return { error: `The AI plan was refused: ${bad} Nothing was changed.` };
        const department: Department = {
          id: newId('dept'),
          name: (op.name as string).trim(),
          floor: (op.floor as number | undefined) ?? 1,
          color: (op.color as string | undefined) ?? '#577590',
          description: (op.description as string | undefined) ?? '',
          confidentialOnlyInternal: false,
          allowedAdapters: [],
        };
        sim.departments.push(department);
        refs.set(op.ref as string, department.id);
        push({ name: department.name, floor: String(department.floor) });
        break;
      }
      case 'update_department': {
        const department = sim.departments.find((d) => d.id === resolve(op.id));
        if (!department)
          return { error: 'The AI plan points at a department that does not exist. Nothing was changed.' };
        const bad = colorError(op.color);
        if (bad) return { error: `The AI plan was refused: ${bad} Nothing was changed.` };
        const changes: Change[] = [];
        const track = (field: string, before: string, after: string) => {
          if (before !== after) changes.push([field, before, after]);
        };
        if (op.name !== undefined) {
          track('name', department.name, (op.name as string).trim());
          department.name = (op.name as string).trim();
        }
        if (op.floor !== undefined) {
          track('floor', `${department.floor}F`, `${op.floor as number}F`);
          department.floor = op.floor as number;
        }
        if (op.color !== undefined) {
          track('color', department.color, op.color as string);
          department.color = op.color as string;
        }
        if (op.description !== undefined) {
          track('description', department.description || '(none)', (op.description as string) || '(none)');
          department.description = op.description as string;
        }
        if (changes.length === 0)
          return {
            error: `The AI plan step for department "${department.name}" changes nothing. Nothing was changed.`,
          };
        push({ name: department.name, ...diffParams(changes) });
        break;
      }
      case 'delete_department': {
        const id = resolve(op.id) ?? '';
        const department = sim.departments.find((d) => d.id === id);
        if (!department)
          return { error: 'The AI plan points at a department that does not exist. Nothing was changed.' };
        const result = deleteDepartmentCascade(sim, id, audit);
        if ('error' in result) return { error: result.error };
        const s = result.summary;
        const consequences: PreviewConsequence[] = [];
        if (s.deletedEmployees.length)
          consequences.push({ code: 'deleted-employees', names: s.deletedEmployees });
        if (s.cancelledTasks.length) consequences.push({ code: 'cancelled-tasks', names: s.cancelledTasks });
        if (s.movedTasks.length) consequences.push({ code: 'moved-tasks', names: s.movedTasks });
        if (s.disabledRoutines.length)
          consequences.push({ code: 'disabled-routines', names: s.disabledRoutines });
        if (s.reassignedReports.length)
          consequences.push({ code: 'reassigned-reports', names: s.reassignedReports });
        push({ name: s.departmentName }, consequences, 'delete');
        break;
      }
      case 'create_employee': {
        if (sim.employees.length >= MAX_EMPLOYEES)
          return { error: 'This company already has the maximum number of employees.' };
        const departmentId = resolve(op.departmentId) ?? '';
        if (!sim.departments.some((d) => d.id === departmentId)) {
          return {
            error:
              'The AI plan puts a new employee in a department that does not exist. Nothing was changed.',
          };
        }
        const brainId = (op.brainId as string | undefined) ?? sim.defaultModelId ?? 'mock';
        if (!sim.models.some((m) => m.id === brainId)) {
          return {
            error: `The AI plan names a brain that does not exist (${brainId}). Nothing was changed.`,
          };
        }
        const modelName = (op.modelName as string | null | undefined) ?? undefined;
        if (modelName) {
          const err = modelNameError(modelName);
          if (err) return { error: `The AI plan was refused: ${err}. Nothing was changed.` };
        }
        const bad = colorError(op.color);
        if (bad) return { error: `The AI plan was refused: ${bad} Nothing was changed.` };
        const employee: Employee = {
          id: newId('emp'),
          name: (op.name as string).trim(),
          title: ((op.title as string | undefined) ?? 'Specialist').trim() || 'Specialist',
          departmentId,
          managerId: null,
          isLead: (op.isLead as boolean | undefined) ?? false,
          defaultModelId: brainId,
          modelName: modelName?.trim() || undefined,
          allowedModelIds: [brainId],
          fallbackModelIds: [],
          workspace: '',
          instructions:
            typeof op.instructions === 'string' && op.instructions.trim() ? op.instructions : undefined,
          status: 'idle',
          currentTaskId: null,
          color: (op.color as string | undefined) ?? '#577590',
        };
        sim.employees.push(employee);
        refs.set(op.ref as string, employee.id);
        if (op.managerId !== undefined && op.managerId !== null) {
          pendingManagers.push({ employeeId: employee.id, managerRef: op.managerId as string });
        }
        push(
          {
            name: employee.name,
            title: employee.title,
            department: deptName(departmentId),
            manager: op.managerId ? empName(resolve(op.managerId)) : 'the boss',
            brain: brainName(brainId) + (employee.modelName ? ` · ${employee.modelName}` : ''),
            ...(employee.modelName ? { model: employee.modelName } : {}),
            ...(employee.instructions ? { instructions: employee.instructions } : {}),
          },
          [],
          modelMissing(brainId, employee.modelName) ? 'model-missing' : undefined,
        );
        break;
      }
      case 'update_employee': {
        const employee = sim.employees.find((e) => e.id === resolve(op.id));
        if (!employee)
          return { error: 'The AI plan points at an employee who does not exist. Nothing was changed.' };
        const changes: Change[] = [];
        const track = (field: string, before: string, after: string) => {
          if (before !== after) changes.push([field, before, after]);
        };
        const consequences: PreviewConsequence[] = [];
        const originalModelName = employee.modelName;
        let warning: PreviewOp['warning'];
        if (op.brainId !== undefined) {
          const brainId = op.brainId as string;
          if (!sim.models.some((m) => m.id === brainId)) {
            return {
              error: `The AI plan names a brain that does not exist (${brainId}). Nothing was changed.`,
            };
          }
          if (brainId !== employee.defaultModelId) warning = 'brain-change';
          track('brain', brainName(employee.defaultModelId), brainName(brainId));
          // Changing brain clears the specific model (moveEmployeeToBrain);
          // that side effect belongs in the preview too (#97).
          if (brainId !== employee.defaultModelId && employee.modelName && op.modelName === undefined)
            track('model', employee.modelName, '(none)');
          moveEmployeeToBrain(employee, brainId);
          if (!employee.allowedModelIds.includes(brainId)) employee.allowedModelIds.push(brainId);
          employee.fallbackModelIds = employee.fallbackModelIds.filter((id) => id !== brainId);
        }
        if (op.modelName !== undefined) {
          const modelName = op.modelName as string | null;
          if (modelName) {
            const err = modelNameError(modelName);
            if (err) return { error: `The AI plan was refused: ${err}. Nothing was changed.` };
          }
          track('model', originalModelName ?? '(none)', modelName?.trim() || '(none)');
          employee.modelName = modelName?.trim() || undefined;
          // A vanished specific model outranks the brain-change
          // warning (the diff already shows the brain change).
          if (modelMissing(employee.defaultModelId, employee.modelName)) warning = 'model-missing';
        }
        if (op.departmentId !== undefined) {
          const departmentId = resolve(op.departmentId) ?? '';
          if (!sim.departments.some((d) => d.id === departmentId)) {
            return {
              error:
                'The AI plan moves an employee to a department that does not exist. Nothing was changed.',
            };
          }
          if (departmentId !== employee.departmentId) {
            track('department', deptName(employee.departmentId), deptName(departmentId));
            const from = sim.departments.find((d) => d.id === employee.departmentId);
            const to = sim.departments.find((d) => d.id === departmentId);
            // #95: routines protected only by the old internal-only
            // department keep the mark when their employee leaves it.
            if (from?.confidentialOnlyInternal && !to?.confidentialOnlyInternal) {
              const pinned: string[] = [];
              pinRoutinesLeaving(
                sim.routines.filter((r) => r.employeeId === employee.id),
                pinned,
              );
              if (pinned.length) consequences.push({ code: 'kept-confidential', names: pinned });
            }
            moveEmployeeToDepartment(sim, employee, departmentId, audit);
          }
        }
        if (op.managerId !== undefined) {
          const nextManagerId = op.managerId === null ? null : resolve(op.managerId);
          track('manager', empName(employee.managerId), empName(nextManagerId));
          if (op.managerId === null) employee.managerId = null;
          else pendingManagers.push({ employeeId: employee.id, managerRef: op.managerId as string });
        }
        if (op.name !== undefined) {
          track('name', employee.name, (op.name as string).trim());
          employee.name = (op.name as string).trim();
        }
        if (op.title !== undefined) {
          track('title', employee.title, (op.title as string).trim());
          employee.title = (op.title as string).trim();
        }
        if (op.isLead !== undefined) {
          track('lead', yesNo(employee.isLead), yesNo(op.isLead as boolean));
          employee.isLead = op.isLead as boolean;
        }
        if (op.instructions !== undefined) {
          const next = (op.instructions as string).trim() ? (op.instructions as string) : undefined;
          track('instructions', employee.instructions || '(none)', next || '(none)');
          employee.instructions = next;
        }
        if (op.color !== undefined) {
          const bad = colorError(op.color);
          if (bad) return { error: `The AI plan was refused: ${bad} Nothing was changed.` };
          track('color', employee.color, op.color as string);
          employee.color = op.color as string;
        }
        if (changes.length === 0)
          return {
            error: `The AI plan step for ${employee.name} changes nothing. Nothing was changed.`,
          };
        push(
          {
            name: employee.name,
            ...diffParams(changes),
            ...(employee.modelName ? { model: employee.modelName } : {}),
          },
          consequences,
          warning,
        );
        break;
      }
      case 'delete_employee': {
        const id = resolve(op.id) ?? '';
        const employee = sim.employees.find((e) => e.id === id);
        if (!employee)
          return { error: 'The AI plan points at an employee who does not exist. Nothing was changed.' };
        if (employee.status === 'working' || sim.tasks.some((t) => t.employeeId === id && isActiveTask(t))) {
          return {
            error: `${employee.name} has work still in progress (including work that may already have acted and needs checking), so this plan cannot delete them yet. Nothing was changed.`,
          };
        }
        const reports = sim.employees.filter((e) => e.managerId === id);
        for (const report of reports) report.managerId = employee.managerId;
        const disabled = sim.routines.filter((r) => r.employeeId === id && r.enabled);
        for (const routine of disabled) routine.enabled = false;
        // #95 parity with manual delete: routines protected only by the
        // confidential department keep the mark, or reassigning them to
        // an open-department employee later would send the confidential
        // prompt to external models.
        const pinned: string[] = [];
        const homeDept = sim.departments.find((d) => d.id === employee.departmentId);
        if (homeDept?.confidentialOnlyInternal) {
          pinRoutinesLeaving(
            sim.routines.filter((r) => r.employeeId === id),
            pinned,
          );
        }
        sim.employees = sim.employees.filter((e) => e.id !== id);
        const consequences: PreviewConsequence[] = [];
        if (reports.length) consequences.push({ code: 'reports-move-up', names: reports.map((r) => r.name) });
        if (disabled.length)
          consequences.push({ code: 'disabled-routines', names: disabled.map((r) => r.name) });
        if (pinned.length) consequences.push({ code: 'kept-confidential', names: pinned });
        push({ name: employee.name, title: employee.title }, consequences, 'delete');
        break;
      }
      case 'create_routine': {
        if (sim.routines.length >= MAX_ROUTINES)
          return { error: 'This company already has the maximum number of routines.' };
        const employeeId = resolve(op.employeeId) ?? '';
        if (!sim.employees.some((e) => e.id === employeeId)) {
          return {
            error: 'The AI plan gives a routine to an employee who does not exist. Nothing was changed.',
          };
        }
        const cron = op.cron as string;
        if (!isValidCron(cron) || !cronHasNextRun(cron)) {
          return { error: `The AI plan has a schedule that never runs (${cron}). Nothing was changed.` };
        }
        const routine: Routine = {
          id: newId('routine'),
          name: (op.name as string).trim(),
          cron,
          employeeId,
          title: ((op.title as string | undefined) ?? (op.name as string)).trim(),
          prompt: op.prompt as string,
          outward: (op.outward as boolean | undefined) ?? false,
          confidential: (op.confidential as boolean | undefined) ?? false,
          enabled: (op.enabled as boolean | undefined) ?? false,
          lastRunMinute: null,
          lastRunAt: null,
        };
        sim.routines.push(routine);
        refs.set(op.ref as string, routine.id);
        push(
          {
            name: routine.name,
            cron,
            employee: empName(employeeId),
            enabled: String(routine.enabled),
            prompt: routine.prompt,
            outward: String(routine.outward),
            confidential: String(routine.confidential),
          },
          [],
          routine.outward ? 'outward' : routine.enabled ? 'routine-enabled' : undefined,
        );
        break;
      }
      case 'update_routine': {
        const routine = sim.routines.find((r) => r.id === resolve(op.id));
        if (!routine)
          return { error: 'The AI plan points at a routine that does not exist. Nothing was changed.' };
        if (op.outward === false && routine.outward) {
          return {
            error:
              'A plan cannot turn an outward routine into a silent one — that stays a manual edit. Nothing was changed.',
          };
        }
        if (op.confidential === false && routine.confidential) {
          return {
            error:
              'A plan cannot make a confidential routine non-confidential — that stays a manual edit. Nothing was changed.',
          };
        }
        // #85: the planning brain only ever saw the first 500 chars
        // (or a redaction placeholder), so a replacement prompt from
        // it would silently drop the unseen rest. Refuse; a manual
        // edit sees the full text. The placeholder itself is never
        // a value, for any field.
        const hidden = routine.confidential || deptOfEmployee(routine.employeeId)?.confidentialOnlyInternal;
        for (const field of ['name', 'title', 'prompt'] as const) {
          const value = op[field];
          if (typeof value === 'string' && value.includes('[redacted: confidential]')) {
            return {
              error:
                'The AI plan sends back the "[redacted: confidential]" placeholder as a value. Nothing was changed — edit that routine manually.',
            };
          }
        }
        if (
          op.prompt !== undefined &&
          op.prompt !== routine.prompt &&
          (hidden || routine.prompt.length > 500)
        ) {
          return {
            error: hidden
              ? 'That routine is confidential, so the AI never saw its instruction and cannot rewrite it. Nothing was changed — edit it manually.'
              : `That routine's instruction is ${routine.prompt.length} characters; the AI only saw the first 500, so a rewrite would drop the rest. Nothing was changed — edit it manually, or ask for a shorter routine first.`,
          };
        }
        const changes: Change[] = [];
        const track = (field: string, before: string, after: string) => {
          if (before !== after) changes.push([field, before, after]);
        };
        const consequences: PreviewConsequence[] = [];
        const oldPrompt = routine.prompt;
        if (op.employeeId !== undefined) {
          const employeeId = resolve(op.employeeId) ?? '';
          if (!sim.employees.some((e) => e.id === employeeId)) {
            return {
              error: 'The AI plan gives a routine to an employee who does not exist. Nothing was changed.',
            };
          }
          if (employeeId !== routine.employeeId) {
            track('employee', empName(routine.employeeId), empName(employeeId));
            // #95: leaving an internal-only department pins the
            // confidential mark onto the routine itself.
            const from = deptOfEmployee(routine.employeeId);
            const to = deptOfEmployee(employeeId);
            if (from?.confidentialOnlyInternal && !to?.confidentialOnlyInternal) {
              const pinned: string[] = [];
              pinRoutinesLeaving([routine], pinned);
              if (pinned.length) consequences.push({ code: 'kept-confidential', names: pinned });
            }
            routine.employeeId = employeeId;
          }
        }
        if (op.cron !== undefined) {
          const cron = op.cron as string;
          if (!isValidCron(cron) || !cronHasNextRun(cron)) {
            return { error: `The AI plan has a schedule that never runs (${cron}). Nothing was changed.` };
          }
          track('schedule', routine.cron, cron);
          routine.cron = cron;
        }
        if (op.name !== undefined) {
          track('name', routine.name, (op.name as string).trim());
          routine.name = (op.name as string).trim();
        }
        if (op.title !== undefined) {
          track('title', routine.title, (op.title as string).trim());
          routine.title = (op.title as string).trim();
        }
        if (op.prompt !== undefined) {
          if (op.prompt !== routine.prompt) changes.push(['prompt', '(see below)', '(see below)']);
          routine.prompt = op.prompt as string;
        }
        if (op.outward !== undefined) {
          track('outward', yesNo(routine.outward), yesNo(op.outward as boolean));
          routine.outward = op.outward as boolean;
        }
        if (op.confidential !== undefined) {
          track('confidential', yesNo(routine.confidential), yesNo(op.confidential as boolean));
          routine.confidential = op.confidential as boolean;
        }
        let warning: PreviewOp['warning'];
        if (op.enabled !== undefined) {
          if (op.enabled === true && !routine.enabled) warning = 'routine-enabled';
          track('enabled', routine.enabled ? 'on' : 'off', op.enabled ? 'on' : 'off');
          routine.enabled = op.enabled as boolean;
        }
        if (changes.length === 0 && consequences.length === 0)
          return {
            error: `The AI plan step for routine "${routine.name}" changes nothing. Nothing was changed.`,
          };
        push(
          {
            name: routine.name,
            ...diffParams(changes),
            ...(op.prompt !== undefined && op.prompt !== oldPrompt
              ? { prompt: routine.prompt, oldPrompt }
              : {}),
            outward: String(routine.outward),
            confidential: String(routine.confidential),
          },
          consequences,
          warning ?? (routine.outward && op.outward === true ? 'outward' : undefined),
        );
        break;
      }
      case 'delete_routine': {
        const id = resolve(op.id) ?? '';
        const routine = sim.routines.find((r) => r.id === id);
        if (!routine)
          return { error: 'The AI plan points at a routine that does not exist. Nothing was changed.' };
        sim.routines = sim.routines.filter((r) => r.id !== id);
        push({ name: routine.name }, [], 'delete');
        break;
      }
      case 'set_theme': {
        let base: OfficeTheme = themeFromState(sim.theme);
        let label = '';
        if (op.presetId !== undefined) {
          const wanted = String(op.presetId);
          const preset = THEME_PRESETS.find((p) => p.id === wanted);
          // #92: a saved design can be opened by id or by name
          // (case-insensitive, like saving over one).
          const saved = preset
            ? undefined
            : (sim.themePresets ?? []).find(
                (p) => p.id === wanted || p.name.toLowerCase() === wanted.trim().toLowerCase(),
              );
          if (!preset && !saved)
            return {
              error: `The AI plan names an office style that does not exist (${wanted}). Nothing was changed.`,
            };
          if (saved) {
            // A saved design is the whole look, shape and sign included.
            base = themeFromState(saved.theme);
            label = saved.name;
          } else if (preset) {
            // A colour preset must not demolish a composed building:
            // keep the boss's shape and roof sign, like the studio does.
            base = { ...preset.theme, roofSignText: base.roofSignText, shape: base.shape };
            label = preset.nameEn;
          }
        }
        if (op.theme !== undefined) {
          const validated = validateTheme(op.theme, { base, strict: true });
          if ('error' in validated)
            return { error: `The AI plan was refused: ${validated.error} Nothing was changed.` };
          base = validated.theme;
          label = label || 'Custom';
        }
        sim.theme = base;
        push({
          name: label,
          roofSign: base.roofSignText,
          lighting: base.lighting,
          shapeBase: base.shape.base,
          shapeRoof: base.shape.roof,
          shapeTowers: String(base.shape.towers),
          shapeRing: base.shape.ring ? '1' : '',
          shapeSpires: String(base.shape.spires),
        });
        break;
      }
      case 'save_theme_preset': {
        const name = (op.name as string).trim();
        const presets = sim.themePresets ?? [];
        const existing = presets.find((p) => p.name.toLowerCase() === name.toLowerCase());
        if (!existing && presets.length >= MAX_SAVED_PRESETS) {
          return {
            error: `The AI plan was refused: at most ${MAX_SAVED_PRESETS} saved designs are kept. Delete one first. Nothing was changed.`,
          };
        }
        const preset = {
          id: existing?.id ?? newId('design'),
          name,
          theme: themeFromState(sim.theme),
        };
        sim.themePresets = existing
          ? presets.map((p) => (p.id === existing.id ? preset : p))
          : [...presets, preset];
        // #92: replacing a saved design must be visible in the preview.
        push({ name, replaces: existing ? existing.name : '' });
        break;
      }
      case 'set_company_name': {
        const before = sim.companyName ?? '';
        sim.companyName = (op.name as string).trim();
        push({ before, after: sim.companyName });
        break;
      }
      case 'dispatch_task': {
        const employeeId = resolve(op.employeeId) ?? '';
        if (!sim.employees.some((e) => e.id === employeeId)) {
          return {
            error: 'The AI plan gives a task to an employee who does not exist. Nothing was changed.',
          };
        }
        const flowEmployeeIds = ((op.flowEmployeeIds as string[] | undefined) ?? []).map(
          (ref) => resolve(ref) ?? '',
        );
        if (flowEmployeeIds.some((id) => !sim.employees.some((e) => e.id === id))) {
          return {
            error: 'The AI plan passes work to an employee who does not exist. Nothing was changed.',
          };
        }
        dispatches.push({
          employeeId,
          title: (op.title as string).trim(),
          prompt: op.prompt as string,
          outward: (op.outward as boolean | undefined) ?? false,
          confidential: (op.confidential as boolean | undefined) ?? false,
          flowEmployeeIds,
        });
        push(
          {
            name: (op.title as string).trim(),
            employee: empName(employeeId),
            prompt: op.prompt as string,
            outward: String(op.outward ?? false),
            confidential: String(op.confidential ?? false),
            flow: [employeeId, ...flowEmployeeIds].map(empName).join(' → '),
          },
          [],
          op.outward ? 'outward' : 'dispatch',
        );
        break;
      }
      case 'cancel_task': {
        const task = sim.tasks.find((t) => t.id === op.taskId);
        if (
          !task ||
          !isActiveTask(task) ||
          task.status === 'running' ||
          task.status === 'needs_verification'
        ) {
          return {
            error:
              'That task cannot be cancelled from a plan (it is running, finished, or needs checking first). Nothing was changed.',
          };
        }
        cancels.push(task.id);
        push({ name: task.title, employee: empName(task.employeeId) }, [], 'delete');
        break;
      }
      default:
        return { error: 'The AI plan contains a step this app does not allow. Nothing was changed.' };
    }
  }

  for (const pending of pendingManagers) {
    const employee = sim.employees.find((e) => e.id === pending.employeeId);
    if (!employee) continue;
    const managerId = resolve(pending.managerRef);
    if (!managerId || !sim.employees.some((e) => e.id === managerId)) {
      return { error: 'The AI plan names a manager who does not exist. Nothing was changed.' };
    }
    employee.managerId = managerId;
  }
  const loopError = validateReportingLines(sim.employees);
  if (loopError) return { error: `The AI plan was refused: ${loopError} Nothing was changed.` };

  return { result: { state: sim, preview, dispatches, cancels }, ops };
}

/** Pending plans live in memory only: a restart drops them, never applies them. */
const pendingPlans = new Map<string, ArchitectPlan>();

export function storePlan(plan: ArchitectPlan): void {
  pendingPlans.set(plan.id, plan);
  // Keep the newest handful; older previews are stale conversation anyway.
  while (pendingPlans.size > 10) {
    const oldest = pendingPlans.keys().next().value as string;
    pendingPlans.delete(oldest);
  }
}

export function getPlan(id: string): ArchitectPlan | undefined {
  return pendingPlans.get(id);
}

export function dropPlan(id: string): void {
  pendingPlans.delete(id);
}

interface UndoSnapshot {
  at: string;
  request: string;
  /** Org fingerprint right after the plan applied; undo refuses if the
   *  company changed since (manual edits must not be silently wiped). */
  appliedFingerprint?: string;
  companyName?: string;
  defaultModelId?: string;
  theme?: OfficeTheme;
  themePresets?: OfficeState['themePresets'];
  departments: Department[];
  employees: Employee[];
  routines: Routine[];
}

const undoFile = (dataDir: string) => join(dataDir, 'architect-undo.json');

export function readUndo(dataDir: string): UndoSnapshot | null {
  try {
    if (!existsSync(undoFile(dataDir))) return null;
    const parsed = JSON.parse(readFileSync(undoFile(dataDir), 'utf8')) as UndoSnapshot;
    if (
      !Array.isArray(parsed.departments) ||
      !Array.isArray(parsed.employees) ||
      !Array.isArray(parsed.routines)
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function snapshotOf(state: OfficeState, request: string): UndoSnapshot {
  const clone = cloneState(state);
  return {
    at: new Date().toISOString(),
    request,
    companyName: clone.companyName,
    defaultModelId: clone.defaultModelId,
    theme: clone.theme,
    themePresets: clone.themePresets,
    departments: clone.departments,
    employees: clone.employees,
    routines: clone.routines,
  };
}

/**
 * Swap org slices without orphaning live objects: a running task's
 * completion path holds a reference to its employee object, so
 * replacing the array wholesale would leave the visible employee
 * stuck on 'working' forever. Existing objects are updated in place
 * (preserving live status/currentTaskId), new ones are adopted.
 */
function reconcileEmployees(current: Employee[], next: Employee[]): Employee[] {
  const byId = new Map(current.map((e) => [e.id, e]));
  return next.map((incoming) => {
    const existing = byId.get(incoming.id);
    if (!existing) return incoming;
    const { status, currentTaskId } = existing;
    // #84: the snapshot went through JSON, so an absent optional
    // field (modelName) is missing, not undefined — Object.assign
    // alone would leave the plan's value in place after undo.
    // Delete keys the incoming record does not have, then assign.
    for (const key of Object.keys(existing)) {
      if (!(key in incoming)) delete (existing as unknown as Record<string, unknown>)[key];
    }
    Object.assign(existing, incoming, { status, currentTaskId, modelName: incoming.modelName });
    return existing;
  });
}

function reconcileRoutines(current: Routine[], next: Routine[]): Routine[] {
  const byId = new Map(current.map((r) => [r.id, r]));
  return next.map((incoming) => {
    const existing = byId.get(incoming.id);
    if (!existing) return incoming;
    const {
      lastRunAt,
      lastRunMinute,
      missedCount,
      lastMissedAt,
      skippedCount,
      lastSkippedAt,
      lastSkipReason,
      lastSkipError,
    } = existing;
    // Same #84 rule for routine optionals (missed/skipped notes are
    // live run state, preserved explicitly below).
    for (const key of Object.keys(existing)) {
      if (!(key in incoming)) delete (existing as unknown as Record<string, unknown>)[key];
    }
    Object.assign(existing, incoming, {
      lastRunAt,
      lastRunMinute,
      missedCount,
      lastMissedAt,
      skippedCount,
      lastSkippedAt,
      lastSkipReason,
      lastSkipError,
    });
    return existing;
  });
}

/**
 * Apply an approved plan transactionally: re-simulate against the
 * current company, refuse if it changed since the preview, write the
 * safety backup first (abort if that fails), swap the org slices,
 * record undo + audit, save. Task dispatch/cancel ops run after the
 * swap through the normal dispatch paths and report per-op failures
 * instead of pretending.
 */
export function applyPlan(
  store: Store,
  dataDir: string,
  plan: ArchitectPlan,
  selected: number[] | undefined,
  backup: (label: string) => string,
  runTaskOps: (result: SimResult) => string[],
  knownModels?: (brainId: string) => string[] | null,
):
  | { ok: true; applied: number; backupFile: string; taskNotes: string[] }
  | { error: string; stale?: boolean; preview?: PreviewOp[] } {
  if (companyFingerprint(store.state) !== plan.fingerprint) {
    return {
      stale: true,
      error:
        'The company changed since this preview was made, so the plan no longer matches. Nothing was applied — ask again and approve the fresh preview.',
    };
  }
  // Re-simulate with the same model catalog the preview used
  // (round 24): without it, a refreshed preview returned from here
  // silently dropped the model-missing warning the boss first saw.
  const simulated = simulatePlan(store.state, plan.ops, selected, knownModels);
  if ('error' in simulated) return { error: simulated.error };
  const { result } = simulated;
  // #100: tasks are excluded from the fingerprint (#87), so work that
  // appeared after the preview would be cancelled/moved by a
  // department delete without ever being named. Compare the fresh
  // simulation's consequences with the approved preview: anything
  // extra applies NOTHING and returns the new preview for a fresh
  // approval — no new AI call needed.
  const approvedByIndex = new Map(plan.preview.map((op) => [op.index, op]));
  const extra: string[] = [];
  for (const op of result.preview) {
    const approved = approvedByIndex.get(op.index);
    for (const cons of op.consequences) {
      const approvedNames = new Set(approved?.consequences.find((c) => c.code === cons.code)?.names ?? []);
      for (const name of cons.names) {
        if (!approvedNames.has(name)) extra.push(name);
      }
    }
  }
  if (extra.length > 0) {
    // The stored plan now carries the preview the boss is about to
    // see, so approving THAT preview applies exactly what it names.
    const merged = new Map(plan.preview.map((op) => [op.index, op]));
    for (const op of result.preview) merged.set(op.index, op);
    plan.preview = [...merged.values()].sort((a, b) => a.index - b.index);
    return {
      stale: true,
      preview: result.preview,
      error:
        `Work appeared since this preview was made, and applying it would now also affect: ${extra.join(', ')}. ` +
        'Nothing was applied. Review the updated preview and approve again if that is still what you want.',
    };
  }
  if (result.preview.length === 0) return { error: 'No changes were selected, so nothing was applied.' };

  let backupFile: string;
  try {
    backupFile = backup('ai-plan');
  } catch (err) {
    return {
      error: `Not applied: the safety backup of your current company could not be saved (${err instanceof Error ? err.message : 'write failed'}). Free some disk space or fix the data folder, then approve again.`,
    };
  }

  const undo = snapshotOf(store.state, plan.request);
  try {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const tmp = `${undoFile(dataDir)}.tmp`;
    writeFileSync(tmp, JSON.stringify(undo), { mode: 0o600 });
    renameSync(tmp, undoFile(dataDir));
  } catch {
    // Undo is best-effort beside the backup file, which is the hard guarantee.
  }

  store.state.companyName = result.state.companyName;
  store.state.defaultModelId = result.state.defaultModelId;
  store.state.theme = result.state.theme;
  store.state.themePresets = result.state.themePresets;
  store.state.departments = result.state.departments;
  store.state.employees = reconcileEmployees(store.state.employees, result.state.employees);
  store.state.routines = reconcileRoutines(store.state.routines, result.state.routines);
  // Tasks whose employee/department moved with the plan keep the
  // simulated department/confidential stamps (move/delete cascades).
  const simTasks = new Map(result.state.tasks.map((t) => [t.id, t]));
  for (const task of store.state.tasks) {
    const simTask = simTasks.get(task.id);
    if (!simTask) continue;
    task.departmentId = simTask.departmentId;
    task.confidential = simTask.confidential;
    if (simTask.status === 'failed' && task.status !== 'failed' && simTask.error?.startsWith('Cancelled:')) {
      task.status = 'failed';
      task.error = simTask.error;
      task.updatedAt = simTask.updatedAt;
    }
  }
  for (const approval of store.state.approvals) {
    const simApproval = result.state.approvals.find((a) => a.id === approval.id);
    if (simApproval && approval.status === 'pending' && simApproval.status === 'rejected') {
      approval.status = 'rejected';
      approval.decidedAt = simApproval.decidedAt;
    }
  }
  undo.appliedFingerprint = companyFingerprint(store.state);
  try {
    const tmp = `${undoFile(dataDir)}.tmp`;
    writeFileSync(tmp, JSON.stringify(undo), { mode: 0o600 });
    renameSync(tmp, undoFile(dataDir));
  } catch {
    /* undo stays best-effort beside the backup file */
  }
  store.audit(
    'architect.applied',
    `AI plan approved by the boss (${result.preview.length} change(s), brain ${plan.brainName}): "${plan.request.slice(0, 200)}" (backup data/backups/${backupFile})`,
  );
  store.save();
  dropPlan(plan.id);
  const taskNotes = runTaskOps(result);
  return { ok: true, applied: result.preview.length, backupFile, taskNotes };
}

/** Restore the company slices from before the latest AI plan. */
export function undoLastPlan(
  store: Store,
  dataDir: string,
  backup: (label: string) => string,
): { ok: true; request: string; at: string } | { error: string } {
  const undo = readUndo(dataDir);
  if (!undo) return { error: 'There is no AI change to undo.' };
  if (undo.appliedFingerprint && companyFingerprint(store.state) !== undo.appliedFingerprint) {
    return {
      error:
        'The company has changed since that AI plan was applied, so undoing would also wipe those later changes. Nothing was undone — edit manually, or restore the safety backup from before the plan.',
    };
  }
  const employeeIds = new Set(undo.employees.map((e) => e.id));
  const departmentIds = new Set(undo.departments.map((d) => d.id));
  const stranded = store.state.tasks.filter(
    (t) => isActiveTask(t) && (!employeeIds.has(t.employeeId) || !departmentIds.has(t.departmentId)),
  );
  if (stranded.length > 0) {
    return {
      error: `Undo would strand ${stranded.length} task(s) still in progress (${stranded.map((t) => `"${t.title}"`).join(', ')}). Let them finish or cancel them first, then undo.`,
    };
  }
  try {
    backup('ai-undo');
  } catch (err) {
    return {
      error: `Undo not applied: the safety backup could not be saved (${err instanceof Error ? err.message : 'write failed'}).`,
    };
  }
  store.state.companyName = undo.companyName;
  store.state.defaultModelId = undo.defaultModelId;
  store.state.theme = undo.theme;
  store.state.themePresets = undo.themePresets;
  store.state.departments = undo.departments;
  store.state.employees = reconcileEmployees(store.state.employees, undo.employees);
  store.state.routines = reconcileRoutines(store.state.routines, undo.routines);
  store.audit('architect.undone', `Undid the AI plan "${undo.request.slice(0, 200)}" from ${undo.at}`);
  store.save();
  try {
    unlinkSync(undoFile(dataDir));
  } catch {
    /* already gone */
  }
  return { ok: true, request: undo.request, at: undo.at };
}
