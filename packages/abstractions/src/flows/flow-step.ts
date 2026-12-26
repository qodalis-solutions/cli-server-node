import type { CliCaller } from '../cli-caller';
import type { CliPluginLogger } from '../plugin-entry';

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
    execute?(ctx: FlowStepContext): Promise<FlowStepResult>;
}

/** What a signal delivers to a waiting step: the port it leaves by, its output and variables. */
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
