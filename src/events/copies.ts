import { hostname } from 'os';
import type { CliEvent } from '@qodalis/cli-server-abstractions';
import type { CliEventBus } from '../services/cli-event-bus';

/** The internal broadcast every copy publishes (contract 29.1). */
export const HEARTBEAT_EVENT = 'server:heartbeat';
/** A warning or error line another copy forwards (contract 29.1). */
export const LOG_REMOTE_EVENT = 'log:remote';
export const HEARTBEAT_MS = 15_000;
/** How long the last heartbeat of a copy is kept. */
export const COPY_TTL_MS = 120_000;
/** Copies remembered (a peer cannot grow the memory by inventing instance ids). */
export const MAX_COPIES = 200;
export const MAX_HEARTBEAT_BYTES = 65_536;
/** A problem is reported only after it held this long, and never in this time after this copy started. */
export const PROBLEM_GRACE_MS = 60_000;
/** The lists inside one heartbeat (longer ones are cut). */
export const HEARTBEAT_LIMITS = { text: 200, plugins: 200, groups: 200, health: 50, types: 50 } as const;
export const COPY_ROLES = ['all', 'web', 'worker'] as const;
export type CopyRole = (typeof COPY_ROLES)[number];

export interface HeartbeatGroupNumbers {
    group: string;
    delivered: number;
    failed: number;
    retried: number;
    dead: number;
}
export interface HeartbeatRuns {
    /** This copy runs the jobs scheduler; null when the jobs plugin is not mounted here. */
    jobs: boolean | null;
    flows: boolean | null;
    outbox: boolean | null;
    /** The groups this copy consumes. */
    groups: string[];
}
export interface Heartbeat {
    instanceId: string;
    role: CopyRole;
    version: string;
    startedAt: string;
    host: string;
    /** `id@version`. */
    plugins: string[];
    runs: HeartbeatRuns;
    /** The failing health entries. */
    health: Array<{ id: string; name: string; error?: string }>;
    /** `cpu` is percent of ONE core (can exceed 100; divide by `cores` for the machine's share), `memory` the resident MB, like `GET /status`. */
    status: { cpu: number | null; cores?: number; memory: number | null };
    events: {
        published: number;
        delivered: number;
        failed: number;
        groups: HeartbeatGroupNumbers[];
        /** Published per type, for the busiest. */
        types: Array<{ type: string; published: number }>;
    };
}

/** Control, bidirectional and zero-width (format) characters, and the line and paragraph separators. */
const CONTROL = /[\u0000-\u001f\u007f-\u009f\p{Cf}\u2028\u2029]/gu;
/** Text from a peer: no control, bidirectional or zero-width characters, at most `max` characters. */
export function cleanPeerText(value: unknown, max: number = HEARTBEAT_LIMITS.text): string {
    return typeof value === 'string' ? value.replace(CONTROL, ' ').trim().slice(0, max) : '';
}
/** Numbers from a peer stop at 2^53 - 1 (and sums too), so a total is never `Infinity`, which JSON sends as `null`. */
export const MAX_PEER_NUMBER = Number.MAX_SAFE_INTEGER;
const count = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.min(Math.floor(v), MAX_PEER_NUMBER) : 0);
const orNull = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.min(v, MAX_PEER_NUMBER) : null);
const add = (a: number, b: number): number => Math.min(a + b, MAX_PEER_NUMBER);
const flag = (v: unknown): boolean | null => (typeof v === 'boolean' ? v : null);
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

export type HeartbeatCheck = { ok: true; heartbeat: Heartbeat } | { ok: false; reason: 'too_large' | 'malformed' };

/**
 * What a heartbeat from a peer is, as data: the shape and the sizes are checked, text is cleaned, lists are cut to their caps, unknown fields are
 * left out. A heartbeat over 64 KB or without an instance id, role, version and start time is dropped. `bytes` is the size of the data as sent.
 */
export function validateHeartbeat(raw: unknown, bytes: number): HeartbeatCheck {
    if (bytes > MAX_HEARTBEAT_BYTES) return { ok: false, reason: 'too_large' };
    if (!isObject(raw)) return { ok: false, reason: 'malformed' };
    const instanceId = cleanPeerText(raw.instanceId, 100);
    const version = cleanPeerText(raw.version, 100);
    const startedAtText = cleanPeerText(raw.startedAt, 40);
    const startedAtMs = Date.parse(startedAtText);
    if (!instanceId || !version || Number.isNaN(startedAtMs) || !(COPY_ROLES as readonly string[]).includes(raw.role as string)) return { ok: false, reason: 'malformed' };
    const runs = isObject(raw.runs) ? raw.runs : {};
    const status = isObject(raw.status) ? raw.status : {};
    const events = isObject(raw.events) ? raw.events : {};
    const groups = list(events.groups)
        .filter(isObject)
        .slice(0, HEARTBEAT_LIMITS.groups)
        .map((g) => ({ group: cleanPeerText(g.group, 100), delivered: count(g.delivered), failed: count(g.failed), retried: count(g.retried), dead: count(g.dead) }))
        .filter((g) => g.group);
    const types = list(events.types)
        .filter(isObject)
        .slice(0, HEARTBEAT_LIMITS.types)
        .map((t) => ({ type: cleanPeerText(t.type, 200), published: count(t.published) }))
        .filter((t) => t.type);
    return {
        ok: true,
        heartbeat: {
            instanceId,
            role: raw.role as CopyRole,
            version,
            startedAt: new Date(startedAtMs).toISOString(),
            host: cleanPeerText(raw.host),
            plugins: list(raw.plugins).slice(0, HEARTBEAT_LIMITS.plugins).map((p) => cleanPeerText(p, 200)).filter(Boolean),
            runs: {
                jobs: flag(runs.jobs),
                flows: flag(runs.flows),
                outbox: flag(runs.outbox),
                groups: list(runs.groups).slice(0, HEARTBEAT_LIMITS.groups).map((g) => cleanPeerText(g, 100)).filter(Boolean),
            },
            health: list(raw.health)
                .filter(isObject)
                .slice(0, HEARTBEAT_LIMITS.health)
                .map((h) => ({ id: cleanPeerText(h.id, 100), name: cleanPeerText(h.name, 100), ...(cleanPeerText(h.error, 300) ? { error: cleanPeerText(h.error, 300) } : {}) }))
                .filter((h) => h.id),
            status: { cpu: orNull(status.cpu), ...(orNull(status.cores) !== null ? { cores: Math.floor(orNull(status.cores)!) } : {}), memory: orNull(status.memory) },
            events: { published: count(events.published), delivered: count(events.delivered), failed: count(events.failed), groups, types },
        },
    };
}

export interface SummedEvents {
    published: number;
    delivered: number;
    failed: number;
    groups: Map<string, HeartbeatGroupNumbers>;
    types: Map<string, number>;
}

/** The event numbers of the given copies added together (`GET /events/stats`; with one heartbeat, that copy's numbers). */
export function sumEvents(heartbeats: readonly Heartbeat[]): SummedEvents {
    const sum: SummedEvents = { published: 0, delivered: 0, failed: 0, groups: new Map(), types: new Map() };
    for (const hb of heartbeats) {
        sum.published = add(sum.published, hb.events.published);
        sum.delivered = add(sum.delivered, hb.events.delivered);
        sum.failed = add(sum.failed, hb.events.failed);
        for (const g of hb.events.groups) {
            const at = sum.groups.get(g.group) ?? { group: g.group, delivered: 0, failed: 0, retried: 0, dead: 0 };
            at.delivered = add(at.delivered, g.delivered);
            at.failed = add(at.failed, g.failed);
            at.retried = add(at.retried, g.retried);
            at.dead = add(at.dead, g.dead);
            sum.groups.set(g.group, at);
        }
        for (const t of hb.events.types) sum.types.set(t.type, add(sum.types.get(t.type) ?? 0, t.published));
    }
    return sum;
}

/** How many of the copies consume the group. */
export const consumersOf = (heartbeats: readonly Heartbeat[], group: string): number => heartbeats.filter((h) => h.runs.groups.includes(group)).length;

export type ProblemKind = 'no_consumer' | 'jobs_not_run' | 'flows_not_run' | 'outbox_not_run' | 'versions' | 'plugin_sets';
export interface Problem {
    kind: ProblemKind;
    /** One per group for `no_consumer`, else the kind. */
    key: string;
    title: string;
    detail: string;
    /** The time the problem began (ms). */
    since: number;
}
export interface ProblemObservation {
    /** The time of the observation (ms). */
    now: number;
    /** When this copy started (ms). */
    startedAt: number;
    /** The events service is failing or the transport does not answer: what the heartbeats say is not to be trusted. */
    suppressed: boolean;
    /** The copies with a fresh heartbeat, this one included. */
    copies: readonly Heartbeat[];
    /** The groups with a backlog (`pending` above 0). */
    backlog: readonly string[];
}

const RUN_KINDS: Array<{ kind: ProblemKind; run: 'jobs' | 'flows' | 'outbox'; title: string }> = [
    { kind: 'jobs_not_run', run: 'jobs', title: 'No copy runs the jobs scheduler' },
    { kind: 'flows_not_run', run: 'flows', title: 'No copy runs the flows worker' },
    { kind: 'outbox_not_run', run: 'outbox', title: 'No copy relays the event outbox' },
];

/** The conditions that hold now (before any waiting). */
export function problemConditions(copies: readonly Heartbeat[], backlog: readonly string[]): Array<Omit<Problem, 'since'>> {
    const out: Array<Omit<Problem, 'since'>> = [];
    for (const group of [...new Set(backlog)].sort()) {
        if (consumersOf(copies, group) === 0) out.push({ kind: 'no_consumer', key: `no_consumer:${group}`, title: `No copy consumes ${group}`, detail: `The group ${group} has events waiting and no copy consumes it` });
    }
    for (const { kind, run, title } of RUN_KINDS) {
        const mounted = copies.filter((c) => c.runs[run] !== null);
        if (mounted.length > 0 && !mounted.some((c) => c.runs[run] === true)) out.push({ kind, key: kind, title, detail: `${mounted.length} of ${copies.length} copies have the plugin and none of them runs it` });
    }
    const versions = [...new Set(copies.map((c) => c.version))].sort();
    if (versions.length > 1) out.push({ kind: 'versions', key: 'versions', title: 'Copies run different versions', detail: versions.join(', ') });
    const sets = new Set(copies.map((c) => [...c.plugins].sort().join(',')));
    if (sets.size > 1) {
        const all = copies.map((c) => new Set(c.plugins));
        const differing = [...new Set(copies.flatMap((c) => c.plugins))].filter((p) => all.some((s) => !s.has(p))).sort();
        out.push({ kind: 'plugin_sets', key: 'plugin_sets', title: 'Copies have different plugins', detail: differing.slice(0, 20).join(', ') });
    }
    return out;
}

/**
 * Reports a problem only after it held for 60 seconds without a break, and not in the first 60 seconds after this copy started (the other copies'
 * heartbeats have not all arrived yet). While suppressed nothing is reported and every wait starts again.
 */
export class ProblemTracker {
    private readonly firstSeen = new Map<string, number>();
    private latest: Problem[] = [];

    constructor(private readonly graceMs: number = PROBLEM_GRACE_MS) {}

    observe(o: ProblemObservation): Problem[] {
        if (o.suppressed) {
            this.firstSeen.clear();
            return (this.latest = []);
        }
        const conditions = problemConditions(o.copies, o.backlog);
        const keys = new Set(conditions.map((c) => c.key));
        for (const key of [...this.firstSeen.keys()]) if (!keys.has(key)) this.firstSeen.delete(key);
        const reported: Problem[] = [];
        for (const c of conditions) {
            const since = this.firstSeen.get(c.key) ?? o.now;
            this.firstSeen.set(c.key, since);
            if (o.now - since >= this.graceMs && o.now - o.startedAt >= this.graceMs) reported.push({ ...c, since });
        }
        return (this.latest = reported);
    }

    current(): Problem[] {
        return this.latest;
    }
}

/** What a copy says about itself and its transport, from the host. */
export interface CopiesSource {
    version: string;
    role?: CopyRole;
    plugins(): string[];
    runs(): { jobs: boolean | null; flows: boolean | null; outbox: boolean | null };
    failing(): Array<{ id: string; name: string; error?: string }>;
    status(): Heartbeat['status'];
    /** The events service is failing now. */
    eventsFailing(): boolean;
    /** Reports a problem as a health entry (failing) or its end (`failing` false). */
    report?(key: string, title: string, failing: boolean, detail?: string): void;
    host?: string;
    now?: () => number;
}

export interface CopyInfo {
    instanceId: string;
    self: boolean;
    role: CopyRole;
    version: string;
    startedAt: string;
    host: string;
    /** Seconds since the last heartbeat (0 for this copy). */
    heartbeatAge: number;
    plugins: string[];
    runs: HeartbeatRuns;
    health: Heartbeat['health'];
    status: Heartbeat['status'];
}

/** Keeps the last heartbeat of every copy, publishes this copy's, and finds what is wrong with the set (contract 29.1). */
export class CopiesService {
    private readonly seen = new Map<string, { heartbeat: Heartbeat; at: number }>();
    private readonly tracker = new ProblemTracker();
    private timer?: ReturnType<typeof setInterval>;
    private unsubscribe?: () => void;
    private startedAt: number;
    private dropped = 0;
    private reportedKeys = new Set<string>();
    private ticking = false;
    /** CPU is sampled once per beat and kept: building an answer never samples (a reading resets the window it measures). */
    private status?: Heartbeat['status'];
    private chain: Promise<void> = Promise.resolve();
    readonly host: string;
    private readonly now: () => number;

    constructor(
        private readonly bus: CliEventBus,
        private readonly source: CopiesSource,
    ) {
        this.now = source.now ?? (() => Date.now());
        this.startedAt = this.now();
        this.host = cleanPeerText(source.host ?? hostname());
        bus.consumersOf = (group) => this.consumersOf(group);
    }

    /** Starts listening to the other copies and sending this copy's heartbeat. */
    start(): void {
        if (this.timer) return;
        this.startedAt = this.now();
        this.unsubscribe = this.bus.subscribeUnlisted(HEARTBEAT_EVENT, (event) => this.receive(event));
        this.timer = setInterval(() => void (this.ticking || this.tick()), HEARTBEAT_MS);
        this.timer.unref?.();
        void this.tick();
    }

    stop(): void {
        if (this.timer) clearInterval(this.timer);
        this.timer = undefined;
        this.unsubscribe?.();
        this.unsubscribe = undefined;
    }

    /** This copy's heartbeat now. */
    build(): Heartbeat {
        const stats = this.bus.stats;
        const groups: HeartbeatGroupNumbers[] = [];
        const types: Array<{ type: string; published: number }> = [];
        let totals = { published: 0, delivered: 0, failed: 0 };
        if (stats) {
            const t = stats.totalsOf();
            totals = { published: t.published, delivered: t.delivered, failed: t.failed };
            const byGroup = new Map<string, HeartbeatGroupNumbers>();
            for (const c of stats.allSubscribers()) {
                const group = c.meta.group;
                if (c.meta.kind !== 'handler' || !group) continue;
                const at = byGroup.get(group) ?? { group, delivered: 0, failed: 0, retried: 0, dead: 0 };
                at.delivered += c.delivered;
                at.failed += c.failed;
                at.retried += c.retried;
                at.dead += c.deadLettered;
                byGroup.set(group, at);
            }
            groups.push(...[...byGroup.values()].slice(0, HEARTBEAT_LIMITS.groups));
            for (const c of stats.allTypes()) types.push({ type: c.type, published: c.published });
            types.sort((a, b) => b.published - a.published || (a.type < b.type ? -1 : 1));
            types.length = Math.min(types.length, HEARTBEAT_LIMITS.types);
        }
        return {
            instanceId: this.bus.instanceId,
            role: this.source.role ?? 'all',
            version: this.source.version,
            startedAt: new Date(this.startedAt).toISOString(),
            host: this.host,
            plugins: this.source.plugins().slice(0, HEARTBEAT_LIMITS.plugins),
            runs: { ...this.source.runs(), groups: this.bus.consumedGroups().slice(0, HEARTBEAT_LIMITS.groups) },
            health: this.source.failing().slice(0, HEARTBEAT_LIMITS.health),
            status: (this.status ??= this.source.status()),
            events: { ...totals, groups, types: types.filter((t) => t.published > 0) },
        };
    }

    /** A heartbeat from the transport: dropped (and counted) when it is not valid. */
    private receive(event: CliEvent): void {
        let bytes = 0;
        try {
            bytes = Buffer.byteLength(JSON.stringify(event.data ?? {}));
        } catch {
            this.dropped++;
            return;
        }
        const check = validateHeartbeat(event.data, bytes);
        if (!check.ok) {
            this.dropped++;
            return;
        }
        const id = check.heartbeat.instanceId;
        // This copy's own numbers are read live; another copy cannot claim this id
        if (id === this.bus.instanceId) return;
        const now = this.now();
        this.expire(now);
        if (!this.seen.has(id) && this.seen.size >= MAX_COPIES) {
            // Full: the stalest copy is replaced, so a flood of invented ids cannot keep a real copy out
            let stalest: string | undefined;
            let at = Infinity;
            for (const [key, s] of this.seen) if (s.at < at) [stalest, at] = [key, s.at];
            if (stalest !== undefined) this.seen.delete(stalest);
            this.dropped++;
        }
        this.seen.set(id, { heartbeat: check.heartbeat, at: now });
    }

    private expire(now: number): void {
        for (const [id, s] of this.seen) if (now - s.at > COPY_TTL_MS) this.seen.delete(id);
    }

    /** The heartbeats of the copies seen in the last 2 minutes, this copy's (built now) first. */
    heartbeats(now: number = this.now()): Heartbeat[] {
        this.expire(now);
        return [this.build(), ...[...this.seen.values()].map((s) => s.heartbeat)];
    }

    /** One copy's heartbeat (undefined when unknown). */
    heartbeatOf(instanceId: string, now: number = this.now()): Heartbeat | undefined {
        if (instanceId === this.bus.instanceId) return this.build();
        this.expire(now);
        return this.seen.get(instanceId)?.heartbeat;
    }

    /** The copies, this one first, then by start time. */
    copies(now: number = this.now()): CopyInfo[] {
        this.expire(now);
        const own = this.build();
        const info = (hb: Heartbeat, self: boolean, at: number): CopyInfo => ({
            instanceId: hb.instanceId,
            self,
            role: hb.role,
            version: hb.version,
            startedAt: hb.startedAt,
            host: hb.host,
            heartbeatAge: self ? 0 : Math.max(0, Math.round((now - at) / 1000)),
            plugins: hb.plugins,
            runs: hb.runs,
            health: hb.health,
            status: hb.status,
        });
        const others = [...this.seen.values()].map((s) => info(s.heartbeat, false, s.at)).sort((a, b) => a.startedAt.localeCompare(b.startedAt) || a.instanceId.localeCompare(b.instanceId));
        return [info(own, true, now), ...others];
    }

    consumersOf(group: string): number {
        return consumersOf(this.heartbeats(), group);
    }

    /** Heartbeats dropped for being too large, malformed or over the cap of copies. */
    get droppedHeartbeats(): number {
        return this.dropped;
    }

    problems(): Problem[] {
        return this.tracker.current();
    }

    /** One beat: sends the heartbeat (not on the memory transport: one copy) and looks at the set. Beats never overlap: a call waits for the one running. */
    tick(): Promise<void> {
        this.chain = this.chain.then(() => this.beat());
        return this.chain;
    }

    private async beat(): Promise<void> {
        this.ticking = true;
        try {
            this.status = this.source.status();
            if (this.bus.transportName !== 'memory') {
                // A heartbeat is internal data: never audited, never counted as an error when the transport is away
                await this.bus.publish(HEARTBEAT_EVENT, this.build() as unknown as Record<string, unknown>).catch(() => undefined);
            }
            await this.look();
        } catch {
            // The next beat tries again
        } finally {
            this.ticking = false;
        }
    }

    private async look(): Promise<void> {
        const now = this.now();
        let backlog: string[] = [];
        let transportDown = false;
        try {
            backlog = (await this.bus.transportStats()).groups.filter((g) => g.pending > 0 && !g.group.startsWith('instance.')).map((g) => g.group);
        } catch {
            transportDown = true;
        }
        const problems = this.tracker.observe({ now, startedAt: this.startedAt, suppressed: transportDown || this.source.eventsFailing(), copies: this.heartbeats(now), backlog });
        const keys = new Set(problems.map((p) => p.key));
        if (this.source.report) {
            for (const p of problems) this.source.report(p.key, p.title, true, p.detail);
            for (const key of this.reportedKeys) if (!keys.has(key)) this.source.report(key, key, false);
        }
        this.reportedKeys = keys;
    }
}
