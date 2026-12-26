import { Router, Request, Response } from 'express';
import { randomUUID } from 'crypto';
import {
    audienceAllows,
    queryEventSubscribers,
    cliEventLimitProblem,
    cliEventPatternMatches,
    limitWireData,
    matchesText,
    pageOf,
    pagingOf,
    resolveEventDelay,
    sendPagingError,
    validateEventData,
    type CliEvent,
    type CliEventPrincipal,
} from '@qodalis/cli-server-abstractions';
import type { CliEventCatalog } from '../events/cli-event-catalog';
import type { CliEventSubscribersRegistry } from '../events/cli-event-subscribers';
import { CustomEventTypes, CustomTypeError } from '../events/custom-event-types';
import { StatsInputError } from '../events/cli-event-stats';
import { eventStats, eventStatsHistory, eventSubscriberStats, eventTypeStats, StatsLookupError, type StatsContext } from '../events/cli-event-stats-api';
import { CliEventGroupError, CliEventScheduleError, type CliEventBus } from '../services/cli-event-bus';
import type { CliEventConnection } from '../services/cli-event-socket-manager';
import type { CopiesService } from '../events/copies';

export interface CliEventsControllerDeps {
    catalog: CliEventCatalog;
    bus: CliEventBus;
    custom: CustomEventTypes;
    /** Whether the caller holds the permission (every one on a server without sign-in, except admin ones for an anonymous caller). */
    can(req: Request, permission: string): boolean;
    /** The caller as an event audience sees it; undefined when anonymous. */
    principal(req: Request): CliEventPrincipal | undefined;
    /** True when the server has an auth provider (audiences that need a person then need a signed-in one). */
    signInRequired(): boolean;
    connections(): CliEventConnection[];
    /** Who reacts to events (contract 26). */
    subscribers: CliEventSubscribersRegistry;
    audit?(req: Request, event: string, details: string): void;
    /** The copies of the server (contract 29.1): the numbers are summed over them. */
    copies?: CopiesService;
}

const READ = 'events:read';
const PUBLISH = 'events:publish';
const ADMIN = 'events:admin';
const OPERATE = 'events:operate';

/**
 * `/api/v1/qcli/events` (the gate requires `events:read`; each route below checks its own permission):
 * catalog, publish, custom types, transport, history, connections and dead letters (contract section 9).
 */
export function createCliEventsController(deps: CliEventsControllerDeps): Router {
    const router = Router();
    const refuse = (res: Response, permission: string): false => {
        res.status(403).json({ error: `forbidden: missing permission ${permission}` });
        return false;
    };
    const need = (req: Request, res: Response, permission: string): boolean => deps.can(req, permission) || refuse(res, permission);
    const paging = (req: Request, res: Response) => {
        try {
            return pagingOf(req.query);
        } catch (err) {
            if (sendPagingError(err, res)) return undefined;
            throw err;
        }
    };
    const actorOf = (req: Request) => req.qcliServerAuth?.userName ?? 'anonymous';

    router.get('/catalog', (req, res) => {
        const p = paging(req, res);
        if (!p) return;
        const principal = deps.principal(req);
        const source = typeof req.query.source === 'string' ? req.query.source : undefined;
        const items = deps.catalog
            .search(req.query.q)
            .filter((e) => !source || e.source === source)
            .map((e) => {
                // A type whose audience the caller is not in is listed without its fields
                const inAudience = deps.can(req, ADMIN) || audienceAllows(resolveSpec(e.audience), principal, deps.signInRequired());
                const { schema: _schema, sample: _sample, ...rest } = e;
                return inAudience ? e : rest;
            });
        res.json(pageOf(items, p));
    });

    router.post('/publish', async (req, res) => {
        if (!need(req, res, PUBLISH)) return;
        const body = (req.body ?? {}) as { type?: unknown; data?: unknown; notBefore?: unknown; delaySeconds?: unknown };
        if (typeof body.type !== 'string' || !/^[^\s:*]+:[^\s*]+$/.test(body.type)) return void res.status(400).json({ error: 'type is namespace:name', code: 'invalid_request' });
        if (body.data !== undefined && (!body.data || typeof body.data !== 'object' || Array.isArray(body.data))) return void res.status(400).json({ error: 'data is an object', code: 'invalid_request' });
        const data = (body.data ?? {}) as Record<string, unknown>;
        const declared = deps.catalog.find(body.type);
        if (declared && declared.publishable !== true) return void res.status(403).json({ error: `the event type ${body.type} belongs to the ${declared.source} plugin`, code: 'reserved_event_type' });
        const issues = declared?.schema ? validateEventData(declared.schema, data) : [];
        if (issues.length) return void res.status(400).json({ error: 'the data does not match the event type', code: 'invalid_data', issues });
        const tooBig = cliEventLimitProblem(body.type, data);
        if (tooBig) return void res.status(400).json({ error: tooBig, code: 'invalid_event' });
        // A delay (contract 28.1): `notBefore` or `delaySeconds`, not both; the event waits in the scheduled events store until it is due
        const delay = resolveEventDelay({ notBefore: body.notBefore, delaySeconds: body.delaySeconds }, Date.now());
        if (!delay.ok) return void res.status(400).json({ error: delay.message, code: delay.code });
        const id = randomUUID();
        try {
            if (delay.notBefore) await deps.bus.publishChecked(body.type, data, undefined, { source: 'manual', id, notBefore: delay.notBefore, ...(req.qcliServerAuth?.userName ? { requestedBy: req.qcliServerAuth.userName } : {}) });
            else await deps.bus.publish(body.type, data, undefined, { source: 'manual', id });
        } catch (err) {
            if (err instanceof CliEventScheduleError) return void res.status(err.status).json({ error: err.message, code: err.code });
            throw err;
        }
        deps.audit?.(req, 'events.publish', `${body.type} ${id}${delay.notBefore ? ` notBefore=${delay.notBefore}` : ''}`);
        res.status(201).json({ id, type: body.type, ...(delay.notBefore ? { notBefore: delay.notBefore } : {}) });
    });

    // The delayed events waiting for their time (contract 28.1); the data is shown only to a caller inside the event's audience, like the history
    router.get('/scheduled', async (req, res) => {
        const p = paging(req, res);
        if (!p) return;
        const admin = deps.can(req, ADMIN);
        const principal = deps.principal(req);
        const pattern = typeof req.query.type === 'string' && req.query.type ? req.query.type : undefined;
        // Rows whose audience the caller is not in are left out like in the history, and `total` counts what is left (contract 30)
        const { items, total } = await deps.bus.listScheduled(pattern, p.page, p.size, admin ? undefined : (e) => inAudience(e));
        res.json({
            total,
            items: items.map((e) => {
                const inside = admin || inAudience(e);
                return {
                    id: e.id,
                    type: e.type,
                    source: e.source,
                    notBefore: e.notBefore,
                    requestedAt: e.requestedAt,
                    ...(admin && e.requestedBy ? { requestedBy: e.requestedBy } : {}),
                    ...(e.correlationId ? { correlationId: e.correlationId } : {}),
                    ...(e.causationId ? { causationId: e.causationId } : {}),
                    hops: e.hops,
                    ...(inside ? { data: admin ? e.data : limitWireData(deps.catalog.find(e.type)?.schema, e.data) } : {}),
                };
            }),
        });

        function inAudience(e: { audience: Record<string, unknown> }): boolean {
            return !(e.audience as { internal?: boolean }).internal && audienceAllows(e.audience, principal, deps.signInRequired());
        }
    });
    router.delete('/scheduled/:id', async (req, res) => {
        const id = req.params.id;
        if (!deps.can(req, OPERATE)) {
            deps.audit?.(req, 'events.scheduled.cancel', `${auditText(id, 64)} refused forbidden`);
            return void refuse(res, OPERATE);
        }
        const gone = () => {
            deps.audit?.(req, 'events.scheduled.cancel', `${auditText(id, 64)} refused unknown_scheduled`);
            return res.status(404).json({ error: `no scheduled event ${id} (it may have gone out already)`, code: 'unknown_scheduled' });
        };
        // Cancelling needs that the caller could see the row (contract 30)
        const row = await deps.bus.findScheduled(id);
        if (!row) return void gone();
        if (!deps.can(req, ADMIN) && ((row.audience as { internal?: boolean }).internal || !audienceAllows(row.audience, deps.principal(req), deps.signInRequired()))) return void gone();
        if (!(await deps.bus.cancelScheduled(id))) return void gone();
        deps.audit?.(req, 'events.scheduled.cancel', id);
        res.status(204).end();
    });

    router.get('/types', (req, res) => {
        const p = paging(req, res);
        if (!p) return;
        const principal = deps.principal(req);
        // Like the catalog: a type whose audience the caller is not in is listed without its fields
        const items = deps.custom
            .list()
            .filter((e) => matchesText(req.query.q, e.type, e.description))
            .map((e) => {
                if (deps.can(req, ADMIN) || audienceAllows(resolveSpec(e.audience), principal, deps.signInRequired())) return e;
                const { schema: _schema, sample: _sample, ...rest } = e;
                return rest;
            });
        res.json(pageOf(items, p));
    });
    const typeFailure = (err: unknown, res: Response): void => {
        if (err instanceof CustomTypeError) return void res.status(err.status).json({ error: err.message, code: err.code, ...(err.issues.length ? { issues: err.issues } : {}) });
        throw err;
    };
    router.post('/types', async (req, res) => {
        if (!need(req, res, ADMIN)) return;
        try {
            const created = await deps.custom.create(req.body, actorOf(req));
            res.status(201).json(created);
        } catch (err) {
            typeFailure(err, res);
        }
    });
    router.put('/types/:type', async (req, res) => {
        if (!need(req, res, ADMIN)) return;
        try {
            res.json(await deps.custom.update(req.params.type, req.body, actorOf(req)));
        } catch (err) {
            typeFailure(err, res);
        }
    });
    router.delete('/types/:type', async (req, res) => {
        if (!need(req, res, ADMIN)) return;
        try {
            await deps.custom.remove(req.params.type, actorOf(req));
            res.status(204).end();
        } catch (err) {
            typeFailure(err, res);
        }
    });

    router.get('/transport', async (_req, res) => {
        const stats = await deps.bus.transportStats();
        res.json({ name: stats.name, durable: stats.durable, instanceId: deps.bus.instanceId, ...(stats.instances !== undefined ? { instances: stats.instances } : {}), groups: stats.groups });
    });

    const statsContext = (req: Request): StatsContext => ({
        bus: deps.bus,
        subscribers: deps.subscribers,
        can: (permission) => deps.can(req, permission),
        connections: () => deps.connections().length,
        declared: (type) => deps.catalog.find(type) !== undefined,
        ...(deps.copies ? { copies: deps.copies } : {}),
    });
    const statsRoute = (handler: (req: Request) => unknown | Promise<unknown>) => async (req: Request, res: Response) => {
        if (!need(req, res, ADMIN)) return;
        try {
            res.json(await handler(req));
        } catch (err) {
            if (err instanceof StatsInputError) return void res.status(400).json({ error: err.message, field: err.field, code: 'invalid_request' });
            if (err instanceof StatsLookupError) return void res.status(err.status).json({ error: err.message, code: err.code });
            throw err;
        }
    };
    // Numbers per type and per subscriber (contract 27.2)
    router.get('/stats', statsRoute((req) => eventStats(statsContext(req), req.query)));
    router.get('/stats/history', statsRoute((req) => eventStatsHistory(statsContext(req), req.query)));
    router.get('/types/:type/stats', statsRoute((req) => eventTypeStats(statsContext(req), req.params.type)));
    router.get(
        '/subscribers/:key/stats',
        statsRoute((req) => {
            // A key is already URL-safe (`user%3A%2A`): the raw segment is the key; a client that encoded it once more is understood too
            const raw = (req.originalUrl.split('?')[0].match(/\/subscribers\/([^/]+)\/stats$/) ?? [])[1] ?? req.params.key;
            return eventSubscriberStats(statsContext(req), raw).catch(async (err) => {
                if (err instanceof StatsLookupError && err.status === 404) {
                    let decoded = raw;
                    try {
                        decoded = decodeURIComponent(raw);
                    } catch {
                        // not encoded text
                    }
                    if (decoded !== raw) return eventSubscriberStats(statsContext(req), decoded);
                }
                throw err;
            });
        }),
    );

    // The groups, which are the queues (contract 28.3)
    router.get('/groups', async (req, res) => {
        if (!need(req, res, ADMIN)) return;
        const p = paging(req, res);
        if (!p) return;
        const items = (await deps.bus.listGroups()).filter((g) => matchesText(req.query.q, g.group, g.pattern, g.title ?? '', g.source)).sort((a, b) => a.group.localeCompare(b.group));
        res.json(pageOf(items, p));
    });

    // Operating a group (contract 28.2): `events:operate`, audited with who, group and count (or old and new state); a system group needs `confirm=<group>`
    const operate = (action: (req: Request, group: string, confirm: string | undefined) => Promise<{ body: unknown; audit: string }>, event: string, groupOf: (req: Request) => unknown = (req) => req.params.group) => async (req: Request, res: Response) => {
        const asked = groupOf(req);
        // What goes into an audit entry is cleaned and cut: it comes from the caller
        const group = auditText(asked);
        if (!deps.can(req, OPERATE)) {
            deps.audit?.(req, event, `${group} refused forbidden`);
            return void refuse(res, OPERATE);
        }
        if (typeof asked !== 'string' || !asked) return void res.status(400).json({ error: 'group is required', code: 'group_required' });
        const raw = typeof req.query.confirm === 'string' ? req.query.confirm : (req.body as { confirm?: unknown } | undefined)?.confirm;
        const confirm = typeof raw === 'string' ? raw : undefined;
        try {
            const done = await action(req, asked, confirm);
            deps.audit?.(req, event, `${group} ${done.audit}`);
            res.json(done.body);
        } catch (err) {
            // Every attempt leaves an entry (contract 30): refused with the code, or failed with the message
            if (err instanceof CliEventGroupError) {
                deps.audit?.(req, event, `${group} refused ${err.code}`);
                return void res.status(err.status).json({ error: err.message, code: err.code });
            }
            deps.audit?.(req, event, `${group} failed ${auditText((err as Error)?.message ?? err)}`);
            // Express 4 does not catch a rejected async handler: answer here, with no detail of the failure
            return void res.status(500).json({ error: `${group}: the action failed`, code: 'action_failed' });
        }
    };
    for (const [path, state] of [['pause', 'paused'], ['resume', 'running']] as const) {
        router.post(
            `/groups/:group/${path}`,
            operate(async (_req, group, confirm) => {
                const info = await deps.bus.requireGroup(group);
                const done = await deps.bus.setGroupState(group, state, { confirm });
                return { body: { group, state: done.state, previous: done.previous, durable: done.durable, ...(info.pauseEffect ? { pauseEffect: info.pauseEffect } : {}) }, audit: `${done.previous} -> ${done.state}` };
            }, `events.group.${path}`),
        );
    }
    router.post(
        '/groups/:group/purge',
        operate(async (_req, group, confirm) => {
            const done = await deps.bus.purgeGroup(group, { confirm });
            return { body: { group, purged: done.purged }, audit: String(done.purged) };
        }, 'events.group.purge'),
    );
    for (const action of ['replay', 'discard'] as const) {
        router.post(
            `/groups/:group/dead-letters/${action}-all`,
            operate(async (req, group, confirm) => {
                const asked = typeof req.query.before === 'string' ? req.query.before : (req.body as { before?: unknown } | undefined)?.before;
                const done = await deps.bus.actOnAllDeadLetters(group, action, { confirm, ...(typeof asked === 'string' && asked.length <= 40 ? { before: asked } : {}) });
                return { body: { group, count: done.count, more: done.more, before: done.before }, audit: `${done.count}${done.more ? '+' : ''}` };
            }, `events.group.${action}-all`),
        );
    }

    router.get('/subscribers', async (req, res) => {
        if (!need(req, res, ADMIN)) return;
        // `size` is up to 500 here (contract 26.2); the rest of the paging is the usual
        const whole = (raw: unknown, name: string, fallback: number, max: number): number | undefined => {
            if (raw === undefined || raw === '') return fallback;
            const n = typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : NaN;
            if (!Number.isInteger(n) || n < 1 || n > max) {
                res.status(400).json({ error: `${name} must be a whole number from 1 to ${max}`, field: name });
                return undefined;
            }
            return n;
        };
        const page = whole(req.query.page, 'page', 1, 1_000_000);
        if (page === undefined) return;
        const size = whole(req.query.size, 'size', 20, 500);
        if (size === undefined) return;
        const text = (v: unknown) => (typeof v === 'string' && v ? v : undefined);
        const { entries, incomplete } = await deps.subscribers.collect();
        const answer = queryEventSubscribers(entries, { type: text(req.query.type), kind: text(req.query.kind), q: text(req.query.q), page, size }, (permission) => deps.can(req, permission));
        res.json({ ...answer, ...(incomplete ? { incomplete: true } : {}) });
    });

    router.get('/history', async (req, res) => {
        const p = paging(req, res);
        if (!p) return;
        const admin = deps.can(req, ADMIN);
        // What one subscriber received (contract 27.2): only a transport that records its deliveries can say; the others answer `recorded: false`
        const subscriber = typeof req.query.subscriber === 'string' && req.query.subscriber ? req.query.subscriber : undefined;
        if (subscriber !== undefined) {
            if (!need(req, res, ADMIN)) return;
            const { entries } = await deps.subscribers.collect();
            const item = queryEventSubscribers(entries, { page: 1, size: Number.MAX_SAFE_INTEGER }, (perm) => deps.can(req, perm)).items.find((i) => i.key === subscriber);
            if (!item) return void res.status(404).json({ error: `no subscriber ${subscriber}`, code: 'unknown_subscriber' });
            const delivered = item.group ? await deps.bus.deliveredTo(item.group, p.page, p.size) : undefined;
            // The same shape as the rest of the route: never the raw event with its audience and flags
            return void res.json(delivered ? { total: delivered.total, items: delivered.items.map((e) => historyItem(e, e.data)), recorded: true } : { items: [], total: 0, recorded: false });
        }
        const principal = deps.principal(req);
        const type = typeof req.query.type === 'string' && req.query.type ? req.query.type : undefined;
        const correlationId = typeof req.query.correlationId === 'string' ? req.query.correlationId : undefined;
        const items = deps
            .bus.history()
            .filter((e) => (!type || cliEventPatternMatches(e.type, type)) && (!correlationId || e.correlationId === correlationId) && matchesText(req.query.q, e.type, e.source))
            .filter((e) => admin || (!e.audience.internal && audienceAllows(e.audience, principal, deps.signInRequired())))
            .reverse()
            .map((e) => historyItem(e, admin ? e.data : limitWireData(deps.catalog.find(e.type)?.schema, e.data)));
        res.json(pageOf(items, p));
    });

    router.get('/connections', (req, res) => {
        if (!need(req, res, ADMIN)) return;
        const p = paging(req, res);
        if (!p) return;
        res.json(pageOf([...deps.connections()].sort((a, b) => (a.connectedAt < b.connectedAt ? 1 : -1)), p));
    });

    router.get('/dead-letters', async (req, res) => {
        if (!need(req, res, ADMIN)) return;
        const p = paging(req, res);
        if (!p) return;
        const group = typeof req.query.group === 'string' ? req.query.group : '';
        if (!group) return void res.status(400).json({ error: 'group is required', code: 'group_required' });
        if (!(await knownGroup(deps.bus, group))) return void res.status(404).json({ error: `unknown group ${group}`, code: 'unknown_group' });
        res.json(await deps.bus.deadLetters(group, p.page, p.size));
    });
    // The older routes by ids (or, without ids, the whole group) obey the same rules as the group's actions: `events:operate`, no anonymous caller on a
    // server without sign-in, `confirm=<group>` for a system group, 500 a call, audited (contract 32)
    for (const action of ['replay', 'discard'] as const) {
        router.post(
            `/dead-letters/${action}`,
            operate(
                async (req, group, confirm) => {
                    const { ids, before } = (req.body ?? {}) as { ids?: unknown; before?: unknown };
                    if (ids !== undefined && !(Array.isArray(ids) && ids.every((i) => typeof i === 'string'))) throw new CliEventGroupError(400, 'invalid_request', 'ids is a list of ids');
                    const key = action === 'replay' ? 'replayed' : 'discarded';
                    if (ids !== undefined && (ids as string[]).length > 0) {
                        const done = await deps.bus.actOnDeadLetterIds(group, action, ids as string[], { confirm });
                        return { body: { [key]: done.count }, audit: String(done.count) };
                    }
                    const done = await deps.bus.actOnAllDeadLetters(group, action, { confirm, ...(typeof before === 'string' && before.length <= 40 ? { before } : {}) });
                    return { body: { [key]: done.count, more: done.more, before: done.before }, audit: `${done.count}${done.more ? '+' : ''}` };
                },
                `events.${action}`,
                (req) => ((req.body ?? {}) as { group?: unknown }).group,
            ),
        );
    }

    return router;
}

/** Text from a caller as it goes into an audit entry: no control characters, cut. */
function auditText(value: unknown, max = 200): string {
    return String(typeof value === 'string' ? value : '').replace(/[\u0000-\u001f\u007f-\u009f\p{Cf}\u2028\u2029]/gu, ' ').slice(0, max);
}

async function knownGroup(bus: CliEventBus, group: string): Promise<boolean> {
    return (await bus.transportStats()).groups.some((g) => g.group === group);
}

function historyItem(e: CliEvent, data: Record<string, unknown>) {
    return {
        id: e.id,
        type: e.type,
        timestamp: e.timestamp,
        source: e.source,
        ...(e.correlationId ? { correlationId: e.correlationId } : {}),
        ...(e.causationId ? { causationId: e.causationId } : {}),
        hops: e.hops,
        data,
    };
}

/** A declaration's audience as the resolved form `audienceAllows` reads (the declaration says who, the principal decides). */
function resolveSpec(spec: unknown): { internal?: true; authenticated?: true; permission?: string; userId?: string } {
    if (spec === 'internal') return { internal: true };
    if (spec === 'authenticated') return { authenticated: true };
    const s = spec as { permission?: string; user?: boolean } | undefined;
    // `user: true` is a person's own events: listed in the catalog to anyone who is signed in
    return { ...(s?.permission ? { permission: s.permission } : {}), ...(s?.user && !s.permission ? { authenticated: true as const } : {}) };
}
