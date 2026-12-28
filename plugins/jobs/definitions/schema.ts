import { camelToSnake } from '@qodalis/cli-server-abstractions';
import { isActionKind } from './model';

export interface JobKindInfo {
    type: string;
    title: string;
    /** The step type's group ("Jobs", "Messaging", "action"); absent for the built-in kinds. */
    group?: string;
    /** What a job of this kind must be allowed to do: the Console adds it to the job's permissions when the kind is chosen. */
    requiredPermissions: string[];
    /** The JSON Schema subset of the kind's settings; property names are the keys of `run` (of `run.with` for a flows step type). */
    configSchema: Record<string, unknown>;
    available: boolean;
    /** The kind's settings may read `{{ secrets.NAME }}` (the Console then offers the server's secrets); only with the flows plugin. */
    secrets?: true;
}

export interface FlowStepKindSource {
    type: string;
    title: string;
    group: string;
    ports: string[];
    available: boolean;
    requiredPermissions?: string[];
    configSchema: Record<string, unknown>;
    secrets?: boolean;
}

const COMMAND_KIND: JobKindInfo = {
    type: 'command',
    title: 'Command',
    available: true,
    requiredPermissions: [],
    configSchema: {
        type: 'object',
        required: ['commands'],
        properties: {
            commands: { type: 'array', items: { type: 'string', format: 'command' }, title: 'Commands', description: 'Command lines, run one after the other' },
            continueOnError: { type: 'boolean', title: 'Continue when a command fails' },
        },
    },
};

const HTTP_KIND: JobKindInfo = {
    type: 'http',
    title: 'HTTP request',
    available: true,
    requiredPermissions: ['http:request'],
    configSchema: {
        type: 'object',
        required: ['url'],
        properties: {
            method: { type: 'string', enum: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD'], default: 'GET', title: 'Method' },
            url: { type: 'string', title: 'URL' },
            headers: { type: 'object', additionalProperties: { type: 'string' }, title: 'Headers' },
            body: { type: 'string', format: 'multiline', title: 'Body' },
            expectStatus: { type: 'array', items: { type: 'string' }, title: 'Expected status', description: 'Statuses or classes such as 200 or 2xx (default 2xx)' },
        },
    },
};

const FLOW_KIND: JobKindInfo = {
    type: 'flow',
    title: 'Flow',
    available: false,
    requiredPermissions: ['flows:run'],
    configSchema: {
        type: 'object',
        required: ['flow'],
        properties: {
            flow: { type: 'string', title: 'Flow', description: 'The name of a flow' },
            input: { type: 'object', title: 'Input' },
            wait: { type: 'boolean', default: true, title: 'Wait for the run to end' },
        },
    },
};

/**
 * The kinds a job may run on this server: command, http, flow (`available` only with the flows plugin) and, with it, every
 * available step type of its registry that is an action: the port `out` (and `error`), never a trigger or control step, and not
 * `action.command` or `action.http` (they are the kinds `command` and `http`).
 */
export function jobKinds(flowsInstalled: boolean, steps: FlowStepKindSource[] = []): JobKindInfo[] {
    // The two kinds that send a value out of the process read `secrets` once the flows plugin is there
    const secrets = flowsInstalled ? { secrets: true as const } : {};
    const kinds: JobKindInfo[] = [{ ...COMMAND_KIND, ...secrets }, { ...HTTP_KIND, ...secrets }, { ...FLOW_KIND, available: flowsInstalled }];
    if (flowsInstalled) {
        for (const step of steps) {
            if (!step.available || !isActionKind(step.type, step.ports)) continue;
            kinds.push({ type: step.type, title: step.title, group: step.group, requiredPermissions: step.requiredPermissions ?? [], configSchema: step.configSchema, available: true, ...(step.secrets ? { secrets: true as const } : {}) });
        }
    }
    return kinds;
}

const snakeProps = (schema: Record<string, unknown>): Record<string, unknown> => {
    const properties = (schema.properties ?? {}) as Record<string, unknown>;
    return Object.fromEntries(Object.entries(properties).map(([k, v]) => [camelToSnake(k), v]));
};

/** The JSON Schema (draft 2020-12) of one job document as YAML (snake_case keys): one `run` shape per kind. */
export function jobYamlSchema(kinds: JobKindInfo[]): Record<string, unknown> {
    const runs = kinds
        .filter((k) => k.available)
        .map((k) => {
            const builtIn = ['command', 'http', 'flow'].includes(k.type);
            const required = ((k.configSchema.required as string[] | undefined) ?? []).map(camelToSnake);
            return {
                title: k.title,
                type: 'object',
                properties: { type: { const: k.type }, ...(builtIn ? snakeProps(k.configSchema) : { with: { type: 'object', properties: (k.configSchema.properties ?? {}) as Record<string, unknown>, ...(required.length ? { required: ((k.configSchema.required as string[]) ?? []) } : {}), additionalProperties: false } }) },
                required: ['type', ...(builtIn ? required : [])],
                additionalProperties: false,
            };
        });
    return {
        $schema: 'https://json-schema.org/draft/2020-12/schema',
        title: 'Qodalis job',
        description: 'A job defined at runtime: when it runs, what it runs and as whom',
        type: 'object',
        required: ['name', 'run'],
        additionalProperties: false,
        properties: {
            name: { type: 'string', pattern: '^[a-z][a-z0-9-]{0,59}$', description: 'Unique among runtime jobs' },
            title: { type: 'string', maxLength: 200 },
            description: { type: 'string', maxLength: 2000 },
            enabled: { type: 'boolean', default: true },
            schedule: { type: 'string', format: 'cron', description: 'A 5-field cron expression' },
            time_zone: { type: 'string', description: 'An IANA time zone, with schedule' },
            interval: { type: 'string', description: 'A duration of at least 10s, such as 15m' },
            on_event: { type: 'string', description: 'An event type, or a namespace such as user:*' },
            filter: { type: 'string', format: 'expression', description: 'An expression over the event; needs the flows plugin' },
            permissions: { type: 'array', items: { type: 'string' }, description: 'What the job may do: it runs as job:<name>' },
            params: {
                type: 'array',
                maxItems: 30,
                description: 'What a trigger or test may give the job; every text of run is a template that reads them as params.<name>',
                items: {
                    type: 'object',
                    required: ['name', 'type'],
                    additionalProperties: false,
                    properties: {
                        name: { type: 'string', pattern: '^[a-z][a-zA-Z0-9_]{0,39}$' },
                        title: { type: 'string' },
                        description: { type: 'string' },
                        type: { type: 'string', enum: ['string', 'text', 'number', 'boolean', 'select', 'json'] },
                        required: { type: 'boolean' },
                        default: {},
                        options: { type: 'array', items: { type: 'string' } },
                    },
                },
            },
            run: { oneOf: runs },
            retry: {
                type: 'object',
                additionalProperties: false,
                properties: { times: { type: 'integer', minimum: 0, maximum: 10 }, delay: { type: 'string' }, strategy: { type: 'string', enum: ['fixed', 'linear', 'exponential'] } },
            },
            timeout: { type: 'string', default: '5m', description: 'At most 24h' },
            overlap: { type: 'string', enum: ['skip', 'queue', 'cancel'], default: 'skip' },
            notify_on_failure: { type: 'boolean', default: false },
            group: { type: 'string', maxLength: 64 },
            tags: { type: 'array', items: { type: 'string' } },
        },
    };
}
