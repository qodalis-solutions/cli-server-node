import type { CliPluginLogger, FlowGuardCaller, FlowGuardFlow, FlowGuardIssue, FlowGuards } from '@qodalis/cli-server-abstractions';
import type { FlowIssue } from './model';
import type { FlowRunError, FlowRunListRow, FlowRunRecord, FlowRunStepRecord } from './store';
import type { FlowWaitingFor } from './waiting';

/** What a hidden answer holds in place of data. */
export const HIDDEN = '[hidden]';

/**
 * The guards other plugins share (`flows.guards:<pluginId>`, an object or a function returning one). Guards ask questions flows cannot answer:
 * may this caller read what the runs of a flow hold, may this caller put a new version live. A caller that is the system (no user id) is never refused.
 */
export class FlowGuardSet {
    constructor(
        private readonly source: () => FlowGuards[],
        private readonly logger?: CliPluginLogger,
    ) {}

    private static isSystem(caller: FlowGuardCaller): boolean {
        return !caller.userId || caller.userId === 'system';
    }

    /** True when some guard says the caller may not read the data of the flow's runs. A guard that throws says no. */
    async hidden(caller: FlowGuardCaller, flow: FlowGuardFlow): Promise<boolean> {
        if (FlowGuardSet.isSystem(caller)) return false;
        for (const guard of this.source()) {
            if (!guard.canSeeRunData) continue;
            try {
                if ((await guard.canSeeRunData(caller, flow)) === false) return true;
            } catch (err) {
                this.logger?.warn(`flows: a run data guard failed for ${flow.name}, its runs stay hidden: ${err instanceof Error ? err.message : String(err)}`);
                return true;
            }
        }
        return false;
    }

    /** True when the data of the flow's runs may be hidden from someone (so the events of its runs carry no error texts). */
    async restricts(flow: FlowGuardFlow): Promise<boolean> {
        for (const guard of this.source()) {
            if (!guard.restrictsRunData) continue;
            try {
                if (await guard.restrictsRunData(flow)) return true;
            } catch {
                return true;
            }
        }
        return false;
    }

    /** The first refusal of a guard for putting `definition` of the flow live as `caller`; a guard that throws refuses. */
    async publishRefusal(caller: FlowGuardCaller, flow: FlowGuardFlow, definition: { permissions?: string[] }): Promise<{ message: string } | undefined> {
        if (FlowGuardSet.isSystem(caller)) return undefined;
        for (const guard of this.source()) {
            if (!guard.canPublish) continue;
            try {
                const refusal = await guard.canPublish(caller, flow, definition);
                if (refusal) return refusal;
            } catch (err) {
                this.logger?.warn(`flows: a publish guard failed for ${flow.name}: ${err instanceof Error ? err.message : String(err)}`);
                return { message: 'the flow cannot be put live now' };
            }
        }
        return undefined;
    }

    /** Warnings of the guards for a definition. */
    async issues(flow: Partial<FlowGuardFlow>, definition: Parameters<NonNullable<FlowGuards['validate']>>[1]): Promise<FlowIssue[]> {
        const out: FlowIssue[] = [];
        for (const guard of this.source()) {
            if (!guard.validate) continue;
            try {
                out.push(...(await guard.validate(flow, definition)).map((i: FlowGuardIssue): FlowIssue => ({ ...i, severity: 'warning' })));
            } catch (err) {
                this.logger?.warn(`flows: a validation guard failed: ${err instanceof Error ? err.message : String(err)}`);
            }
        }
        return out;
    }
}

/** The guards in the shared services `flows.guards:<id>`. */
export function guardsFromServices(services: { get<T = unknown>(name: string): T | undefined; names?(prefix: string): string[] }, known: readonly string[] = ['tasks']): () => FlowGuards[] {
    const prefix = 'flows.guards:';
    return () => {
        const names = [...new Set([...known.map((id) => `${prefix}${id}`), ...(services.names?.(prefix) ?? [])])];
        return names.flatMap((name) => {
            const value = services.get<FlowGuards | (() => FlowGuards)>(name);
            return value === undefined ? [] : [typeof value === 'function' ? value() : value];
        });
    };
}

// ---------------------------------------------------------------------------------------------------------------------
// What a hidden answer leaves out (the shape stays: status, times, step names and error codes remain)

const hiddenError = (error: FlowRunError | null | undefined): FlowRunError | null => (error ? { ...error, message: HIDDEN } : null);

const hiddenWaiting = (waiting: FlowWaitingFor | undefined): FlowWaitingFor | undefined => {
    if (!waiting) return undefined;
    const { ref: _ref, detail: _detail, data: _data, ...rest } = waiting as FlowWaitingFor & { ref?: string; detail?: string; data?: unknown };
    return rest as FlowWaitingFor;
};

/** A row of the run list without what it says about the run's data. */
export function hideListRow<T extends FlowRunListRow & { waitingFor?: FlowWaitingFor }>(row: T): T & { dataHidden: true } {
    return { ...row, error: hiddenError(row.error), waitRef: null, waitDetail: null, waitData: null, ...(row.waitingFor ? { waitingFor: hiddenWaiting(row.waitingFor) } : {}), dataHidden: true };
}

/** A run without its input, trigger payload, step outputs, variables, output and error texts. */
export function hideRun<T extends Omit<FlowRunRecord, 'claimToken' | 'leaseUntil' | 'draftDefinition'> & { waitingFor?: FlowWaitingFor }>(run: T): T & { dataHidden: true } {
    const steps: FlowRunRecord['state']['steps'] = {};
    for (const [id, step] of Object.entries(run.state?.steps ?? {})) steps[id] = step.error ? { error: { ...step.error, message: HIDDEN } } : {};
    const { lastError: _last, debug: _debug, ...state } = run.state;
    return { ...hideListRow(run), trigger: null, input: null, output: null, state: { ...state, vars: {}, steps, ...(run.state.lastError ? { lastError: { ...run.state.lastError, message: HIDDEN } } : {}) } };
}

/** A step row without input, output, error text and trace. */
export function hideStep(row: FlowRunStepRecord): FlowRunStepRecord & { dataHidden: true } {
    const { trace: _trace, ...rest } = row;
    return { ...rest, input: null, output: null, error: row.error ? { ...row.error, message: HIDDEN } : null, dataHidden: true };
}

/**
 * Which starts of a run ask `canPublish` (spec 19.2): a run of the draft, of a named version other than the published one, and any debug run (mocks
 * and breakpoints need `debug`). The published version started unchanged (by hand, a trigger, a schedule, a job, a subflow) asks nothing more.
 */
export function runNeedsPublishGuard(input: { version?: 'draft' | number | null; publishedVersion: number | null; debug?: boolean }): boolean {
    if (input.debug === true) return true;
    if (input.version === undefined || input.version === null) return false;
    return input.version === 'draft' || input.version !== input.publishedVersion;
}

/** The last trigger error of a flow whose event needs a permission the flow does not declare (checked before admission). */
export function eventPermissionRefusal(permission: string): { code: 'forbidden'; message: string } {
    return { code: 'forbidden', message: `the flow is not granted ${permission}` };
}
