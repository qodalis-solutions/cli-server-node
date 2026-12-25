import { randomUUID } from 'crypto';
import { cliEventLimitProblem, resolveEventDelay, FlowStepError, type FlowStepContext, type FlowStepResult, type ICliEventBus } from '@qodalis/cli-server-abstractions';

/** `namespace:name`: a namespace of letters, digits, `_`, `.` and `-`, then a colon and a name. */
const EVENT_TYPE = /^[A-Za-z][A-Za-z0-9_.-]*:[A-Za-z0-9_.:-]+$/;

export interface PublishEventStepDeps {
    eventBus: ICliEventBus;
    /** The event catalog (`events.catalog`): a declared type that is not publishable belongs to its plugin. */
    catalog?: { find(type: string): { publishable?: boolean; source?: string } | undefined };
}

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

/** `action.publishEvent`: publishes an event in the run's chain (its correlation id, the trigger event as cause, one hop deeper). */
export function createPublishEventStep(deps: PublishEventStepDeps): (ctx: FlowStepContext) => Promise<FlowStepResult> {
    return async (ctx) => {
        const type = String(ctx.config.event ?? '');
        if (!EVENT_TYPE.test(type)) throw new FlowStepError('config_error', `event must be a type such as namespace:name, not "${type}"`);
        const data = isObject(ctx.config.data) ? ctx.config.data : {};
        // An event the bus would refuse (limits) fails the step: it never reports a publish that did not happen (contract 22)
        const tooBig = cliEventLimitProblem(type, data);
        if (tooBig) throw new FlowStepError('invalid_event', tooBig);
        const declared = deps.catalog?.find(type);
        // A type another plugin declares is its own: a flow cannot forge it (a literal one is refused when saving as well)
        if (declared && declared.publishable !== true) throw new FlowStepError('config_error', `the event type ${type} is reserved: only the plugin that declares it publishes it`);
        const trigger = ctx.context.trigger as { kind?: string; id?: string } | null;
        const id = randomUUID();
        // `delaySeconds` (a number, 0 to 7 days) becomes the absolute time the event is due; the publish then waits in the scheduled events store (contract 28.1)
        const rawDelay = ctx.config.delaySeconds;
        const delay = resolveEventDelay({ delaySeconds: rawDelay === undefined || rawDelay === null || rawDelay === '' ? undefined : typeof rawDelay === 'string' ? Number(rawDelay) : rawDelay }, Date.now());
        if (!delay.ok) throw new FlowStepError('config_error', delay.message);
        // A delayed publish the server refuses (no store for it, too many scheduled) fails the step: it never reports a publish that cannot happen
        const publish = delay.notBefore && deps.eventBus.publishChecked ? deps.eventBus.publishChecked.bind(deps.eventBus) : deps.eventBus.publish.bind(deps.eventBus);
        await publish(type, data, undefined, {
            ...(delay.notBefore ? { notBefore: delay.notBefore } : {}),
            id,
            // The time of the event is the server's, whatever `data.timestamp` says (contract 21.3)
            serverTime: true,
            // A job that runs the action is the source `jobs`, a flow `flows`; the run's id is the correlation id either way
            source: trigger?.kind === 'job' ? 'jobs' : 'flows',
            correlationId: ctx.context.run.correlationId,
            ...(trigger?.kind === 'event' && typeof trigger.id === 'string' ? { causationId: trigger.id } : {}),
            hops: (ctx.context.run.hops ?? 0) + 1,
        }).catch((err: unknown) => {
            const e = err as { code?: unknown; message?: string };
            if (typeof e?.code === 'string' && ['invalid_event', 'delay_needs_database', 'too_many_scheduled'].includes(e.code)) throw new FlowStepError(e.code, e.message ?? 'the event was refused');
            throw err;
        });
        return { port: 'out', output: { id, ...(delay.notBefore ? { notBefore: delay.notBefore } : {}) } };
    };
}
