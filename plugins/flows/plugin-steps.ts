import { FlowStepError, type QdPluginLogger, type FlowStepType } from '@qodalis/server-abstractions';
import type { FlowStepRegistry } from './steps/registry';

/** The prefixes the flows plugin owns. */
export const RESERVED_STEP_PREFIXES: readonly string[] = ['trigger', 'control', 'action', 'cache'];
const PLUGIN_ID = /^[a-z][a-z0-9-]{0,39}$/;
const STEP_NAME = /^[a-z][a-zA-Z0-9_]{0,39}$/;
/** The name of a plugin's step: one to three segments joined by dots (`publish`, `page.unpublish`, `data.add`), each as {@link STEP_NAME}. A trigger type keeps the single segment. */
const PLUGIN_STEP_NAME = /^[a-z][a-zA-Z0-9_]{0,39}(\.[a-z][a-zA-Z0-9_]{0,39}){0,2}$/;

/** The built-in trigger types: a plugin's trigger type may not take their names. */
const BUILT_IN_TRIGGERS = new Set(['trigger.manual', 'trigger.event', 'trigger.schedule', 'trigger.webhook']);

/**
 * The problem of a step type name given by the plugin `pluginId` (`<pluginId>.<name>`), or undefined. With `step`, a trigger type of a plugin
 * (group `trigger` with an `eventTrigger`) may be named `trigger.<name>`, the one use of the reserved prefix `trigger` by a plugin.
 */
export function stepNameProblem(type: string, pluginId?: string, step?: Pick<FlowStepType, 'group' | 'eventTrigger'>): string | undefined {
    const dot = type.indexOf('.');
    if (dot <= 0) return `the step type ${type} must be <prefix>.<name>`;
    const prefix = type.slice(0, dot);
    const name = type.slice(dot + 1);
    if (prefix === 'trigger' && step?.group === 'trigger' && step.eventTrigger) {
        if (BUILT_IN_TRIGGERS.has(type)) return `the step type ${type} is a built-in trigger`;
        return STEP_NAME.test(name) ? undefined : `the step type ${type} has an invalid name (a letter, then letters, digits and _, at most 40)`;
    }
    if (RESERVED_STEP_PREFIXES.includes(prefix)) return `the step type ${type} uses the reserved prefix ${prefix}.`;
    if (!PLUGIN_ID.test(prefix)) return `the step type ${type} has an invalid prefix`;
    if (!PLUGIN_STEP_NAME.test(name)) return `the step type ${type} has an invalid name (up to three parts joined by dots, each a letter, then letters, digits and _, at most 40)`;
    if (pluginId !== undefined && prefix !== pluginId) return `the step type ${type} must start with ${pluginId}.`;
    return undefined;
}

export type PluginStepSource = () => Array<{ plugin: string; steps: FlowStepType[] }>;

/**
 * The step types other plugins share as the service `flows.steps:<pluginId>` (a list, or a function returning one):
 * collected when flows mounts and again on `server:plugins-changed`. A plugin that is gone keeps its types, listed with
 * `available: false` ("the plugin <id> is not installed"), so flows that use them still read and a run in flight fails
 * the step with `step_unavailable`.
 */
export class PluginSteps {
    private readonly contributed = new Map<string, Map<string, FlowStepType>>();
    private readonly retired = new Set<string>();

    constructor(
        private readonly registry: FlowStepRegistry,
        private readonly source: PluginStepSource,
        private readonly logger?: QdPluginLogger,
    ) {}

    /** Reads every plugin's steps. With `strict` (the first collection, at mount) a wrong name throws, naming the plugin. */
    collect(strict = false): void {
        const present = new Set<string>();
        for (const { plugin, steps } of this.source()) {
            present.add(plugin);
            const mine = this.contributed.get(plugin) ?? new Map<string, FlowStepType>();
            const now = new Set<string>();
            for (const step of steps ?? []) {
                const problem = stepNameProblem(step.type, plugin, step);
                if (problem) {
                    if (strict) throw new Error(`flows: the plugin ${plugin} shares a wrong step type: ${problem}`);
                    this.logger?.warn(`flows: the plugin ${plugin} shares a wrong step type (${problem}); it is left out`);
                    continue;
                }
                this.registry.register(step, plugin);
                this.retired.delete(step.type);
                mine.set(step.type, step);
                now.add(step.type);
            }
            // A type the plugin shared before and no longer does is gone with it
            for (const type of [...mine.keys()]) if (!now.has(type)) this.retire(plugin, type, mine);
            this.contributed.set(plugin, mine);
        }
        for (const [plugin, mine] of this.contributed) if (!present.has(plugin)) for (const type of [...mine.keys()]) this.retire(plugin, type, mine, false);
    }

    private retire(plugin: string, type: string, mine: Map<string, FlowStepType>, forget = true): void {
        const step = mine.get(type);
        if (!step || this.retired.has(type)) return;
        this.retired.add(type);
        const gone: FlowStepType = {
            ...step,
            available: () => false,
            unavailableReason: () => `the plugin ${plugin} is not installed`,
            execute: async () => {
                throw new FlowStepError('step_unavailable', `the plugin ${plugin} is not installed`);
            },
        };
        this.registry.register(gone, plugin);
        if (forget) mine.delete(type);
    }
}

/**
 * A {@link PluginStepSource} over a plugin service registry: the services `flows.steps:<pluginId>` (`names` lists any;
 * `known` are looked up by name for a registry that cannot list). A value is a list or a function returning one.
 */
export function pluginStepsFromServices(services: { get<T = unknown>(name: string): T | undefined; names?(prefix: string): string[] }, known: readonly string[] = ['messaging', 'jobs']): PluginStepSource {
    const prefix = 'flows.steps:';
    return () => {
        const names = [...new Set([...known.map((id) => `${prefix}${id}`), ...(services.names?.(prefix) ?? [])])];
        return names.flatMap((name) => {
            const value = services.get<FlowStepType[] | (() => FlowStepType[])>(name);
            if (value === undefined) return [];
            return [{ plugin: name.slice(prefix.length), steps: typeof value === 'function' ? value() : value }];
        });
    };
}
