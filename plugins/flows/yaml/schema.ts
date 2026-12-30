import type { FlowStepCatalogEntry, FlowStepRegistry } from '../steps/registry';
import { camelToSnake, isBuiltInType, shortTypeName, wiringKeys } from './names';

type Json = Record<string, unknown>;

const target = (description: string): Json => ({ type: 'string', description });
const duration = (description: string): Json => ({ type: 'string', description, examples: ['30s', '5m', '1.5h'] });

/** The settings of a type as properties: the config schema's, with the keys written in snake_case for a built-in type. */
function settingsOf(entry: FlowStepCatalogEntry, snake: boolean, skip: readonly string[] = []): { properties: Json; required: string[] } {
    const schema = entry.configSchema as { properties?: Json; required?: string[] };
    const properties: Json = {};
    for (const [key, value] of Object.entries(schema.properties ?? {})) if (!skip.includes(key)) properties[snake ? camelToSnake(key) : key] = value;
    const required = (schema.required ?? []).filter((k) => !skip.includes(k)).map((k) => (snake ? camelToSnake(k) : k));
    return { properties, required };
}

function wiringSchema(type: string, ports?: readonly string[]): Json {
    const out: Json = {};
    for (const key of wiringKeys(type, ports)) {
        if (key === 'next') out.next = target('The step after this one: a step id or end (the following step in the list when left out)');
        else if (key === 'then') out.then = target('The step when the condition is true: a step id or end');
        else if (key === 'else') out.else = target('The step when the condition is false: a step id or end');
        else if (key === 'cases') out.cases = { type: 'object', description: 'case: step id or end, in order', additionalProperties: { type: 'string' } };
        else if (key === 'default') out.default = target('The step when no case matches: a step id or end');
        else if (key === 'each') out.each = target('The first step of the loop body, which leads back to this step: a step id or end');
        else if (key === 'done') out.done = target('The step after the last item: a step id or end (the following step in the list when left out)');
        else if (key === 'on_timeout') out.on_timeout = target('The step when the timeout passes: a step id or end');
        else if (key.startsWith('on_') && key !== 'on_error' && key !== 'on_timeout') out[key] = target(`The step when the step leaves by its port ${key.slice(3)}: a step id or end`);
        else if (key === 'on_error') out.on_error = { type: 'string', description: 'A step id to go to on error, or continue, or fail' };
    }
    return out;
}

const RETRY: Json = {
    type: 'object',
    additionalProperties: false,
    properties: {
        times: { type: 'integer', minimum: 0, maximum: 10, description: 'How many times a failed step is tried again' },
        delay: duration('The wait before a retry (1s to 1h)'),
        strategy: { type: 'string', enum: ['fixed', 'linear', 'exponential'] },
    },
};

function stepSchema(entry: FlowStepCatalogEntry): Json {
    const type = entry.type;
    const builtIn = isBuiltInType(type);
    const name = builtIn ? shortTypeName(type) : type;
    const skip = type === 'control.switch' ? ['cases'] : [];
    const settings = settingsOf(entry, builtIn, skip);
    const properties: Json = {
        id: { type: 'string', pattern: '^[a-z][a-z0-9_]{0,39}$', description: 'The step id (not end or trigger)' },
        name: { type: 'string', maxLength: 80, description: 'A display name' },
        lane: { type: 'string', maxLength: 40, description: 'The role that does the step (drawn on one band; no effect on a run)' },
        type: { const: name, description: entry.description ?? entry.title },
    };
    const required = ['id', 'type'];
    if (builtIn) {
        Object.assign(properties, settings.properties);
        required.push(...settings.required);
    } else if (Object.keys(settings.properties).length > 0) {
        properties.with = { type: 'object', description: `Settings of ${type}`, properties: settings.properties, required: settings.required.length > 0 ? settings.required : undefined };
        if (settings.required.length > 0) required.push('with');
    }
    Object.assign(properties, wiringSchema(type, entry.ports));
    if (type === 'control.switch') properties.cases = { type: 'object', description: 'case: step id or end, in order', additionalProperties: { type: 'string' } };
    if (type === 'human.task') {
        // One key per outcome (default approve and reject) and `timeout` (the port taken when `due` passes): a step id or end
        for (const key of ['approve', 'reject', 'timeout']) properties[key] = target(key === 'timeout' ? 'The step when the task is not completed in time (with due): a step id or end' : `The step when the outcome is ${key} (or the name of any outcome you define): a step id or end`);
        return { title: entry.title, type: 'object', additionalProperties: target('The step for an outcome you define: a step id or end'), required, properties };
    }
    properties.retry = RETRY;
    properties.timeout = duration('The time limit of one try (1s to 1h)');
    return { title: entry.title, type: 'object', additionalProperties: false, required, properties };
}

function triggerSchema(entry: FlowStepCatalogEntry): Json {
    const settings = settingsOf(entry, true);
    return {
        title: entry.title,
        type: 'object',
        additionalProperties: false,
        required: ['type', ...settings.required],
        properties: { type: { const: shortTypeName(entry.type), description: entry.description ?? entry.title }, name: { type: 'string', maxLength: 80 }, ...settings.properties, next: target('The first step: a step id or end (the first step in the list when left out)') },
    };
}

/** JSON Schema (draft 2020-12) of one flow document, built from the registry as it is now (contract section 8). */
export function buildFlowYamlSchema(registry: FlowStepRegistry): Json {
    const catalog = registry.catalog().filter((e) => e.available);
    const triggers = catalog.filter((e) => e.group === 'trigger');
    const steps = catalog.filter((e) => e.group !== 'trigger');
    return {
        $schema: 'https://json-schema.org/draft/2020-12/schema',
        $id: 'https://qodalis.com/schemas/flow.schema.json',
        title: 'Flow',
        type: 'object',
        additionalProperties: false,
        required: ['name', 'trigger'],
        properties: {
            name: { type: 'string', pattern: '^[a-z][a-z0-9-]{0,59}$', description: 'The flow name' },
            title: { type: 'string', maxLength: 200 },
            description: { type: 'string', maxLength: 2000 },
            enabled: { type: 'boolean', description: 'Read by file sources and import' },
            permissions: { type: 'array', items: { type: 'string' }, description: 'The permissions the flow runs with' },
            runners: { type: 'object', additionalProperties: false, description: 'Who may start the flow by hand (empty: anyone with flows:run); triggers are not checked', properties: { users: { type: 'array', items: { type: 'string' } }, groups: { type: 'array', items: { type: 'string' } }, permission: { type: 'string' } } },
            scope: { type: 'object', additionalProperties: false, description: 'What the flow belongs to (a plugin and its id, e.g. a site)', required: ['plugin', 'id'], properties: { plugin: { type: 'string', pattern: '^[a-z][a-z0-9-]{0,39}$' }, id: { type: 'string', minLength: 1, maxLength: 100 } } },
            variables: { type: 'object', description: 'The initial vars' },
            limits: {
                type: 'object',
                additionalProperties: false,
                properties: {
                    max_concurrent_runs: { type: 'integer', minimum: 1, maximum: 100 },
                    overlap: { type: 'string', enum: ['queue', 'skip'] },
                    max_queued: { type: 'integer', minimum: 1, maximum: 100000 },
                },
            },
            trigger: { oneOf: triggers.map(triggerSchema) },
            steps: { type: 'array', items: { oneOf: steps.map(stepSchema) } },
            layout: { type: 'object', additionalProperties: { type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 2 }, description: 'Node id: [x, y]' },
        },
    };
}

const cache = new WeakMap<FlowStepRegistry, { signature: string; schema: Json }>();

/** The schema, kept until the registry changes (`registry.signature()`). */
export function flowYamlSchema(registry: FlowStepRegistry): Json {
    const signature = registry.signature();
    const hit = cache.get(registry);
    if (hit && hit.signature === signature) return hit.schema;
    const schema = buildFlowYamlSchema(registry);
    cache.set(registry, { signature, schema });
    return schema;
}
