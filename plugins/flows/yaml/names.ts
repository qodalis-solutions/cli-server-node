/** Names of the YAML format (contract section 8): short and full step types, snake_case and camelCase keys, the reserved step keys. */

/** The built-in step types by their short name. */
export const SHORT_STEP_TYPES: Readonly<Record<string, string>> = {
    set: 'control.set',
    if: 'control.if',
    switch: 'control.switch',
    wait: 'control.wait',
    command: 'action.command',
    http: 'action.http',
    publish_event: 'action.publishEvent',
    invalidate_cache: 'cache.invalidate',
    notify: 'action.notify',
    end: 'control.end',
    fail: 'control.fail',
    task: 'human.task',
    log: 'action.log',
    check: 'control.assert',
    run_flow: 'control.subflow',
    loop: 'control.loop',
    wait_for_event: 'control.waitForEvent',
};

export const SHORT_TRIGGER_TYPES: Readonly<Record<string, string>> = {
    manual: 'trigger.manual',
    event: 'trigger.event',
    schedule: 'trigger.schedule',
    webhook: 'trigger.webhook',
};

const FULL_TO_SHORT: Readonly<Record<string, string>> = Object.fromEntries([...Object.entries(SHORT_STEP_TYPES), ...Object.entries(SHORT_TRIGGER_TYPES)].map(([short, full]) => [full, short]));

/** The type a written `type` value names: a short built-in name becomes the full one; anything else is taken as written. */
export function fullTypeName(written: string, trigger = false): string {
    const table = trigger ? SHORT_TRIGGER_TYPES : SHORT_STEP_TYPES;
    return Object.prototype.hasOwnProperty.call(table, written) ? table[written] : written;
}

/** What the writer writes for a type: the short name of a built-in one, else the full name. */
export function shortTypeName(full: string): string {
    return Object.prototype.hasOwnProperty.call(FULL_TO_SHORT, full) ? FULL_TO_SHORT[full] : full;
}

/** True for the types whose settings are written on the step itself (the built-in ones). */
export function isBuiltInType(full: string): boolean {
    return Object.prototype.hasOwnProperty.call(FULL_TO_SHORT, full);
}

import { camelToSnake } from '@qodalis/server-abstractions';
export { camelToSnake, snakeToCamel } from '@qodalis/server-abstractions';

/** The keys of a step that are not settings. */
export const STEP_RESERVED_KEYS: readonly string[] = ['id', 'name', 'lane', 'type', 'with', 'next', 'then', 'else', 'cases', 'default', 'retry', 'timeout', 'on_error'];

/** The keys of a document, in the order they are written. */
export const DOCUMENT_KEYS: readonly string[] = ['name', 'title', 'description', 'enabled', 'permissions', 'runners', 'scope', 'variables', 'limits', 'trigger', 'steps', 'layout'];

/**
 * Steps whose ports are not the usual `out`: the key that wires the primary port (the one that defaults to the following step
 * in the list) and the keys of the other ports (each written always, `end` when unwired).
 */
export const PORT_KEYS: Readonly<Record<string, { primary: { key: string; port: string }; others: ReadonlyArray<{ key: string; port: string }> }>> = {
    'control.loop': { primary: { key: 'done', port: 'done' }, others: [{ key: 'each', port: 'each' }] },
    'control.waitForEvent': { primary: { key: 'next', port: 'out' }, others: [{ key: 'on_timeout', port: 'timeout' }] },
};

/**
 * The port keys of a step type: the built-in ones in {@link PORT_KEYS}; for a type a plugin added that has ports besides `out` (and `error`), the
 * primary port is `next` and every other port is the key `on_<port>` (`tasks.wait`: `on_timeout`, `on_deleted`). `ports` are the ports of the type.
 */
export function portKeysOf(full: string, ports?: readonly string[]): { primary: { key: string; port: string }; others: ReadonlyArray<{ key: string; port: string }> } | undefined {
    if (Object.prototype.hasOwnProperty.call(PORT_KEYS, full)) return PORT_KEYS[full];
    if (isBuiltInType(full) || !ports?.includes('out')) return undefined;
    const others = ports.filter((p) => p !== 'out' && p !== 'error').map((p) => ({ key: `on_${camelToSnake(p)}`, port: p }));
    return others.length ? { primary: { key: 'next', port: 'out' }, others } : undefined;
}

/** The wiring keys of a step type (`next` unless the type has its own ports). */
export function wiringKeys(full: string, ports?: readonly string[]): string[] {
    // A task's wiring keys are its outcomes and `timeout`, read from its settings (see `taskWiringKeys`)
    if (full === 'human.task') return ['on_error'];
    if (full === 'control.end' || full === 'control.fail') return [];
    if (full === 'control.if') return ['then', 'else', 'on_error'];
    const keys = portKeysOf(full, ports);
    if (keys) return [keys.primary.key, ...keys.others.map((o) => o.key), 'on_error'];
    if (full === 'control.switch') return ['cases', 'default', 'on_error'];
    return ['next', 'on_error'];
}
