import { eventSubscriberKey, queryEventSubscribers, type CliEventSubscriber } from '@qodalis/cli-server-abstractions';
import type { CliEventBus } from '../services/cli-event-bus';
import type { CliEventSubscribersRegistry } from './cli-event-subscribers';
import {
    historyWindow,
    rateOf,
    statsAnswer,
    type GroupGauges,
    type StatsPoint,
    type StatsTotals,
    type SubscriberCounter,
    type SubscriberStatsRow,
    type TypeStatsRow,
} from './cli-event-stats';

/** One point of a history as the API writes it. */
export interface StatsPointJson {
    t: number;
    published: number;
    delivered: number;
    failed: number;
    pending: number;
    inFlight: number;
    dead: number;
}

export const pointJson = (p: StatsPoint): StatsPointJson => ({ t: p[0], published: p[1], delivered: p[2], failed: p[3], pending: p[4], inFlight: p[5], dead: p[6] });

export interface EventStatsAnswer {
    enabled: true;
    instanceId: string;
    instances: number;
    since: string;
    totals: StatsTotals;
    types: TypeStatsRow[];
    subscribers: SubscriberStatsRow[];
}
export interface EventStatsDisabled {
    enabled: false;
}
export interface EventHistoryAnswer {
    enabled: true;
    step: number;
    points: StatsPointJson[];
}
export interface EventTypeStatsAnswer extends TypeStatsRow {
    enabled: true;
    /** Delayed events of this type waiting for their time (contract 28.1). */
    scheduled?: number;
    step: number;
    points: StatsPointJson[];
}
export interface EventSubscriberStatsAnswer extends SubscriberStatsRow {
    enabled: true;
    step: number;
    points: StatsPointJson[];
}

/** An error the caller turns into a status and a code. */
export class StatsLookupError extends Error {
    constructor(
        readonly status: number,
        readonly code: string,
        message: string,
    ) {
        super(message);
    }
}

export interface StatsContext {
    bus: CliEventBus;
    subscribers: CliEventSubscribersRegistry;
    can: (permission: string) => boolean;
    connections: () => number;
    /** Whether a type is declared (a declared type that was never published answers zeros). */
    declared: (type: string) => boolean;
    now?: () => number;
}

const iso = (ms: number): string => new Date(ms).toISOString();

async function visibleItems(ctx: StatsContext): Promise<Map<string, CliEventSubscriber>> {
    const { entries } = await ctx.subscribers.collect();
    const all = queryEventSubscribers(entries, { page: 1, size: Number.MAX_SAFE_INTEGER }, ctx.can).items;
    const map = new Map<string, CliEventSubscriber>();
    for (const item of all) if (item.key !== undefined && !map.has(item.key)) map.set(item.key, item);
    return map;
}

async function gaugesOf(bus: CliEventBus): Promise<{ gauges: Map<string, GroupGauges>; instances: number }> {
    const gauges = new Map<string, GroupGauges>();
    let instances = 1;
    try {
        const t = await bus.transportStats();
        instances = t.instances ?? 1;
        for (const g of t.groups) gauges.set(eventSubscriberKey({ kind: 'handler', pattern: g.pattern, source: g.source, group: g.group })!, { pending: g.pending, inFlight: g.inFlight, dead: g.dead });
    } catch {
        // The transport does not answer: no backlog numbers
    }
    return { gauges, instances };
}

function subscriberRow(c: SubscriberCounter, gauges: Map<string, GroupGauges>, item: CliEventSubscriber | undefined): SubscriberStatsRow | undefined {
    // The counter of a flow or job is shown only to a caller who may see that flow or job (its key holds the id)
    if ((c.meta.kind === 'flow' || c.meta.kind === 'job') && !item) return undefined;
    const g = gauges.get(c.key);
    return {
        key: c.key,
        kind: c.meta.kind,
        source: c.meta.source,
        ...(c.meta.group ? { group: c.meta.group } : {}),
        ...(item?.id !== undefined ? { id: item.id } : {}),
        ...(item?.title ? { title: item.title } : {}),
        delivered: c.delivered,
        failed: c.failed,
        retried: c.retried,
        deadLettered: c.deadLettered,
        pending: g?.pending ?? 0,
        inFlight: g?.inFlight ?? 0,
        dead: g?.dead ?? 0,
        rate: rateOf(c.ring),
        ...(c.lastDeliveredAt ? { lastDeliveredAt: iso(c.lastDeliveredAt) } : {}),
        ...(c.lastFailedAt ? { lastFailedAt: iso(c.lastFailedAt) } : {}),
        ...(c.lastError !== undefined ? { lastError: c.lastError } : {}),
    };
}

/** Every subscriber row: the counters, plus the groups of the transport that have no counter yet. */
async function allSubscriberRows(ctx: StatsContext): Promise<{ rows: SubscriberStatsRow[]; instances: number }> {
    const stats = ctx.bus.stats!;
    const [{ gauges, instances }, items] = await Promise.all([gaugesOf(ctx.bus), visibleItems(ctx)]);
    const rows: SubscriberStatsRow[] = [];
    const seen = new Set<string>();
    for (const c of stats.allSubscribers()) {
        seen.add(c.key);
        const row = subscriberRow(c, gauges, items.get(c.key));
        if (row) rows.push(row);
    }
    for (const [key, g] of gauges) {
        if (seen.has(key) || (!g.pending && !g.inFlight && !g.dead)) continue;
        const item = items.get(key);
        rows.push({ key, kind: item?.kind ?? 'handler', source: item?.source ?? 'core', ...(item?.group ? { group: item.group } : {}), ...(item?.title ? { title: item.title } : {}), delivered: 0, failed: 0, retried: 0, deadLettered: 0, pending: g.pending, inFlight: g.inFlight, dead: g.dead, rate: 0 });
    }
    return { rows, instances };
}

function limitOf(raw: unknown, name: string, fallback: number, max: number): number {
    if (raw === undefined || raw === '') return fallback;
    const n = typeof raw === 'number' ? raw : typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : NaN;
    if (!Number.isInteger(n) || n < 1 || n > max) throw new StatsLookupError(400, 'invalid_request', `${name} must be a whole number from 1 to ${max}`);
    return n;
}

/** `GET /events/stats` (and the command's overview). */
export async function eventStats(ctx: StatsContext, query: { types?: unknown; subscribers?: unknown }): Promise<EventStatsAnswer | EventStatsDisabled> {
    const stats = ctx.bus.stats;
    if (!stats) return { enabled: false };
    const nTypes = limitOf(query.types, 'types', 10, 100);
    const nSubs = limitOf(query.subscribers, 'subscribers', 10, 100);
    const { rows, instances } = await allSubscriberRows(ctx);
    const typeRows = [...stats.allTypes()].map((c) => stats.typeRow(c));
    const { gauges } = await gaugesOf(ctx.bus);
    const totalGauges = { pending: 0, inFlight: 0, dead: 0 };
    for (const g of gauges.values()) {
        totalGauges.pending += g.pending;
        totalGauges.inFlight += g.inFlight;
        totalGauges.dead += g.dead;
    }
    const t = stats.totalsOf();
    const answer = statsAnswer(typeRows, rows, { types: nTypes, subscribers: nSubs });
    // The delayed events waiting for their time (contract 28.1): per type, and in all
    const scheduled = await ctx.bus.scheduledCounts().catch(() => ({}) as Record<string, number>);
    const scheduledTotal = Object.values(scheduled).reduce((n, c) => n + c, 0);
    return {
        enabled: true,
        instanceId: ctx.bus.instanceId,
        instances,
        since: iso(stats.since),
        totals: { published: t.published, delivered: t.delivered, failed: t.failed, ...totalGauges, socketsSent: stats.socketsSent, socketsDropped: stats.socketsDropped, connections: ctx.connections(), rates: t.rates, scheduled: scheduledTotal },
        types: answer.types.map((row) => ({ ...row, scheduled: scheduled[row.type] ?? 0 })),
        subscribers: answer.subscribers,
    };
}

function pointsOf(ctx: StatsContext, kind: 'total' | 'type' | 'subscriber', name: string | undefined, query: { from?: unknown; to?: unknown; step?: unknown }): { step: number; points: StatsPointJson[] | undefined } {
    const now = Math.floor((ctx.now?.() ?? Date.now()) / 1000);
    const window = historyWindow(query, now);
    return { step: window.step, points: ctx.bus.stats!.history(kind, name, window)?.map(pointJson) };
}

/** `GET /events/stats/history`. */
export async function eventStatsHistory(ctx: StatsContext, query: { from?: unknown; to?: unknown; step?: unknown; type?: unknown; subscriber?: unknown }): Promise<EventHistoryAnswer | EventStatsDisabled> {
    const stats = ctx.bus.stats;
    if (!stats) return { enabled: false };
    const type = typeof query.type === 'string' && query.type ? query.type : undefined;
    const subscriber = typeof query.subscriber === 'string' && query.subscriber ? query.subscriber : undefined;
    if (type && subscriber) throw new StatsLookupError(400, 'invalid_request', 'ask for a type or a subscriber, not both');
    // A flow's or job's numbers are for a caller who may read it: for anyone else its key answers as one that does not exist (contract 30)
    if (subscriber && /^(flow|job|flow-wait)~/.test(subscriber) && !(await visibleItems(ctx)).has(subscriber)) throw new StatsLookupError(404, 'unknown_subscriber', `no subscriber ${subscriber}`);
    const kind = type ? 'type' : subscriber ? 'subscriber' : 'total';
    const name = type ?? subscriber;
    const r = pointsOf(ctx, kind, name, query);
    if (!r.points) throw new StatsLookupError(404, 'no_history', `${type ? `the type ${type}` : `the subscriber ${subscriber}`} was never among the busiest, so it has no history`);
    return { enabled: true, step: r.step, points: r.points };
}

/** `GET /events/types/<type>/stats`. */
export async function eventTypeStats(ctx: StatsContext, type: string): Promise<EventTypeStatsAnswer | EventStatsDisabled> {
    const stats = ctx.bus.stats;
    if (!stats) return { enabled: false };
    const c = stats.typeCounter(type);
    if (!c && !ctx.declared(type)) throw new StatsLookupError(404, 'unknown_type', `no event type ${type} was published or declared`);
    const row: TypeStatsRow = c ? stats.typeRow(c) : { type, published: 0, delivered: 0, rate: 0 };
    const now = Math.floor((ctx.now?.() ?? Date.now()) / 1000);
    const points = stats.history('type', type, { from: now - 3600, to: now, step: 10 })?.map(pointJson) ?? [];
    const scheduled = (await ctx.bus.scheduledCounts().catch(() => ({}) as Record<string, number>))[type] ?? 0;
    return { enabled: true, ...row, scheduled, step: 10, points };
}

/** `GET /events/subscribers/<key>/stats`: the key as the list gives it (the raw path segment, or its decoded form). */
export async function eventSubscriberStats(ctx: StatsContext, key: string): Promise<EventSubscriberStatsAnswer | EventStatsDisabled> {
    const stats = ctx.bus.stats;
    if (!stats) return { enabled: false };
    const { rows } = await allSubscriberRows(ctx);
    let row = rows.find((r) => r.key === key);
    if (!row) {
        // A subscriber that exists but was never counted (nothing delivered yet) answers zeros
        const items = await visibleItems(ctx);
        const item = items.get(key);
        if (!item) throw new StatsLookupError(404, 'unknown_subscriber', `no subscriber ${key}`);
        row = { key, kind: item.kind, source: item.source, ...(item.group ? { group: item.group } : {}), ...(item.id !== undefined ? { id: item.id } : {}), ...(item.title ? { title: item.title } : {}), delivered: 0, failed: 0, retried: 0, deadLettered: 0, pending: 0, inFlight: 0, dead: 0, rate: 0 };
    }
    const now = Math.floor((ctx.now?.() ?? Date.now()) / 1000);
    const points = stats.history('subscriber', key, { from: now - 3600, to: now, step: 10 })?.map(pointJson) ?? [];
    return { enabled: true, ...row, step: 10, points };
}
