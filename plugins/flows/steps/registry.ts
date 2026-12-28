import type { FlowJsonSchema, FlowStepType } from '@qodalis/cli-server-abstractions';
import type { CliPluginCommandExecutor, GuardedFetchFn, ICliCache, ICliEventBus, ICliNotifications } from '@qodalis/cli-server-abstractions';
import { createCacheInvalidateStep } from './cache-invalidate';
import { withStepCache } from './step-cache';
import { createCommandStep } from './command';
import { CONTROL_EXECUTORS } from './control';
import { createHttpStep } from './http';
import { createNotifyStep } from './notify';
import { createPublishEventStep, type PublishEventStepDeps } from './publish-event';

type Schema = Record<string, unknown>;

export interface FlowStepCatalogEntry {
    type: string;
    title: string;
    group: string;
    icon?: string;
    description?: string;
    /** The ports of the default config (`control.switch` answers `["default"]`). */
    ports: string[];
    configSchema: FlowJsonSchema;
    outputSchema?: FlowJsonSchema;
    requiredPermissions: string[];
    /** A custom action's own permission list (absent for other types). */
    actionPermissions?: string[];
    /** The step renders `{{ secrets.NAME }}` in its settings (a form offers the server's secrets). */
    secrets?: true;
    available: boolean;
    /** Why a type is not available, when it says. */
    unavailableReason?: string;
    /** `flows` for the built-in types, else the plugin that added it. */
    plugin: string;
}

/** The step types flows can use: the built-in ones, and those plugins and the host add. */
export class FlowStepRegistry {
    private readonly steps = new Map<string, { step: FlowStepType; plugin: string }>();

    /** Adds a type, or replaces the one of the same name (a plugin collected again after `server:plugins-changed`). */
    register(step: FlowStepType, plugin = 'flows'): void {
        this.steps.set(step.type, { step, plugin });
        this.changes++;
    }

    unregister(type: string): boolean {
        this.changes++;
        return this.steps.delete(type);
    }

    private changes = 0;

    /**
     * Changes with every registration and with the availability of any type (the notify type follows its service), so a
     * catalog built for one signature is good until the next: the `ETag` of `GET /steps` is derived from it.
     */
    signature(): string {
        let out = String(this.changes);
        for (const { step } of this.steps.values()) out += (step.available?.() ?? true) ? '1' : '0';
        return out;
    }

    get(type: string): FlowStepType | undefined {
        return this.steps.get(type)?.step;
    }

    has(type: string): boolean {
        return this.steps.has(type);
    }

    pluginOf(type: string): string | undefined {
        return this.steps.get(type)?.plugin;
    }

    /** The type is registered and `available` (a type whose plugin is gone is listed but cannot be used). */
    isAvailable(type: string): boolean {
        const step = this.get(type);
        return !!step && (step.available?.() ?? true);
    }

    /** The output ports of a type for a config. */
    ports(type: string, config: Record<string, unknown> = {}): string[] {
        const step = this.get(type);
        if (!step) return [];
        return typeof step.ports === 'function' ? step.ports(config) : [...step.ports];
    }

    /** The ports a node can have: its type's, plus `error` unless it is a trigger, `control.end` or `control.fail`. */
    nodePorts(type: string, config: Record<string, unknown> = {}): string[] {
        const step = this.get(type);
        if (!step) return [];
        const ports = this.ports(type, config);
        return step.group === 'trigger' || type === 'control.end' || type === 'control.fail' ? ports : [...ports, 'error'];
    }

    /** `GET /flows/steps`: every type, sorted by group then type. */
    catalog(): FlowStepCatalogEntry[] {
        return [...this.steps.values()]
            .map(({ step, plugin }): FlowStepCatalogEntry => ({
                type: step.type,
                title: step.title,
                group: step.group,
                ...(step.icon ? { icon: step.icon } : {}),
                ...(step.description ? { description: step.description } : {}),
                ports: this.ports(step.type, {}),
                configSchema: step.configSchema,
                ...(step.outputSchema ? { outputSchema: step.outputSchema } : {}),
                requiredPermissions: [...(step.requiredPermissions ?? [])],
                ...(step.actionPermissions ? { actionPermissions: [...step.actionPermissions] } : {}),
                ...(step.secrets ? { secrets: true as const } : {}),
                available: step.available?.() ?? true,
                ...(step.unavailableReason?.() ? { unavailableReason: step.unavailableReason() } : {}),
                plugin,
            }))
            .sort((a, b) => a.group.localeCompare(b.group) || a.type.localeCompare(b.type));
    }
}

// ---------------------------------------------------------------------------------------------------------------------
// Built-in types

const str = (title: string, extra: Schema = {}): Schema => ({ type: 'string', title, ...extra });
const objectSchema = (properties: Record<string, Schema>, required: string[] = []): Schema => ({ type: 'object', properties, ...(required.length ? { required } : {}) });


/** The `cache` option of `action.http` (GET) and `action.command` (contract 35.6): the key is a template (an expression's value goes in `{{ }}`), the entry lives `ttlSeconds`. */
const stepCacheSchema = (): Schema => ({
    type: 'object',
    title: 'Cache the result',
    description: 'Keeps a successful result under the key for ttlSeconds (1 to 86400): the same key answers from the cache without the call, with `cached: true` in the output. The key is evaluated per run; the entries of a flow are dropped when it is published again, disabled or deleted. HTTP: GET only',
    properties: {
        key: str('Key', { description: 'A template, for example {{ trigger.input.code }}; text around a single placeholder keeps the key text' }),
        ttlSeconds: { type: 'integer', title: 'Lifetime (seconds)', minimum: 1, maximum: 86400 },
    },
    required: ['key', 'ttlSeconds'],
});

/** What the built-in action steps need. A type whose dependency is missing is `available: false` with the reason. */
export interface BuiltInStepDeps {
    executor?: CliPluginCommandExecutor;
    http?: { fetch?: GuardedFetchFn; allowedHosts: () => string[] };
    eventBus?: ICliEventBus;
    catalog?: PublishEventStepDeps['catalog'];
    notifications?: () => ICliNotifications | undefined;
    /** The view of the cache namespace `flows.steps` that keeps step results (the `cache` option of `action.http` and `action.command`); undefined: the option is ignored. */
    stepCache?: () => ICliCache | undefined;
    /** The key the step results' entry keys are keyed with (contract 39); without it the `cache` option is ignored. */
    stepCacheKey?: () => Promise<Buffer | undefined>;
    /** The server's cache service for the `cache.invalidate` step; the type is unavailable without it. */
    cacheService?: () => ICliCache | undefined;
    /** The plugin option `cacheNamespaces`. */
    cacheNamespaces?: () => string[];
}

export interface BuiltInStepOptions {
    /** `trigger.schedule` is available only with the jobs plugin (default: available). */
    scheduleAvailable?: () => boolean;
    /**
     * The action steps' dependencies. Without `deps` (a registry made only to validate definitions) the action types are
     * metadata that stays available; with it, a type whose dependency is missing is unavailable.
     */
    deps?: BuiltInStepDeps;
}

/** Registers the metadata of the built-in step types (their `execute` comes with the engine). */
export function registerBuiltInSteps(registry: FlowStepRegistry, options: BuiltInStepOptions = {}): void {
    const trigger = (step: Omit<FlowStepType, 'group' | 'ports'>) => registry.register({ ...step, group: 'trigger', ports: ['out'] });
    trigger({
        type: 'trigger.manual',
        title: 'Manual',
        icon: '▶️',
        description: 'Starts when someone runs the flow: the Console, `flows run`, the API, MCP or a job',
        configSchema: objectSchema({
            params: { type: 'array', title: 'Parameters', description: 'What a run is asked for (name, title, type, required, default, options): the values arrive as trigger.input. Instead of an input schema', items: { type: 'object', additionalProperties: true } },
            inputSchema: { type: 'object', title: 'Input schema', description: 'The schema (subset) the run input is checked against; not together with parameters' },
        }),
    });
    trigger({
        type: 'trigger.event',
        title: 'Event',
        icon: '⚡',
        description: 'Starts when a matching event is published and the filter is true',
        configSchema: objectSchema(
            {
                event: str('Event', { format: 'event-type', choices: { provider: 'event-types', allowCustom: true }, description: 'An exact event type, or `ns:*`' }),
                filter: str('Filter', { format: 'expression', description: 'An expression over { event, data, id, timestamp, source }' }),
            },
            ['event'],
        ),
    });
    trigger({
        type: 'trigger.schedule',
        title: 'Schedule',
        icon: '⏰',
        description: 'Starts when the time comes (needs the jobs plugin)',
        configSchema: objectSchema(
            {
                cron: str('Cron', { format: 'cron', description: '5 fields: minute hour day-of-month month day-of-week' }),
                timeZone: str('Time zone', { format: 'time-zone', choices: { provider: 'time-zones', allowCustom: true }, description: 'An IANA time zone, UTC by default' }),
                input: { type: 'object', title: 'Input', description: 'Fixed values passed to every run as trigger.input (the run also gets scheduledAt)' },
            },
            ['cron'],
        ),
        ...(options.scheduleAvailable ? { available: options.scheduleAvailable } : {}),
    });
    trigger({
        type: 'trigger.webhook',
        title: 'Webhook',
        icon: '🪝',
        description: 'Starts when `POST /api/qcli/flows/hooks/<token>` is called (the token is the credential; `GET /flows/{id}/webhook` shows it to who may edit). The JSON body is trigger.data, the headers trigger.headers',
        configSchema: objectSchema({
            secret: str('Secret', { description: 'Optional: calls must carry X-Signature: sha256=<hmac of the body>. Write {{ secrets.NAME }} to use a secret of the server' }),
        }),
    });

    registry.register({
        type: 'control.set',
        title: 'Set variables',
        group: 'control',
        icon: '📝',
        description: 'Sets variables: the rendered values are merged into `vars`',
        ports: ['out'],
        inline: true,
        configSchema: objectSchema({ values: { type: 'object', title: 'Values', description: 'Name to value; strings are templates' } }, ['values']),
        outputSchema: { type: 'object' },
    });
    registry.register({
        type: 'control.if',
        title: 'If',
        group: 'control',
        icon: '🔀',
        description: 'Follows `true` or `false` by the truthiness of the condition',
        ports: ['true', 'false'],
        inline: true,
        configSchema: objectSchema({ condition: str('Condition', { format: 'expression' }) }, ['condition']),
        outputSchema: objectSchema({ result: { type: 'boolean' } }),
    });
    registry.register({
        type: 'control.switch',
        title: 'Switch',
        group: 'control',
        icon: '🔱',
        description: 'Follows the case equal to the value\'s text, else `default`',
        ports: (config) => {
            const cases = Array.isArray(config?.cases) ? (config.cases as unknown[]).filter((c): c is string => typeof c === 'string') : [];
            return [...new Set(cases)].map((c) => `case:${c}`).concat('default');
        },
        inline: true,
        configSchema: objectSchema({ value: str('Value', { format: 'expression' }), cases: { type: 'array', title: 'Cases', items: { type: 'string' } } }, ['value', 'cases']),
        outputSchema: objectSchema({ matched: { type: 'string' } }),
    });
    registry.register({
        type: 'control.wait',
        title: 'Wait',
        group: 'control',
        icon: '⏳',
        description: 'Waits for a duration, or until a time (at most 30 days); exactly one of the two',
        ports: ['out'],
        configSchema: objectSchema({
            duration: str('Duration', { format: 'duration', description: 'For example 30s, 5m, 1.5h' }),
            until: str('Until', { description: 'A template giving an ISO time' }),
        }),
        outputSchema: objectSchema({ resumedAt: { type: 'string' } }),
    });
    registry.register({
        type: 'control.end',
        title: 'End',
        group: 'control',
        icon: '🏁',
        description: 'Completes the run with this output',
        ports: [],
        inline: true,
        configSchema: objectSchema({ output: { title: 'Output', description: 'Any JSON value; strings are templates' } }),
    });
    registry.register({
        type: 'control.fail',
        title: 'Fail',
        group: 'control',
        icon: '🛑',
        description: 'Fails the run with `{ code: "failed", message }`',
        ports: [],
        inline: true,
        configSchema: objectSchema({ message: str('Message') }, ['message']),
    });

    registry.register({
        type: 'action.command',
        secrets: true,
        title: 'Run a command',
        group: 'action',
        icon: '💻',
        description: 'Runs a terminal command as the flow; a non-zero exit is the error `command_failed`',
        ports: ['out'],
        requiredPermissions: ['commands:execute'],
        configSchema: objectSchema({ command: str('Command', { format: 'command' }), cache: stepCacheSchema() }, ['command']),
        outputSchema: objectSchema({ exitCode: { type: 'integer' }, outputs: { type: 'array' }, text: { type: 'string' }, cached: { type: 'boolean', description: 'true when the result came from the cache' } }),
    });
    registry.register({
        type: 'action.http',
        secrets: true,
        title: 'HTTP request',
        group: 'action',
        icon: '🌐',
        description: 'Calls an HTTP API (public hosts only; `httpAllowedHosts` narrows them)',
        ports: ['out'],
        requiredPermissions: ['http:request'],
        configSchema: objectSchema(
            {
                method: str('Method', { enum: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'], default: 'GET' }),
                url: str('URL'),
                headers: { type: 'object', title: 'Headers' },
                body: { title: 'Body', description: 'A string is sent as is, anything else as JSON' },
                expectStatus: { type: 'array', title: 'Expected status', description: 'Codes or classes such as 200, "2xx"; default 2xx', items: { type: 'string' } },
                cache: stepCacheSchema(),
            },
            ['url'],
        ),
        outputSchema: objectSchema({ status: { type: 'integer' }, headers: { type: 'object' }, body: {}, truncated: { type: 'boolean' }, cached: { type: 'boolean', description: 'true when the result came from the cache' } }),
    });
    registry.register({
        type: 'cache.invalidate',
        title: 'Invalidate the cache',
        group: 'action',
        icon: '🧹',
        description: 'Deletes cache entries of a namespace by tag and by key: `flows.steps` (the results kept by the `cache` option of steps) or a namespace named in the plugin option `cacheNamespaces`. At most 50 tags and 50 keys; the flow must grant flows:cache',
        ports: ['out'],
        requiredPermissions: ['flows:cache'],
        configSchema: objectSchema(
            {
                namespace: str('Namespace', { verbatim: true, choices: { provider: 'flows.cache-namespaces' }, description: 'flows.steps, or a namespace of the option cacheNamespaces; written out, not a template' }),
                tags: { type: 'array', title: 'Tags', description: 'Tags of the namespace; every entry with one is deleted (at most 50)', items: { type: 'string' } },
                keys: { type: 'array', title: 'Keys', description: 'Keys of the namespace (at most 50)', items: { type: 'string' } },
            },
            ['namespace'],
        ),
        outputSchema: objectSchema({ namespace: { type: 'string' }, deleted: { type: 'integer' } }),
    });
    registry.register({
        type: 'action.publishEvent',
        title: 'Publish an event',
        group: 'action',
        icon: '📣',
        description: 'Publishes an event on the server\'s bus (source `flows`)',
        ports: ['out'],
        requiredPermissions: ['events:publish'],
        configSchema: objectSchema({ event: str('Event', { format: 'event-type', choices: { provider: 'event-types', allowCustom: true } }), data: { type: 'object', title: 'Data' }, delaySeconds: { type: 'number', title: 'Delay (seconds)', description: 'Deliver the event after this many seconds, at most 7 days: it waits in the scheduled events store until it is due', minimum: 0, maximum: 604800 } }, ['event']),
        outputSchema: objectSchema({ id: { type: 'string' }, notBefore: { type: 'string' } }),
    });
    registry.register({
        type: 'action.notify',
        title: 'Notify',
        group: 'action',
        icon: '🔔',
        description: 'Creates a system notification with the key `flows:<flowId>:<nodeId>`',
        ports: ['out'],
        configSchema: objectSchema(
            {
                severity: str('Severity', { enum: ['info', 'warning', 'error'], default: 'info' }),
                title: str('Title'),
                message: str('Message', { format: 'multiline' }),
                link: str('Link'),
                requiredPermission: str('Required permission', { format: 'permission', choices: { provider: 'permissions', allowCustom: true } }),
            },
            ['title', 'message'],
        ),
        outputSchema: objectSchema({ key: { type: 'string' } }),
    });
    registry.register({
        type: 'action.log',
        title: 'Write to the log',
        group: 'action',
        icon: '📜',
        description: 'Writes a line to the server log (source flows) and to the run\'s step row',
        ports: ['out'],
        inline: true,
        configSchema: objectSchema(
            {
                level: str('Level', { enum: ['debug', 'info', 'warning', 'error'], default: 'info' }),
                message: str('Message', { description: 'A template' }),
                data: { type: 'object', title: 'Data', description: 'Values to log with the message; strings are templates' },
            },
            ['message'],
        ),
        outputSchema: objectSchema({ level: { type: 'string' }, message: { type: 'string' }, data: { type: 'object' } }),
    });
    registry.register({
        type: 'control.assert',
        title: 'Check',
        group: 'control',
        icon: '✅',
        description: 'Continues when the condition is true; otherwise fails the step with `check_failed` (the error branch or the run decides)',
        ports: ['out'],
        inline: true,
        configSchema: objectSchema({ condition: str('Condition', { format: 'expression' }), message: str('Message', { description: 'What a failure says' }) }, ['condition']),
        outputSchema: objectSchema({ result: { type: 'boolean' } }),
    });
    registry.register({
        type: 'control.subflow',
        title: 'Run a flow',
        group: 'control',
        icon: '🔁',
        description: 'Starts another flow with this input. With `wait` (default) the step ends with that run\'s output, or fails with `subflow_failed`; cancelling this run cancels it. Counts against the depth limit of flows that start flows',
        ports: ['out'],
        requiredPermissions: ['flows:run'],
        configSchema: objectSchema({ flow: str('Flow', { format: 'flow', choices: { provider: 'flows' } }), input: { type: 'object', title: 'Input', description: 'Strings are templates' }, wait: { type: 'boolean', title: 'Wait', default: true } }, ['flow']),
        outputSchema: { type: 'object' },
    });
    registry.register({
        type: 'control.loop',
        title: 'For each',
        group: 'control',
        icon: '🔂',
        description: 'Goes through a list, one item at a time: leaves by `each` with `vars.<as>` and `vars.<as>_index` set (lead the body back to this step), then by `done` with `{ count }`. At most 1,000 items; every pass counts toward the run\'s step limit',
        ports: ['each', 'done'],
        inline: true,
        configSchema: objectSchema({ items: str('Items', { format: 'expression', description: 'An expression giving a list' }), as: str('Variable', { description: 'The variable name of the current item (default item)', default: 'item' }) }, ['items']),
        outputSchema: objectSchema({ index: { type: 'integer' }, count: { type: 'integer' } }),
    });
    registry.register({
        type: 'control.waitForEvent',
        title: 'Wait for an event',
        group: 'control',
        icon: '📡',
        description: 'Waits until an event matches (a type or `ns:*`, the `match` values and the filter, an expression over `event`), at most `timeout` (30 days at most); then leaves by `out` with `{ event }`, or by `timeout`',
        ports: ['out', 'timeout'],
        configSchema: objectSchema(
            {
                event: str('Event', { format: 'event-type', choices: { provider: 'event-types', allowCustom: true }, description: 'An exact event type, or `ns:*`' }),
                match: { type: 'object', title: 'Match', description: 'Event paths and the values they must equal, for example data.jobId: abc; the values are templates rendered when the wait starts, compared by equality when an event arrives', additionalProperties: true },
                filter: str('Filter', { format: 'event-filter', description: 'An expression over { event: { type, id, data, timestamp, source }, data }; written without braces' }),
                timeout: str('Timeout', { format: 'duration', description: 'How long to wait, for example 30m or 2d (at most 30 days)' }),
            },
            ['event', 'timeout'],
        ),
        outputSchema: objectSchema({ event: { type: 'object' } }),
    });
    const deps = options.deps;
    if (deps) {
        const attach = (type: string, ready: boolean, reason: string, execute: () => FlowStepType['execute']) => {
            const step = registry.get(type);
            if (!step) return;
            registry.register(ready ? { ...step, execute: execute() } : { ...step, available: () => false, unavailableReason: () => reason }, 'flows');
        };
        const stepCache = { cache: () => deps.stepCache?.(), key: async () => deps.stepCacheKey?.() };
        attach('action.command', !!deps.executor, 'the server has no command executor (commands.executor)', () => withStepCache(createCommandStep({ executor: deps.executor! }), stepCache, 'command'));
        attach('action.http', !!deps.http, 'the HTTP step is not configured', () => withStepCache(createHttpStep(deps.http!), stepCache, 'http'));
        // The cache service may come up after the types are registered: the type follows it
        const invalidateStep = registry.get('cache.invalidate');
        if (invalidateStep) {
            const execute = createCacheInvalidateStep({ cache: () => deps.cacheService?.(), namespaces: () => deps.cacheNamespaces?.() ?? [] });
            registry.register({ ...invalidateStep, execute, available: () => !!deps.cacheService?.(), unavailableReason: () => (deps.cacheService?.() ? undefined : 'the server has no cache service') }, 'flows');
        }
        attach('action.publishEvent', !!deps.eventBus, 'the server has no event bus', () => createPublishEventStep({ eventBus: deps.eventBus!, catalog: deps.catalog }));
        // Notifications may come up after the types are registered: the type follows the service
        const notifyStep = registry.get('action.notify');
        if (notifyStep) {
            const execute = createNotifyStep({ notifications: deps.notifications ?? (() => undefined) });
            registry.register({ ...notifyStep, execute, available: () => !!deps.notifications?.(), unavailableReason: () => (deps.notifications?.() ? undefined : 'the server has no notifications service') }, 'flows');
        }
    }
    for (const [type, execute] of Object.entries(CONTROL_EXECUTORS)) {
        const step = registry.get(type);
        if (step) registry.register({ ...step, execute }, 'flows');
    }
}
