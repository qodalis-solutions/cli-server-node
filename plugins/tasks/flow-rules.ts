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
        commentAction?: 'added' | 'edited' | 'deleted';
        /** Who changed the task: a flow's step carries `flowId` (and the run). */
        actor?: { id?: string; flowId?: string; runId?: string } | null;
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
    if (on === 'commented' && event.data.commentAction !== undefined && event.data.commentAction !== 'added') return { start: false, reason: 'event' };
    if (on === 'moved') {
        // The event names the status by id (never by name: an event carries no values); its name is the project's status of that id
        if (config.toStatus !== undefined && looseName(statuses.find((s) => s.id === event.data.toStatusId)?.name ?? '') !== looseName(config.toStatus)) return { start: false, reason: 'status' };
        if (config.toCategory !== undefined && event.data.toCategory !== config.toCategory) return { start: false, reason: 'category' };
    }
    if (event.data.actor?.flowId !== undefined && event.data.actor.flowId === flowId) return { start: false, reason: 'self' };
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

export type WaitResolution = { resolved: false } | { resolved: true; port: 'out' | 'deleted' };

/**
 * What an event does to a wait: `task:deleted` (or a task that cannot be read any more) leaves by `deleted`; `task:moved` and `task:updated` leave
 * by `out` when the task, read as it is now, has reached the target; anything else keeps waiting. `current` is the task now, null when it is gone.
 */
export function waitResolution(target: WaitTarget, eventType: string, current: { status: { name: string; category: string } } | null): WaitResolution {
    if (eventType === 'task:deleted') return { resolved: true, port: 'deleted' };
    if (eventType !== 'task:moved' && eventType !== 'task:updated') return { resolved: false };
    if (current === null) return { resolved: true, port: 'deleted' };
    return waitReached(target, current.status) ? { resolved: true, port: 'out' } : { resolved: false };
}
