import type { CliCaller } from '../cli-caller';
import type { CliPluginLogger } from '../plugin-entry';
import type { CliEvent } from '../events/cli-event';

/** A JSON Schema subset (section 7 of the flows contract): `type`, `properties`, `required`, `enum`, `format`, ranges. */
export type FlowJsonSchema = Record<string, unknown>;

/** What expressions and templates read while a flow runs (`trigger`, `steps`, `vars`, `run`, `flow`, `secrets`). */
export interface FlowContext {
    trigger: unknown;
    steps: Record<string, { output?: unknown; error?: { code: string; message: string } }>;
    vars: Record<string, unknown>;
    /** `error`: the last step failure that led to an error branch (it stays until another step fails). */
    run: { id: string; correlationId: string; hops?: number; startedAt?: string; error?: { step: string; code: string; message: string } };
    flow: { id: string; name: string; version: number };
    /** Only while a step's config is rendered. */
    secrets?: Record<string, unknown>;
}

/** A step type of the flow registry: the built-in ones and those plugins add (`<pluginId>.<name>`). */
export interface FlowStepType {
    /** `<group>.<name>`, e.g. `action.http`, `messaging.send`. */
    type: string;
    title: string;
    /** `trigger`, `control`, `action` or a plugin's own heading. */
    group: 'trigger' | 'control' | 'action' | (string & {});
    icon?: string;
    description?: string;
    /** The output ports; a function reads the node's config (`control.switch`). */
    ports: string[] | ((config: Record<string, unknown>) => string[]);
    configSchema: FlowJsonSchema;
    outputSchema?: FlowJsonSchema;
    /** Permissions a flow using the step must grant (`permissions` of the definition). */
    requiredPermissions?: string[];
    /** The root `secrets` exists while this type's settings are rendered (only the steps that send a value out of the process: http, command, messaging, databases). */
    secrets?: boolean;
    /** A custom action's own permission list: inside the action only what the flow or job and this list both hold is held. */
    actionPermissions?: string[];
    /** False hides the type from new flows (a plugin that is gone, a trigger that needs the jobs plugin). */
    available?: () => boolean;
    /** Why the type is not available (shown by the catalog). */
    unavailableReason?: () => string | undefined;
    /** Pure: no side effect, so the engine may run it again without a round trip. */
    inline?: boolean;
    /**
     * The step parks the run on events (`FlowStepContext.events`): the run's end drops its waits, and the run page reads "waiting for an event".
     * A cycle through such a step is not a busy loop.
     */
    parksOnEvents?: boolean;
    /**
     * Extra checks of a node's config when a flow is validated (after the schema): the problems of the values as written (a field whose text has a
     * `{{ }}` template is for the step to skip). Each is reported as `invalid_field` on the node.
     */
    checkConfig?(config: Record<string, unknown>): Array<{ field: string; message: string }>;
    /**
     * For a step that parks on events with `FlowStepContext.events.wait(...)`: judges an event that reached one of its waits (after the wait's
     * `match` and `filter`). Returns the result that resumes the run (its port and output), or undefined to keep waiting. It is looked up by the
     * step type when the event arrives, so a wait survives a restart of the server.
     */
    resolveWait?(event: CliEvent, wait: FlowParkedWait): Promise<FlowSignalResult | undefined> | FlowSignalResult | undefined;
    /**
     * For a trigger type (group `trigger`) a plugin adds: starts runs from events. The type name may be `trigger.<name>` (the one place a plugin
     * uses that prefix). The flows plugin keeps its index of the published flows by the event types {@link FlowEventTriggerSpec.events} gives.
     */
    eventTrigger?: FlowEventTriggerSpec;
    execute?(ctx: FlowStepContext): Promise<FlowStepResult>;
}

/** What a parked step stored for an event wait, handed back to {@link FlowStepType.resolveWait}. */
export interface FlowParkedWait {
    runId: string;
    nodeId: string;
    visit: number;
    flow: { id: string; name: string };
    /** The permissions the run's flow holds. */
    permissions: string[];
    /** What the step gave `events.wait` as `data`. */
    data: unknown;
}

/** One event a parked step waits for. */
export interface FlowEventWaitSpec {
    /** One event type (not a pattern). */
    event: string;
    /** Equal values of `event.<path>` (as the `match` of `control.waitForEvent`), checked before `resolveWait`. */
    match?: Record<string, unknown>;
    /** An expression over the event (as the `filter` of `control.waitForEvent`). */
    filter?: string;
}

/** Event waits for the visit of the step that is running (a step that returns `{ wait: { signal: true, until } }` afterwards). */
export interface FlowStepEvents {
    /**
     * Registers the waits of this visit, replacing those it registered before. They are rows of the store, so they survive a restart and any copy
     * of the server delivers. After `until` (an ISO time) an event no longer resumes the run (the step's own `until` does, by the port `timeout`).
     */
    wait(specs: FlowEventWaitSpec[], options: { until: string; data?: unknown }): Promise<void>;
    /** Drops the waits of this visit (the step found its condition true after registering them). */
    clear(): Promise<void>;
}

/** What a plugin's trigger type says about the events that start its flows. */
export interface FlowEventTriggerSpec {
    /** The event types (exact, or `ns:*`) a flow with this trigger config listens to; an empty list: none. */
    events(config: Record<string, unknown>): string[];
    /** The most events deep (`CliEvent.hops`) that may still start a run; an event as deep or deeper is dropped and logged. Default: the flows plugin's limit. */
    maxHops?: number;
    /**
     * Decides whether one event (of a type {@link events} gave) starts a run of the flow, and with which input; undefined: it does not.
     * May read what it needs (a store); a failure starts nothing and is logged. A refusal the flow's owner must fix (`{ refused }`: `forbidden` for a missing
     * permission, `not_member` for a project it is not a member of) starts nothing and is shown on the flow as its last trigger error; the message names only what
     * the flow's own config names, never data of the event.
     */
    accept(event: CliEvent, config: Record<string, unknown>, flow: { id: string; name: string; permissions: string[] }): Promise<FlowTriggerDecision | undefined> | FlowTriggerDecision | undefined;
    /**
     * A synchronous, pure test of the event against the flow's config, called before the flow is counted or admitted (overlap, queue limits, depth):
     * an event of another project never uses up the flow's slots. False: the event is none of this flow's business. Absent: every event of
     * {@link events} goes on to admission.
     */
    matches?(event: CliEvent, config: Record<string, unknown>, flow: { id: string; name: string }): boolean;
}

/** What a signal delivers to a waiting step: the port it leaves by, its output and variables. */
/** What a plugin trigger's `accept` answers: the run's input, or a refusal the flow's owner must fix. */
export type FlowTriggerDecision = { input: unknown } | { refused: { code: 'forbidden' | 'not_member' | string; message: string } };

export interface FlowSignalResult {
    port: string;
    output?: unknown;
    vars?: Record<string, unknown>;
    /** The wait failed (a task was cancelled): the node fails with this error, so its `on_error` decides. */
    error?: { code: string; message: string };
}

export interface FlowStepContext {
    /** The node's config, templates already rendered and checked against the schema. */
    config: Record<string, unknown>;
    /** The node's config as written, templates not rendered (a step that must know whether a setting was a template). */
    rawConfig?: Record<string, unknown>;
    context: FlowContext;
    /** `<runId>:<nodeId>:<visit>`: the same on a retry or a resume. */
    idempotencyKey: string;
    signal: AbortSignal;
    /** The policy timeout of the node in milliseconds (a step that makes a call passes it on). */
    timeoutMs?: number;
    caller: CliCaller;
    logger: CliPluginLogger;
    now(): Date;
    flow: { id: string; name: string; version: number };
    runId: string;
    nodeId: string;
    /** The visit of the node this run is on (`idempotencyKey` ends with it). */
    visit?: number;
    /** For `control.loop`: the token came from a node of the loop's own body (it goes on with its list), not from outside (it starts over). */
    fromBody?: boolean;
    /**
     * `secrets.<NAME>` for a step that renders templates of its own (a custom action): reading a name resolves it and the
     * engine masks its value in everything the run stores (rows, errors, logs). Undefined when the host has no secrets.
     */
    secrets?: Record<string, unknown>;
    /** True in a debug run (a step that keeps results in the cache reads them there but never stores). */
    debug?: boolean;
    /** Event waits of this visit; present when the host has them (the flows plugin). */
    events?: FlowStepEvents;
}

export type FlowStepResult =
    | { port: string; output?: unknown; vars?: Record<string, unknown> }
    /**
     * Parks the run. `until` resumes it at that time; with `signal: true` it also resumes when `FlowsService.signal` delivers a
     * result (the node then completes by the result's port) and, if `until` passes first, by the port `timeout` with the output
     * `{ timedOut: true }`. Without `until` a signal wait lasts until the signal (or the run's end).
     */
    | { wait: { until?: string; signal?: true; /** Shown as the output of the waiting step row (what the run waits for). */ note?: unknown } }
    | { end: 'completed' | 'failed'; output?: unknown; error?: { code: string; message: string } };

/** A step fails by throwing this (any other exception is the code `step_error`). */
export class FlowStepError extends Error {
    constructor(
        readonly code: string,
        message: string,
        readonly output?: unknown,
    ) {
        super(message);
        this.name = 'FlowStepError';
    }
}
