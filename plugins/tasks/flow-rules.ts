/**
 * The pure rules of the flows and tasks plugins together (spec section 19): which task events start a flow with the trigger `trigger.task`,
 * when a flow does not start itself, how deep a chain of flows may go, and when `tasks.wait` is satisfied. No store, no clock; the shared
 * vectors (`2026-12-27-tasks-flows-vectors.json`) judge the Node, Python and .NET ports by the same cases.
 */
import { CATEGORIES, looseName, type StatusCategory } from './model';

/** A run started by a task event may itself change tasks, which start more runs: the chain stops here (the sixth run is dropped and logged). */
export const FLOW_TRIGGER_MAX_DEPTH = 5;

export const TRIGGER_ON = ['created', 'moved', 'commented'] as const;
export type TriggerOn = (typeof TRIGGER_ON)[number];

const EVENT_OF: Record<TriggerOn, string> = { created: 'task:created', moved: 'task:moved', commented: 'task:commented' };
export const triggerEventTypes = (on: readonly TriggerOn[]): string[] => on.map((o) => EVENT_OF[o]);

/** The config of the node `trigger.task`. */
export interface TaskTriggerConfig {
    on: TriggerOn[];
    /** The project key. */
    project: string;
    /** Only for `moved`: the status it moved to, by name (the commands' matcher). */
    toStatus?: string;
    /** Only for `moved`: the category it moved to. */
    toCategory?: StatusCategory;
}

export interface ConfigProblem {
    field: string;
    message: string;
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** The problems of a trigger config as written (none: it can be read with {@link readTriggerConfig}). */
export function triggerConfigProblems(config: unknown): ConfigProblem[] {
    const out: ConfigProblem[] = [];
    const c = isObject(config) ? config : {};
    const on = c.on === undefined ? [] : Array.isArray(c.on) ? c.on : [c.on];
    if (!on.length) out.push({ field: 'on', message: 'on is required: one or more of created, moved, commented' });
    for (const o of on) if (!(TRIGGER_ON as readonly unknown[]).includes(o)) out.push({ field: 'on', message: `on must be some of ${TRIGGER_ON.join(', ')}` });
    if (typeof c.project !== 'string' || !c.project.trim()) out.push({ field: 'project', message: 'project is required: the key of a project the flow is a member of' });
    const hasStatus = c.toStatus !== undefined && c.toStatus !== null && c.toStatus !== '';
    const hasCategory = c.toCategory !== undefined && c.toCategory !== null && c.toCategory !== '';
    if (hasStatus && typeof c.toStatus !== 'string') out.push({ field: 'toStatus', message: 'toStatus must be the name of a status' });
    if (hasCategory && !(CATEGORIES as readonly unknown[]).includes(c.toCategory)) out.push({ field: 'toCategory', message: `toCategory must be one of ${CATEGORIES.join(', ')}` });
    if (hasStatus && hasCategory) out.push({ field: 'toCategory', message: 'give toStatus or toCategory, not both' });
    if ((hasStatus || hasCategory) && on.length && !on.includes('moved')) out.push({ field: hasStatus ? 'toStatus' : 'toCategory', message: 'toStatus and toCategory apply to moved: add moved to on' });
    return out;
}

/** The config read from what was written (call {@link triggerConfigProblems} first): `on` as a list without repeats, the project key upper-case. */
export function readTriggerConfig(config: unknown): TaskTriggerConfig {
    const c = isObject(config) ? config : {};
    const list = (c.on === undefined ? [] : Array.isArray(c.on) ? c.on : [c.on]).filter((o): o is TriggerOn => (TRIGGER_ON as readonly unknown[]).includes(o));
    const out: TaskTriggerConfig = { on: TRIGGER_ON.filter((o) => list.includes(o)), project: typeof c.project === 'string' ? c.project.trim().toUpperCase() : '' };
    if (typeof c.toStatus === 'string' && c.toStatus.trim()) out.toStatus = c.toStatus.trim();
    if (typeof c.toCategory === 'string' && (CATEGORIES as readonly string[]).includes(c.toCategory)) out.toCategory = c.toCategory as StatusCategory;
    return out;
}

/** What the rules read of a task event (the event of the bus: its type, how many events deep it is, its data). */
export interface TaskEventLike {
    type: string;
    hops?: number;
    data: {
        projectKey?: string;
        toStatusId?: string | null;
        toCategory?: string | null;
        /** For `task:commented`: what happened to the comment; the trigger `commented` fires for a comment that was added. */
        commentAction?: 'added' | 'edited' | 'deleted' | null;
        /** Who changed the task: a flow's step carries `flowId` (and the run). */
        actor?: { id?: string; flowId?: string | null; runId?: string } | null;
    };
}

export type StartDecision = { start: true } | { start: false; reason: 'event' | 'project' | 'status' | 'category' | 'self' | 'depth' };

/**
 * Whether a task event starts a flow with this trigger config (the membership of the flow in the project is checked separately, with the store):
 * the event is one of `on` (a comment that was edited or deleted is not a `commented`); it is in the project; for `moved`, the status (by name, among the project's `statuses`) or category it moved to; the change was not made by a step of the
 * flow itself (a flow never starts itself; another flow's change does start it); and the chain of flows is not deeper than
 * {@link FLOW_TRIGGER_MAX_DEPTH} (`hops`, the number of events between a person's change and this one).
 */
export function decideTaskTrigger(config: TaskTriggerConfig, flowId: string, event: TaskEventLike, statuses: ReadonlyArray<{ id: string; name: string }> = []): StartDecision {
    const on = TRIGGER_ON.find((o) => EVENT_OF[o] === event.type);
    if (!on || !config.on.includes(on)) return { start: false, reason: 'event' };
    if (String(event.data.projectKey ?? '').toUpperCase() !== config.project.toUpperCase()) return { start: false, reason: 'project' };
    if (on === 'commented' && event.data.commentAction != null && event.data.commentAction !== 'added') return { start: false, reason: 'event' };
    if (on === 'moved') {
        // The event names the status by id (never by name: an event carries no values); its name is the project's status of that id
        if (config.toStatus !== undefined && looseName(statuses.find((s) => s.id === event.data.toStatusId)?.name ?? '') !== looseName(config.toStatus)) return { start: false, reason: 'status' };
        if (config.toCategory !== undefined && event.data.toCategory !== config.toCategory) return { start: false, reason: 'category' };
    }
    if (event.data.actor?.flowId != null && event.data.actor.flowId === flowId) return { start: false, reason: 'self' };
    if ((event.hops ?? 0) >= FLOW_TRIGGER_MAX_DEPTH) return { start: false, reason: 'depth' };
    return { start: true };
}

// ---------------------------------------------------------------------------------------------------------------- tasks.wait

/** What `tasks.wait` waits for: a status by name, or a category (default `done`). */
export interface WaitTarget {
    status?: string;
    category?: StatusCategory;
}

export function waitConfigProblems(config: unknown): ConfigProblem[] {
    const c = isObject(config) ? config : {};
    const out: ConfigProblem[] = [];
    const hasStatus = c.status !== undefined && c.status !== null && c.status !== '';
    const hasCategory = c.category !== undefined && c.category !== null && c.category !== '';
    if (hasStatus && typeof c.status !== 'string') out.push({ field: 'status', message: 'status must be the name of a status' });
    if (hasCategory && !(CATEGORIES as readonly unknown[]).includes(c.category)) out.push({ field: 'category', message: `category must be one of ${CATEGORIES.join(', ')}` });
    if (hasStatus && hasCategory) out.push({ field: 'category', message: 'give status or category, not both' });
    return out;
}

export function waitTarget(config: unknown): WaitTarget {
    const c = isObject(config) ? config : {};
    if (typeof c.status === 'string' && c.status.trim()) return { status: c.status.trim() };
    return { category: typeof c.category === 'string' && (CATEGORIES as readonly string[]).includes(c.category) ? (c.category as StatusCategory) : 'done' };
}

/** Whether a task in this status has reached the target: the status name by the one matcher, or the category. */
export function waitReached(target: WaitTarget, status: { name: string; category: string }): boolean {
    return target.status !== undefined ? looseName(status.name) === looseName(target.status) : status.category === target.category;
}

export type WaitResolution = { resolved: false } | { resolved: true; port: 'out' | 'deleted' } | { resolved: true; error: 'forbidden' };

/** What a `task:moved` event says of where the task went (the status by the name of its id in the project, the category), as it was when it moved. */
export interface MovedTo {
    toCategory?: string | null;
    toStatusName?: string | null;
}

/**
 * What an event does to a wait. `task:deleted` leaves by `deleted`. A task the flow can no longer read (`current` is `'forbidden'`: membership removed,
 * grant revoked) fails the wait with `forbidden`; one that is gone (`current` is null) leaves by `deleted`. `task:moved` is judged by where it moved
 * (`moved`, when given), so a task reopened before the event is processed still counts; otherwise, and for `task:updated`, by the task as it is now
 * (`current`). Anything else keeps waiting.
 */
export function waitResolution(target: WaitTarget, eventType: string, current: { status: { name: string; category: string } } | null | 'forbidden', moved?: MovedTo): WaitResolution {
    if (eventType === 'task:deleted') return { resolved: true, port: 'deleted' };
    if (eventType !== 'task:moved' && eventType !== 'task:updated') return { resolved: false };
    if (current === 'forbidden') return { resolved: true, error: 'forbidden' };
    if (current === null) return { resolved: true, port: 'deleted' };
    if (eventType === 'task:moved' && moved && (moved.toCategory !== undefined || moved.toStatusName !== undefined)) {
        const reached = target.status !== undefined ? looseName(moved.toStatusName ?? '') === looseName(target.status) : moved.toCategory === target.category;
        return reached ? { resolved: true, port: 'out' } : { resolved: false };
    }
    return waitReached(target, current.status) ? { resolved: true, port: 'out' } : { resolved: false };
}

// ---------------------------------------------------------------------------------------------------------------- the prefilter (spec 19.1)

/**
 * The cheap, synchronous part of {@link decideTaskTrigger}, for the flows plugin to call before a flow is counted or admitted: the event is one of `on`,
 * in the project, a comment that was added, a move to the category asked for, and not the flow's own change. It leaves out what needs the store (the
 * name of the status, the membership) and the depth, which the flows plugin judges for the events that pass.
 */
export function taskTriggerPrefilter(config: TaskTriggerConfig, flowId: string, event: TaskEventLike): boolean {
    const on = TRIGGER_ON.find((o) => EVENT_OF[o] === event.type);
    if (!on || !config.on.includes(on)) return false;
    if (String(event.data.projectKey ?? '').toUpperCase() !== config.project.toUpperCase()) return false;
    if (on === 'commented' && event.data.commentAction != null && event.data.commentAction !== 'added') return false;
    if (on === 'moved' && config.toCategory !== undefined && event.data.toCategory !== config.toCategory) return false;
    if (event.data.actor?.flowId != null && event.data.actor.flowId === flowId) return false;
    return true;
}

// ---------------------------------------------------------------------------------------------------------------- run data and publishing (spec 19.1)

/**
 * May a caller read what the runs of a flow hold (input, outputs, variables, error texts)? `tasks:admin` always; otherwise the caller must be able
 * to see every private project the flow is a member of. `flows:admin` does not count here. Each project: `private` and whether the caller sees it.
 */
export function runDataDecision(input: { callerAdmin: boolean; projects: ReadonlyArray<{ private: boolean; callerCanSee: boolean }> }): boolean {
    return input.callerAdmin || input.projects.every((p) => !p.private || p.callerCanSee);
}

type RoleName = 'viewer' | 'member' | 'admin';
const RANK: Record<RoleName, number> = { viewer: 1, member: 2, admin: 3 };

export interface PublishDecision {
    allowed: boolean;
    /** Keys of the projects the caller is refused in and can see. */
    visible: string[];
    /** How many refusals are in projects the caller cannot see (their keys stay unnamed). */
    hidden: number;
    /** The new version grants `tasks:admin` and the caller does not hold it. */
    needsAdmin: boolean;
}

/**
 * May a caller put a version of a flow live (publish, enable, run the draft)? `tasks:admin` always. Otherwise, in each project the flow is a member of,
 * the caller's role must be at least the flow's; a version that grants `tasks:admin` to the flow needs a caller who holds it. `callerRole` is null
 * where the caller cannot see the project.
 */
export function publishDecision(input: { callerAdmin: boolean; flowGrantsAdmin: boolean; projects: ReadonlyArray<{ key: string; flowRole: RoleName; callerRole: RoleName | null }> }): PublishDecision {
    if (input.callerAdmin) return { allowed: true, visible: [], hidden: 0, needsAdmin: false };
    const refused = input.projects.filter((p) => p.callerRole === null || RANK[p.callerRole] < RANK[p.flowRole]);
    const visible = refused.filter((p) => p.callerRole !== null).map((p) => p.key).sort();
    const hidden = refused.length - visible.length;
    return { allowed: refused.length === 0 && !input.flowGrantsAdmin, visible, hidden, needsAdmin: input.flowGrantsAdmin };
}

/** The text of a refusal: the visible projects by key, "and N they cannot see" for the rest. */
export function publishRefusalText(decision: PublishDecision): string {
    if (decision.needsAdmin && !decision.visible.length && !decision.hidden) return 'granting tasks:admin to a flow needs tasks:admin';
    const parts = [...decision.visible, ...(decision.hidden ? [`${decision.visible.length ? 'and ' : ''}${decision.hidden} they cannot see`] : [])];
    return `the flow acts in projects where you do not have its role: ${parts.join(', ').replace(', and ', ' and ')}${decision.needsAdmin ? '; granting tasks:admin to a flow needs tasks:admin' : ''}`;
}

// ---------------------------------------------------------------------------------------------------------------- limits and source references (spec 19.1)

export const DEFAULT_FLOW_TASKS_PER_RUN = 100;
export const DEFAULT_FLOW_TASKS_PER_HOUR = 1000;

/** `limit_reached` when a flow made as many tasks as allowed in the run or in the last hour (0: no limit). The run is judged first. */
export function flowLimitDecision(input: { perRun: number; perHour: number; inRun: number; inHour: number }): { ok: true } | { ok: false; limit: 'run' | 'hour'; max: number } {
    if (input.perRun > 0 && input.inRun >= input.perRun) return { ok: false, limit: 'run', max: input.perRun };
    if (input.perHour > 0 && input.inHour >= input.perHour) return { ok: false, limit: 'hour', max: input.perHour };
    return { ok: true };
}

/** The `sourceRef` of a task or comment a step made: `<runId>:<nodeId>:<visit>`. */
export const flowSourceRef = (runId: string, nodeId: string, visit: number): string => `${runId}:${nodeId}:${visit}`;

/** What a `sourceRef` names: the run (the text before the first `:`; an older task has only the run id) and, from a step, its node and visit. */
export function parseSourceRef(ref: string | null | undefined): { runId: string; nodeId?: string; visit?: number } | null {
    if (typeof ref !== 'string' || !ref) return null;
    const first = ref.indexOf(':');
    if (first < 0) return { runId: ref };
    const runId = ref.slice(0, first);
    if (!runId) return null;
    const last = ref.lastIndexOf(':');
    const visit = Number(ref.slice(last + 1));
    if (last === first || !Number.isInteger(visit) || visit < 0) return { runId };
    return { runId, nodeId: ref.slice(first + 1, last), visit };
}

// ---------------------------------------------------------------------------------------------------------------- the wait's time

export const DEFAULT_WAIT_MS = 7 * 86_400_000;
export const MAX_WAIT_MS = 30 * 86_400_000;
const WAIT_DURATION = /^(\d+(?:\.\d+)?)(ms|s|m|h|d)$/;
const WAIT_UNITS: Record<string, number> = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };

/**
 * The time of `tasks.wait` as a duration text: a number and `ms`, `s`, `m`, `h` or `d` (a fraction is fine, no spaces, no other units, case matters).
 * Absent, null or empty: 7 days. At most 30 days; zero and anything else is an error.
 */
export function parseWaitTimeout(value: unknown): { ms: number } | { error: string } {
    if (value === undefined || value === null || value === '') return { ms: DEFAULT_WAIT_MS };
    const m = WAIT_DURATION.exec(String(value));
    const ms = m ? Number(m[1]) * WAIT_UNITS[m[2]] : NaN;
    if (!Number.isFinite(ms) || ms <= 0) return { error: 'timeout must be a duration such as 30s, 5m or 2d' };
    if (ms > MAX_WAIT_MS) return { error: 'a wait is at most 30 days' };
    return { ms };
}

// ---------------------------------------------------------------------------------------------------------------- refusals shown on the flow

export type TriggerRefusal = { code: 'forbidden' | 'not_member'; message: string };

/**
 * Why a `trigger.task` refuses an event that passed its prefilter for a reason the flow's owner must fix (shown as the flow's last trigger error):
 * the flow is not granted `tasks:use` (`forbidden`), or is not a member of the project its own config names (`not_member`; `tasks:admin` is no membership).
 * The message names only the key from the flow's config, never data of the event. Null: no refusal.
 */
export function taskTriggerRefusal(input: { grantsUse: boolean; member: boolean; project: string }): TriggerRefusal | null {
    if (!input.grantsUse) return { code: 'forbidden', message: 'the flow is not granted tasks:use' };
    if (!input.member) return { code: 'not_member', message: `the flow is not a member of the project ${input.project}` };
    return null;
}
