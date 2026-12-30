import { randomUUID } from 'crypto';
import {
    CliCommandParameterDescriptor,
    CliCommandProcessor,
    CliProcessCommand,
    audienceAllows,
    qdEventLimitProblem,
    resolveEventAudience,
    qdEventPatternMatches,
    col,
    getPositionals,
    hasQdPermission,
    limitWireData,
    queryEventSubscribers,
    resolveEventDelay,
    validateEventData,
    type QdEvent,
    type CliStructuredOutput,
    type ICliCommandProcessor,
    type ICliOutput,
    type ICliStreamCommandProcessor,
    type QdScheduledEvent,
} from '@qodalis/server-abstractions';
import type { QdEventCatalog } from '../events/qd-event-catalog';
import type { QdEventSubscribersRegistry } from '../events/qd-event-subscribers';
import { eventStats, eventSubscriberStats, eventTypeStats, StatsLookupError, type StatsContext } from '../events/qd-event-stats-api';
import { CustomEventTypes, CustomTypeError } from '../events/custom-event-types';
import { QdEventGroupError, QdEventScheduleError, type QdEventBus } from './../services/qd-event-bus';
import type { QdEventConnection } from '../services/qd-event-socket-manager';
import { getQdCaller } from '../auth/qd-caller';
import type { QdServerAuthContext } from '../auth/qd-server-auth';

const READ = 'events:read';
const PUBLISH = 'events:publish';
const ADMIN = 'events:admin';
const OPERATE = 'events:operate';
const TYPE_RE = /^[^\s:*]+:[^\s*]+$/;

const jsonParam = new CliCommandParameterDescriptor('json', 'Print the result as JSON', false, 'boolean');
const pageParams = [
    new CliCommandParameterDescriptor('page', 'Page, from 1', false, 'number', undefined, 1),
    new CliCommandParameterDescriptor('size', 'Rows per page (1 to 100)', false, 'number', undefined, 20),
];
const groupParam = new CliCommandParameterDescriptor('group', 'The group, such as flows.triggers', true, 'string');

/** Control characters out of text printed to a terminal (an event is data someone published). */
const printable = (value: unknown): string => String(value ?? '').replace(/[\u0000-\u001f\u007f-\u009f\p{Cf}\u2028\u2029]/gu, ' ');

/** A table whose text cells are cleaned like titles are (contract 30): an event type, a source, a pattern or a key can carry what a person's terminal would act on. */
function cleanTable(out: ICliOutput, rows: ReadonlyArray<unknown[]>, columns: Parameters<ICliOutput['table']>[1], options?: Parameters<ICliOutput['table']>[2]): void {
    out.table(
        rows.map((row) => row.map((cell) => (typeof cell === 'string' ? printable(cell) : cell))),
        columns,
        options,
    );
}

/** A whole number from `min` to `max` in `--name`, else `fallback`. */
function intArg(command: CliProcessCommand, name: string, fallback: number, min: number, max: number): number {
    const raw = command.args?.[name];
    const n = typeof raw === 'number' ? raw : typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : NaN;
    return Number.isInteger(n) && n >= min && n <= max ? n : fallback;
}
const text = (command: CliProcessCommand, name: string): string | undefined => (typeof command.args?.[name] === 'string' && command.args[name] ? (command.args[name] as string) : undefined);
const many = (command: CliProcessCommand, name: string): string[] => {
    const raw = command.args?.[name];
    return (Array.isArray(raw) ? raw : raw === undefined || raw === true ? [] : [raw]).map(String);
};

const fail = (out: ICliOutput, message: string): number => {
    out.error(`Error: ${message}`);
    return 1;
};

/** Whether the calling terminal holds a permission (everyone, on a server without sign-in). */
const holds = (permission: string): boolean => {
    const caller = getQdCaller();
    return !caller || hasQdPermission(caller.permissions, permission);
};

const audienceLabel = (a: unknown): string => (typeof a === 'string' ? a : [(a as { permission?: string }).permission, (a as { user?: boolean }).user ? 'user' : ''].filter(Boolean).join(' or '));

class EventsCatalogProcessor extends CliCommandProcessor {
    command = 'catalog';
    readOnly = true;
    description = 'Lists the event types the server and its plugins publish, sorted by type';
    requiredPermissions = [READ];
    parameters = [new CliCommandParameterDescriptor('q', 'Text in the type or the description', false, 'string'), ...pageParams, jsonParam];

    constructor(private readonly catalog: QdEventCatalog) {
        super();
    }

    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        const page = intArg(command, 'page', 1, 1, 1_000_000);
        const size = intArg(command, 'size', 20, 1, 100);
        const all = this.catalog.search(text(command, 'q'));
        const items = all.slice((page - 1) * size, page * size);
        if (command.args?.json) {
            out.text(JSON.stringify({ items, total: all.length }, null, 2));
            return 0;
        }
        if (items.length === 0) {
            out.info('No events.');
            return 0;
        }
        cleanTable(out,
            items.map((e) => [e.type, e.group, e.source, audienceLabel(e.audience), e.description]),
            [col.code('Type'), col.text('Group'), col.text('Source'), col.code('Audience'), col.text('Description')],
            { page: { skip: (page - 1) * size, take: size }, total: all.length },
        );
        return 0;
    }
}

class EventsPublishProcessor extends CliCommandProcessor {
    command = 'publish';
    destructive = true;
    description = "Publishes an event (events publish <type> [--data <json>]); who receives it is the catalog entry's audience";
    acceptsValue = true;
    valueRequired = true;
    requiredPermissions = [PUBLISH];
    parameters = [
        new CliCommandParameterDescriptor('data', 'The event data, a JSON object', false, 'string'),
        new CliCommandParameterDescriptor('delay', 'Deliver after this many seconds (at most 7 days); the event waits in the scheduled events store', false, 'number'),
    ];

    constructor(
        private readonly catalog: QdEventCatalog,
        private readonly bus: () => QdEventBus | undefined,
        private readonly audit?: (event: string, details: string) => void,
    ) {
        super();
    }

    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        const [type] = getPositionals(command);
        if (!type) return fail(out, 'usage: events publish <type> [--data <json>]');
        if (!TYPE_RE.test(type)) return fail(out, `invalid event type: ${type} (namespace:name)`);
        let data: Record<string, unknown> = {};
        const raw = command.args?.data;
        if (raw !== undefined && raw !== true && raw !== '') {
            try {
                const parsed: unknown = typeof raw === 'string' ? JSON.parse(raw) : raw;
                if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return fail(out, '--data must be a JSON object');
                data = parsed as Record<string, unknown>;
            } catch {
                return fail(out, '--data is not valid JSON');
            }
        }
        const bus = this.bus();
        if (!bus) return fail(out, 'the event bus is not available');
        const declared = this.catalog.find(type);
        if (declared && declared.publishable !== true) return fail(out, `the event type ${type} is reserved: only the ${declared.source} plugin publishes it`);
        const issues = declared?.schema ? validateEventData(declared.schema, data) : [];
        if (issues.length) return fail(out, `the data does not match ${type}: ${issues.map((i) => i.message).join('; ')}`);
        const tooBig = qdEventLimitProblem(type, data);
        if (tooBig) return fail(out, `invalid_event: ${tooBig}`);
        // `--delay <seconds>` becomes the absolute time the event is due (contract 28.1)
        const rawDelay = command.args?.delay;
        const delay = resolveEventDelay({ delaySeconds: rawDelay === undefined || rawDelay === true ? undefined : Number(rawDelay) }, Date.now());
        if (!delay.ok) return fail(out, `${delay.code}: ${delay.message}`);
        const id = randomUUID();
        if (delay.notBefore) {
            try {
                await bus.publishChecked(type, data, undefined, { source: 'manual', id, notBefore: delay.notBefore, ...(getQdCaller()?.userName ? { requestedBy: getQdCaller()!.userName } : {}) });
            } catch (err) {
                if (err instanceof QdEventScheduleError) return fail(out, `${err.code}: ${err.message}`);
                throw err;
            }
            this.audit?.('events.publish', `${type} ${id} notBefore=${delay.notBefore}`);
            out.success(`Scheduled ${type} for ${delay.notBefore}.`);
            return 0;
        }
        await bus.publish(type, data, undefined, { source: 'manual', id });
        this.audit?.('events.publish', `${type} ${id}`);
        out.success(`Published ${type}.`);
        return 0;
    }
}

/** The events the calling terminal may see: its permissions against each event's audience (events:admin sees all). */
function visibleTo(event: QdEvent, caller = getQdCaller()): boolean {
    if (!caller) return !event.audience.internal;
    if (hasQdPermission(caller.permissions, ADMIN)) return true;
    return !event.audience.internal && audienceAllows(event.audience, { userId: caller.userId, can: (p) => hasQdPermission(caller.permissions, p) }, true);
}

function line(event: QdEvent, data: Record<string, unknown>): string {
    return printable(`${event.timestamp} ${event.type} [${event.source}] ${JSON.stringify(data)}`);
}

class EventsListProcessor extends CliCommandProcessor {
    command = 'list';
    readOnly = true;
    description = 'The events this server saw last (up to 1,000), newest first, for what the caller may see';
    requiredPermissions = [READ];
    parameters = [
        new CliCommandParameterDescriptor('type', 'An event type, `ns:*` or `*`', false, 'string'),
        new CliCommandParameterDescriptor('q', 'Text in the type or the source', false, 'string'),
        new CliCommandParameterDescriptor('correlation', 'Only events of this correlation id', false, 'string'),
        ...pageParams,
        jsonParam,
    ];

    constructor(
        private readonly catalog: QdEventCatalog,
        private readonly bus: () => QdEventBus | undefined,
    ) {
        super();
    }

    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        const bus = this.bus();
        if (!bus) return fail(out, 'the event bus is not available');
        const type = text(command, 'type');
        const q = text(command, 'q')?.toLowerCase();
        const correlation = text(command, 'correlation');
        const admin = holds(ADMIN);
        const all = bus
            .history()
            .filter((e) => (!type || qdEventPatternMatches(e.type, type)) && (!correlation || e.correlationId === correlation) && (!q || `${e.type} ${e.source}`.toLowerCase().includes(q)) && visibleTo(e))
            .reverse();
        const page = intArg(command, 'page', 1, 1, 1_000_000);
        const size = intArg(command, 'size', 20, 1, 100);
        const items = all.slice((page - 1) * size, page * size).map(({ audience: _audience, local: _local, ...e }) => ({ ...e, data: admin ? e.data : limitWireData(this.catalog.find(e.type)?.schema, e.data) }));
        if (command.args?.json) {
            out.text(JSON.stringify({ items, total: all.length }, null, 2));
            return 0;
        }
        if (!items.length) {
            out.info('No events.');
            return 0;
        }
        cleanTable(out,
            items.map((e) => [e.timestamp, e.type, e.source, printable(JSON.stringify(e.data)).slice(0, 120)]),
            [col.text('Time'), col.code('Type'), col.text('Source'), col.text('Data')],
            { page: { skip: (page - 1) * size, take: size }, total: all.length },
        );
        return 0;
    }
}

export class EventsTailProcessor extends CliCommandProcessor implements ICliStreamCommandProcessor {
    command = 'tail';
    readOnly = true;
    description = 'Prints events as they happen, until stopped (events tail [pattern...]; default every event the caller may see)';
    acceptsValue = true;
    requiredPermissions = [READ];

    /** How often the tailing caller is resolved again (it also is on every user, group, token and session event): a session that ended, a user disabled or a permission removed reaches the stream by then. */
    refreshMs = 60_000;

    constructor(
        private readonly catalog: QdEventCatalog,
        private readonly bus: () => QdEventBus | undefined,
        private readonly revalidate?: () => ((ctx: QdServerAuthContext) => Promise<QdServerAuthContext | undefined>) | undefined,
    ) {
        super();
    }

    async handleOutputAsync(_command: CliProcessCommand, out: ICliOutput): Promise<number> {
        out.info('events tail streams: run it from a terminal that supports streaming');
        return 0;
    }

    async handleStreamAsync(command: CliProcessCommand, emit: (output: CliStructuredOutput) => void, signal?: AbortSignal): Promise<number> {
        const bus = this.bus();
        if (!bus) {
            emit({ type: 'text', value: 'Error: the event bus is not available' });
            return 1;
        }
        const patterns = getPositionals(command).length ? getPositionals(command) : ['*'];
        // Who is tailing is fixed now: a handler runs in the publisher's context (or the transport's), so the ambient caller at delivery is someone else
        let tailer = getQdCaller();
        let admin = holds(ADMIN);
        const offs = patterns.map((pattern) =>
            bus.subscribeUnlisted(pattern, (event) => {
                if (!visibleTo(event, tailer)) return;
                emit({ type: 'text', value: line(event, admin ? event.data : limitWireData(this.catalog.find(event.type)?.schema, event.data)) });
            }),
        );
        let finish!: () => void;
        const ended = new Promise<void>((resolve) => (finish = resolve));
        if (signal?.aborted) finish();
        signal?.addEventListener('abort', finish, { once: true });
        const revalidate = this.revalidate?.();
        let refreshing = false;
        const refresh = async (): Promise<void> => {
            if (!revalidate || !tailer || refreshing) return;
            refreshing = true;
            try {
                const fresh = await revalidate(tailer);
                if (!fresh) {
                    emit({ type: 'text', value: 'Error: the session ended' });
                    finish();
                    return;
                }
                tailer = fresh;
                admin = hasQdPermission(fresh.permissions, ADMIN);
            } catch {
                // a store that fails is tried again next time
            } finally {
                refreshing = false;
            }
        };
        const timer = revalidate && tailer ? setInterval(() => void refresh(), this.refreshMs) : undefined;
        timer?.unref?.();
        const changes = revalidate ? ['user:*', 'group:*', 'token:*', 'session:*'].map((pattern) => bus.subscribeUnlisted(pattern, () => void refresh())) : [];
        await ended;
        if (timer) clearInterval(timer);
        for (const off of [...offs, ...changes]) off();
        return 0;
    }
}

class EventsTransportProcessor extends CliCommandProcessor {
    command = 'transport';
    readOnly = true;
    description = 'The events transport and its groups: pending, in flight and dead letters';
    requiredPermissions = [READ];
    parameters = [jsonParam];

    constructor(private readonly bus: () => QdEventBus | undefined) {
        super();
    }

    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        const bus = this.bus();
        if (!bus) return fail(out, 'the event bus is not available');
        const stats = await bus.transportStats();
        if (command.args?.json) {
            out.text(JSON.stringify({ name: stats.name, durable: stats.durable, instanceId: bus.instanceId, ...(stats.instances !== undefined ? { instances: stats.instances } : {}), groups: stats.groups }, null, 2));
            return 0;
        }
        out.info(`Transport ${stats.name} (${stats.durable ? 'durable' : 'not durable'}), instance ${bus.instanceId}${stats.instances !== undefined ? `, ${stats.instances} instance(s)` : ''}`);
        if (stats.groups.length) {
            cleanTable(out,
                stats.groups.map((g) => [g.group, g.pattern, g.source, g.pending, g.inFlight, g.dead, g.lastDeliveredAt ?? '']),
                [col.code('Group'), col.code('Pattern'), col.text('Plugin'), col.number('Pending'), col.number('In flight'), col.number('Dead'), col.text('Last delivery')],
            );
        }
        return 0;
    }
}

class EventsConnectionsProcessor extends CliCommandProcessor {
    command = 'connections';
    readOnly = true;
    description = 'The open events sockets: protocol, user, address, subscriptions, frames sent and events dropped';
    requiredPermissions = [ADMIN];
    parameters = [...pageParams, jsonParam];

    constructor(private readonly connections: () => QdEventConnection[]) {
        super();
    }

    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        const all = [...this.connections()].sort((a, b) => (a.connectedAt < b.connectedAt ? 1 : -1));
        const page = intArg(command, 'page', 1, 1, 1_000_000);
        const size = intArg(command, 'size', 20, 1, 100);
        const items = all.slice((page - 1) * size, page * size);
        if (command.args?.json) {
            out.text(JSON.stringify({ items, total: all.length }, null, 2));
            return 0;
        }
        if (!items.length) {
            out.info('No connections.');
            return 0;
        }
        cleanTable(out,
            items.map((c) => [c.id, c.connectedAt, `v${c.protocol}`, printable(c.userName ?? ''), printable(c.address), c.subscriptions, c.sent, c.dropped]),
            [col.code('Id'), col.text('Connected'), col.text('Protocol'), col.text('User'), col.text('Address'), col.number('Subs'), col.number('Sent'), col.number('Dropped')],
            { page: { skip: (page - 1) * size, take: size }, total: all.length },
        );
        return 0;
    }
}

class EventsSubscribersProcessor extends CliCommandProcessor {
    command = 'subscribers';
    readOnly = true;
    description = 'Who reacts to events: flows, jobs, handlers and sockets (events subscribers [--type <type>] [--kind <kind>])';
    requiredPermissions = [ADMIN];
    parameters = [
        new CliCommandParameterDescriptor('type', 'Only what reacts to this event type', false, 'string'),
        new CliCommandParameterDescriptor('kind', 'flow, flow-wait, job, handler or socket', false, 'string'),
        new CliCommandParameterDescriptor('q', 'Text in the pattern, title, id, source or group', false, 'string'),
        new CliCommandParameterDescriptor('page', 'Page, from 1', false, 'number', undefined, 1),
        new CliCommandParameterDescriptor('size', 'Rows per page (1 to 500)', false, 'number', undefined, 20),
        jsonParam,
    ];

    constructor(private readonly subscribers: QdEventSubscribersRegistry) {
        super();
    }

    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        const page = intArg(command, 'page', 1, 1, 1_000_000);
        const size = intArg(command, 'size', 20, 1, 500);
        const { entries, incomplete } = await this.subscribers.collect();
        const result = queryEventSubscribers(entries, { type: text(command, 'type'), kind: text(command, 'kind'), q: text(command, 'q'), page, size }, holds);
        if (command.args?.json) {
            out.text(JSON.stringify({ ...result, ...(incomplete ? { incomplete: true } : {}) }, null, 2));
            return 0;
        }
        if (!result.items.length) {
            out.info('No subscribers.');
        } else {
            cleanTable(out,
                result.items.map((s) => [s.kind, s.pattern, printable(s.title ?? s.id ?? s.group ?? ''), s.source, s.count ?? '']),
                [col.text('Kind'), col.code('Pattern'), col.text('Title'), col.text('Source'), col.number('Count')],
                { page: { skip: (page - 1) * size, take: size }, total: result.total },
            );
        }
        if (incomplete) out.warning('Incomplete: a plugin did not answer in time or failed.');
        return 0;
    }
}

class EventsStatsProcessor extends CliCommandProcessor {
    command = 'stats';
    readOnly = true;
    description = 'Numbers of the events: totals, the busiest types and subscribers (events stats [--type <type>] [--subscriber <key>])';
    requiredPermissions = [ADMIN];
    parameters = [
        new CliCommandParameterDescriptor('type', 'The numbers of one event type', false, 'string'),
        new CliCommandParameterDescriptor('subscriber', 'The numbers of one subscriber (its key, from `events subscribers --json`)', false, 'string'),
        new CliCommandParameterDescriptor('top', 'Rows of each table (1 to 100)', false, 'number', undefined, 10),
        jsonParam,
    ];

    constructor(
        private readonly bus: () => QdEventBus | undefined,
        private readonly subscribers: QdEventSubscribersRegistry,
        private readonly connections: () => QdEventConnection[],
        private readonly declared: (type: string) => boolean,
    ) {
        super();
    }

    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        const bus = this.bus();
        if (!bus) return fail(out, 'the events are not running');
        const ctx: StatsContext = { bus, subscribers: this.subscribers, can: holds, connections: () => this.connections().length, declared: this.declared };
        const type = text(command, 'type');
        const subscriber = text(command, 'subscriber');
        const top = intArg(command, 'top', 10, 1, 100);
        try {
            const answer = type ? await eventTypeStats(ctx, type) : subscriber ? await eventSubscriberStats(ctx, subscriber) : await eventStats(ctx, { types: top, subscribers: top });
            if (command.args?.json) {
                out.text(JSON.stringify(answer, null, 2));
                return 0;
            }
            if (!answer.enabled) {
                out.info('The event numbers are off (QD_EVENT_STATS=0).');
                return 0;
            }
            if ('points' in answer && 'type' in answer) {
                cleanTable(out, [[answer.type, answer.published, answer.delivered, answer.rate, answer.lastPublishedAt ?? '']], [col.code('Type'), col.number('Published'), col.number('Delivered'), col.number('Per second'), col.text('Last published')]);
            } else if ('points' in answer) {
                cleanTable(out,
                    [[answer.key, answer.kind, answer.delivered, answer.failed, answer.retried, answer.deadLettered, answer.pending, answer.inFlight, answer.dead, answer.rate]],
                    [col.code('Key'), col.text('Kind'), col.number('Delivered'), col.number('Failed'), col.number('Retried'), col.number('Dead lettered'), col.number('Pending'), col.number('In flight'), col.number('Dead'), col.number('Per second')],
                );
                if (answer.lastError) out.warning(`Last error${answer.lastFailedAt ? ` (${answer.lastFailedAt})` : ''}: ${printable(answer.lastError)}`);
            } else {
                const t = answer.totals;
                cleanTable(out,
                    [[t.published, t.delivered, t.failed, t.pending, t.inFlight, t.dead, t.socketsSent, t.socketsDropped, t.connections, t.rates.published, t.rates.delivered, t.rates.failed]],
                    [col.number('Published'), col.number('Delivered'), col.number('Failed'), col.number('Pending'), col.number('In flight'), col.number('Dead'), col.number('Sockets sent'), col.number('Sockets dropped'), col.number('Connections'), col.number('Pub/s'), col.number('Del/s'), col.number('Fail/s')],
                );
                if (answer.types.length) cleanTable(out, answer.types.map((r) => [r.type, r.published, r.delivered, r.rate]), [col.code('Type'), col.number('Published'), col.number('Delivered'), col.number('Per second')]);
                if (answer.subscribers.length) {
                    cleanTable(out,
                        answer.subscribers.map((r) => [r.key, printable(r.title ?? ''), r.delivered, r.failed, r.pending, r.dead, r.rate]),
                        [col.code('Subscriber'), col.text('Title'), col.number('Delivered'), col.number('Failed'), col.number('Pending'), col.number('Dead'), col.number('Per second')],
                    );
                }
                out.info(`Counting since ${answer.since} on this copy (${answer.instances} cop${answer.instances === 1 ? 'y' : 'ies'} in all).`);
            }
        } catch (err) {
            if (err instanceof StatsLookupError) return fail(out, err.message);
            throw err;
        }
        return 0;
    }
}

class EventsTypesProcessor extends CliCommandProcessor {
    command = 'types';
    destructive = true; // add, update and remove of custom event types (by the first word)
    description = 'Custom event types: events types [add|update|remove <type>]';
    requiredPermissions = [READ];
    acceptsValue = true;
    parameters = [
        new CliCommandParameterDescriptor('description', 'What the event means', false, 'string'),
        new CliCommandParameterDescriptor('audience', 'internal, authenticated, or a permission such as orders:read', false, 'string'),
        new CliCommandParameterDescriptor('schema', 'A JSON schema: {"type":"object","properties":{"id":{"type":"string"}}}', false, 'string'),
        new CliCommandParameterDescriptor('yes', 'Confirm a removal', false, 'boolean', ['y']),
        jsonParam,
    ];

    constructor(private readonly custom: CustomEventTypes) {
        super();
    }

    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        const [action, type] = getPositionals(command);
        if (!action) {
            const caller = getQdCaller();
            const items = this.custom.list().map((e) => {
                if (!caller || hasQdPermission(caller.permissions, ADMIN) || audienceAllows(resolveEventAudience(e.audience), { userId: caller.userId, can: (p) => hasQdPermission(caller.permissions, p) }, true)) return e;
                const { schema: _schema, sample: _sample, ...rest } = e;
                return rest;
            });
            if (command.args?.json) {
                out.text(JSON.stringify({ items, total: items.length }, null, 2));
                return 0;
            }
            if (!items.length) {
                out.info('No custom event types.');
                return 0;
            }
            cleanTable(out, items.map((e) => [e.type, audienceLabel(e.audience), e.description]), [col.code('Type'), col.code('Audience'), col.text('Description')]);
            return 0;
        }
        if (!holds(ADMIN)) return fail(out, `forbidden: missing permission ${ADMIN}`);
        if (!['add', 'update', 'remove'].includes(action) || !type) return fail(out, 'usage: events types [add|update|remove <type>]');
        const actor = getQdCaller()?.userName ?? 'terminal';
        try {
            if (action === 'remove') {
                if (!command.args?.yes) return fail(out, `this removes ${type}: add --yes to confirm`);
                await this.custom.remove(type, actor);
                out.success(`Removed ${type}.`);
                return 0;
            }
            let schema: unknown;
            if (typeof command.args?.schema === 'string') {
                try {
                    schema = JSON.parse(command.args.schema);
                } catch {
                    return fail(out, '--schema is not valid JSON');
                }
            }
            const body = { type, description: text(command, 'description'), audience: text(command, 'audience') ?? 'internal', ...(schema !== undefined ? { schema } : {}) };
            if (action === 'add') await this.custom.create(body, actor);
            else await this.custom.update(type, body, actor);
            out.success(`${action === 'add' ? 'Added' : 'Updated'} ${type}.`);
            return 0;
        } catch (err) {
            if (err instanceof CustomTypeError) return fail(out, `${err.message}${err.issues.length ? `: ${err.issues.map((i) => i.message).join('; ')}` : ''}`);
            throw err;
        }
    }
}

class EventsDeadLettersProcessor extends CliCommandProcessor {
    command = 'dead-letters';
    readOnly = true;
    description = 'The dead letters of a group: events its handlers failed on';
    requiredPermissions = [ADMIN];
    parameters = [groupParam, ...pageParams, jsonParam];

    constructor(private readonly bus: () => QdEventBus | undefined) {
        super();
    }

    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        const bus = this.bus();
        const group = text(command, 'group');
        if (!bus) return fail(out, 'the event bus is not available');
        if (!group) return fail(out, '--group is required');
        if (!(await bus.transportStats()).groups.some((g) => g.group === group)) return fail(out, `unknown group ${group}`);
        const page = intArg(command, 'page', 1, 1, 1_000_000);
        const size = intArg(command, 'size', 20, 1, 100);
        const result = await bus.deadLetters(group, page, size);
        if (command.args?.json) {
            out.text(JSON.stringify(result, null, 2));
            return 0;
        }
        if (!result.items.length) {
            out.info('No dead letters.');
            return 0;
        }
        cleanTable(out,
            result.items.map((d) => [d.id, d.event.type, d.attempts, d.failedAt, printable(d.error).slice(0, 100)]),
            [col.code('Id'), col.code('Type'), col.number('Attempts'), col.text('Failed'), col.text('Error')],
            { page: { skip: (page - 1) * size, take: size }, total: result.total },
        );
        return 0;
    }
}

/**
 * `events dead-letters replay|discard --id <id>... | --all [--confirm <group>]` (events:operate, like the group actions: no anonymous caller on a
 * server without sign-in, a system group needs its name in --confirm, 500 a call, audited). `--all` is the group's replay-all / discard-all.
 */
class EventsDeadLetterActionProcessor extends CliCommandProcessor {
    requiredPermissions = [OPERATE];
    parameters = [
        groupParam,
        new CliCommandParameterDescriptor('id', 'A dead letter id (repeat for several, at most 500)', false, 'string'),
        new CliCommandParameterDescriptor('all', 'Up to 500 dead letters of the group (the group\'s replay-all / discard-all)', false, 'boolean'),
        new CliCommandParameterDescriptor('confirm', 'The group name again: a system group (flows, jobs, identity) needs it', false, 'string'),
        new CliCommandParameterDescriptor('before', '--all: the time a repeated run began (printed when more are left)', false, 'string'),
        new CliCommandParameterDescriptor('yes', 'Confirm (discard)', false, 'boolean', ['y']),
    ];

    constructor(
        readonly command: 'replay' | 'discard',
        readonly description: string,
        private readonly bus: () => QdEventBus | undefined,
        private readonly audit?: (event: string, details: string) => void,
    ) {
        super();
        if (command === 'discard') this.destructive = true;
    }

    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        const bus = this.bus();
        const group = text(command, 'group');
        if (!bus) return fail(out, 'the event bus is not available');
        if (!group) return fail(out, '--group is required');
        const ids = many(command, 'id');
        if (!ids.length && !command.args?.all) return fail(out, 'one of --id and --all is required');
        if (this.command === 'discard' && !command.args?.yes) return fail(out, `this deletes dead letters of ${group}: add --yes to confirm`);
        const confirm = text(command, 'confirm');
        const event = `events.${this.command}`;
        const shown = printable(group).slice(0, 200);
        try {
            let count: number;
            let audit: string;
            let more = '';
            if (ids.length) {
                count = (await bus.actOnDeadLetterIds(group, this.command, ids, { confirm })).count;
                audit = String(count);
            } else {
                const before = text(command, 'before');
                const done = await bus.actOnAllDeadLetters(group, this.command, { confirm, ...(before ? { before } : {}) });
                count = done.count;
                audit = `${done.count}${done.more ? '+' : ''}`;
                if (done.more) more = `; more are left: run it again with --before ${done.before}`;
            }
            out.success(`${this.command === 'replay' ? 'Replayed' : 'Discarded'} ${count} dead letter(s) of ${shown}${more}.`);
            this.audit?.(event, `${shown} ${audit}`);
            return 0;
        } catch (err) {
            if (err instanceof QdEventGroupError) {
                this.audit?.(event, `${shown} refused ${err.code}`);
                return fail(out, `${err.code}: ${err.message}`);
            }
            this.audit?.(event, `${shown} failed ${printable((err as Error)?.message ?? err).slice(0, 200)}`);
            throw err;
        }
    }
}

/** The queues: the groups with their state, depth and limits (contract 28.3). */
class EventsGroupsProcessor extends CliCommandProcessor {
    command = 'groups';
    readOnly = true;
    description = 'The event groups, which are the queues: state, depth and limits';
    requiredPermissions = [ADMIN];
    parameters = [new CliCommandParameterDescriptor('q', 'Text in the group, pattern or title', false, 'string'), ...pageParams, jsonParam];

    constructor(private readonly bus: () => QdEventBus | undefined) {
        super();
    }

    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        const bus = this.bus();
        if (!bus) return fail(out, 'the event bus is not available');
        const q = text(command, 'q')?.toLowerCase();
        const page = intArg(command, 'page', 1, 1, 1_000_000);
        const size = intArg(command, 'size', 20, 1, 100);
        const all = (await bus.listGroups()).filter((g) => !q || `${g.group} ${g.pattern} ${g.title ?? ''} ${g.source}`.toLowerCase().includes(q)).sort((a, b) => a.group.localeCompare(b.group));
        const items = all.slice((page - 1) * size, page * size);
        if (command.args?.json) {
            out.text(JSON.stringify({ items, total: all.length }, null, 2));
            return 0;
        }
        if (!items.length) {
            out.info('No groups.');
            return 0;
        }
        cleanTable(out,
            items.map((g) => [g.group, g.pattern, g.state + (g.state === 'paused' && !g.durable ? ' (this copy only)' : ''), g.pending, g.inFlight, g.dead, g.ratePerSecond ?? '', g.parallel, g.system ? 'system' : '']),
            [col.code('Group'), col.code('Pattern'), col.text('State'), col.number('Pending'), col.number('In flight'), col.number('Dead'), col.number('Rate /s'), col.number('Parallel'), col.text('')],
            { page: { skip: (page - 1) * size, take: size }, total: all.length },
        );
        return 0;
    }
}

/** `events group pause|resume|purge|replay-all|discard-all <group> [--confirm <group>]` (events:operate; a system group needs its name in --confirm). */
class EventsGroupActionProcessor extends CliCommandProcessor {
    acceptsValue = true;
    valueRequired = true;
    requiredPermissions = [OPERATE];
    parameters = [
        new CliCommandParameterDescriptor('confirm', 'The group name again: a system group (flows, jobs, identity) needs it', false, 'string'),
        new CliCommandParameterDescriptor('before', 'replay-all and discard-all: the time a repeated run began (printed when more are left)', false, 'string'),
    ];

    constructor(
        readonly command: 'pause' | 'resume' | 'purge' | 'replay-all' | 'discard-all',
        readonly description: string,
        private readonly bus: () => QdEventBus | undefined,
        private readonly audit?: (event: string, details: string) => void,
    ) {
        super();
        if (command === 'purge' || command === 'discard-all') this.destructive = true;
    }

    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        const bus = this.bus();
        if (!bus) return fail(out, 'the event bus is not available');
        const [group] = getPositionals(command);
        if (!group) return fail(out, `usage: events group ${this.command} <group> [--confirm <group>]`);
        const confirm = text(command, 'confirm');
        const shownGroup = printable(group).slice(0, 200);
        try {
            let audit: string;
            if (this.command === 'pause' || this.command === 'resume') {
                const info = await bus.requireGroup(group);
                const done = await bus.setGroupState(group, this.command === 'pause' ? 'paused' : 'running', { confirm });
                out.success(`${group} is ${done.state === 'paused' ? 'paused' : 'running'}${done.state === 'paused' && !done.durable ? ' (on this copy only, until it restarts)' : ''}.`);
                if (done.state === 'paused' && info.pauseEffect) out.warning(info.pauseEffect);
                audit = `${done.previous} -> ${done.state}`;
            } else if (this.command === 'purge') {
                const done = await bus.purgeGroup(group, { confirm });
                out.success(`Purged ${done.purged} pending event(s) of ${group}.`);
                audit = String(done.purged);
            } else {
                const action = this.command === 'replay-all' ? 'replay' : 'discard';
                const before = text(command, 'before');
                const done = await bus.actOnAllDeadLetters(group, action, { confirm, ...(before ? { before } : {}) });
                out.success(`${action === 'replay' ? 'Replayed' : 'Discarded'} ${done.count} dead letter(s) of ${group}${done.more ? `; more are left: run it again with --before ${done.before}` : ''}.`);
                audit = `${done.count}${done.more ? '+' : ''}`;
            }
            this.audit?.(`events.group.${this.command}`, `${shownGroup} ${audit}`);
            return 0;
        } catch (err) {
            // Every attempt leaves an entry (contract 30)
            if (err instanceof QdEventGroupError) {
                this.audit?.(`events.group.${this.command}`, `${shownGroup} refused ${err.code}`);
                return fail(out, `${err.code}: ${err.message}`);
            }
            this.audit?.(`events.group.${this.command}`, `${shownGroup} failed ${printable((err as Error)?.message ?? err).slice(0, 200)}`);
            throw err;
        }
    }
}

class EventsGroupProcessor extends CliCommandProcessor {
    command = 'group';
    description = 'Operate an event group: pause, resume, purge, replay-all, discard-all (events group <action> <group>)';
    processors: ICliCommandProcessor[];

    constructor(bus: () => QdEventBus | undefined, audit?: (event: string, details: string) => void) {
        super();
        this.processors = [
            new EventsGroupActionProcessor('pause', 'Stops a group from starting new deliveries; what runs finishes', bus, audit),
            new EventsGroupActionProcessor('resume', 'Lets a paused group start deliveries again', bus, audit),
            new EventsGroupActionProcessor('purge', "Drops a group's pending deliveries (not the ones in flight, the dead letters or the events)", bus, audit),
            new EventsGroupActionProcessor('replay-all', 'Puts up to 500 dead letters of a group back for delivery', bus, audit),
            new EventsGroupActionProcessor('discard-all', 'Deletes up to 500 dead letters of a group', bus, audit),
        ];
    }

    async handleOutputAsync(_command: CliProcessCommand, out: ICliOutput): Promise<number> {
        out.info('events group pause|resume|purge|replay-all|discard-all <group> [--confirm <group>]');
        return 0;
    }
}

/** The delayed events waiting for their time (contract 28.1). */
class EventsScheduledProcessor extends CliCommandProcessor {
    command = 'scheduled';
    readOnly = true;
    description = 'The delayed events waiting for their time (events scheduled [--type <pattern>])';
    requiredPermissions = [ADMIN];
    parameters = [new CliCommandParameterDescriptor('type', 'An event type, `ns:*` or `*`', false, 'string'), ...pageParams, jsonParam];

    constructor(
        private readonly catalog: QdEventCatalog,
        private readonly bus: () => QdEventBus | undefined,
    ) {
        super();
    }

    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        const bus = this.bus();
        if (!bus) return fail(out, 'the event bus is not available');
        const page = intArg(command, 'page', 1, 1, 1_000_000);
        const size = intArg(command, 'size', 20, 1, 100);
        // events:admin sees every scheduled event, so no row is filtered (contract 32)
        const { items, total } = await bus.listScheduled(text(command, 'type'), page, size);
        const shown = items.map((e) => ({
            id: e.id,
            type: e.type,
            source: e.source,
            notBefore: e.notBefore,
            requestedAt: e.requestedAt,
            ...(e.requestedBy ? { requestedBy: e.requestedBy } : {}),
            data: e.data,
        }));
        if (command.args?.json) {
            out.text(JSON.stringify({ items: shown, total }, null, 2));
            return 0;
        }
        if (!shown.length) {
            out.info('Nothing is scheduled.');
            return 0;
        }
        cleanTable(out,
            shown.map((e) => [e.id, e.type, e.notBefore, e.requestedAt, e.source]),
            [col.code('Id'), col.code('Type'), col.text('Due'), col.text('Asked'), col.text('Source')],
            { page: { skip: (page - 1) * size, take: size }, total },
        );
        return 0;
    }
}

class EventsCancelProcessor extends CliCommandProcessor {
    command = 'cancel';
    destructive = true;
    description = 'Cancels a scheduled event (events cancel <id>)';
    acceptsValue = true;
    valueRequired = true;
    requiredPermissions = [OPERATE];

    constructor(
        private readonly bus: () => QdEventBus | undefined,
        private readonly audit?: (event: string, details: string) => void,
    ) {
        super();
    }

    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        const bus = this.bus();
        if (!bus) return fail(out, 'the event bus is not available');
        const [id] = getPositionals(command);
        if (!id) return fail(out, 'usage: events cancel <id>');
        const row = await bus.findScheduled(id);
        // Cancelling needs that the caller could see the row (contract 30)
        if (!row || !(holds(ADMIN) || visibleTo({ ...row, timestamp: row.requestedAt, audience: row.audience as QdEvent['audience'] } as QdEvent)) || !(await bus.cancelScheduled(id))) {
            this.audit?.('events.scheduled.cancel', `${printable(id).slice(0, 64)} refused unknown_scheduled`);
            return fail(out, `no scheduled event ${id} (it may have gone out already)`);
        }
        this.audit?.('events.scheduled.cancel', id);
        out.success(`Cancelled ${id}.`);
        return 0;
    }
}

/**
 * `events`: the catalog, history, publishing, tailing, transport, connections, custom types and dead letters. Reading needs
 * `events:read`, `publish` needs `events:publish`, connections, type changes, dead letters, replay and discard need `events:admin`.
 */
export class CliEventsCommandProcessor extends CliCommandProcessor {
    command = 'events';
    description = 'Server events: the catalog, history, publishing, the transport and its dead letters';
    module = 'events';
    icon = '📣';
    processors: ICliCommandProcessor[];
    private readonly list: EventsCatalogProcessor;

    constructor(
        catalog: QdEventCatalog,
        bus: () => QdEventBus | undefined,
        custom: CustomEventTypes,
        connections: () => QdEventConnection[],
        revalidate?: () => ((ctx: QdServerAuthContext) => Promise<QdServerAuthContext | undefined>) | undefined,
        subscribers?: QdEventSubscribersRegistry,
        audit?: (event: string, details: string) => void,
    ) {
        super();
        this.list = new EventsCatalogProcessor(catalog);
        this.processors = [
            this.list,
            new EventsPublishProcessor(catalog, bus, audit),
            new EventsListProcessor(catalog, bus),
            new EventsTailProcessor(catalog, bus, revalidate),
            new EventsTransportProcessor(bus),
            new EventsConnectionsProcessor(connections),
            ...(subscribers ? [new EventsSubscribersProcessor(subscribers), new EventsStatsProcessor(bus, subscribers, connections, (type) => catalog.find(type) !== undefined)] : []),
            new EventsTypesProcessor(custom),
            new EventsDeadLettersProcessor(bus),
            new EventsDeadLetterActionProcessor('replay', 'Puts dead letters of a group back for delivery (--id <id>... or --all)', bus, audit),
            new EventsDeadLetterActionProcessor('discard', 'Deletes dead letters of a group (--id <id>... or --all, with --yes)', bus, audit),
            new EventsGroupsProcessor(bus),
            new EventsGroupProcessor(bus, audit),
            new EventsScheduledProcessor(catalog, bus),
            new EventsCancelProcessor(bus, audit),
        ];
    }

    /** Without a sub-command: the catalog (the root has no permission of its own, so it is checked here). */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        const caller = getQdCaller();
        if (caller && !hasQdPermission(caller.permissions, READ)) {
            out.error(`Error: forbidden: missing permission ${READ}`);
            return 1;
        }
        return this.list.handleOutputAsync(command, out);
    }
}
