import { hostname } from 'os';
import { EventTokenBucket, type CliEvent } from '@qodalis/cli-server-abstractions';
import type { CliEventBus } from '../services/cli-event-bus';
import { cleanPeerText, COPY_TTL_MS, LOG_REMOTE_EVENT, MAX_COPIES } from './copies';

/** Lines one copy forwards (and one peer is accepted) per second. */
export const LOG_REMOTE_PER_SECOND = 20;
/** The plugin service that takes a forwarded line (the admin plugin's log buffer). */
export const LOGS_REMOTE_SERVICE = 'logs.remote';

/** A line from another copy, as the logs page shows it. */
export interface RemoteLogEntry {
    timestamp: string;
    level: 'WARN' | 'ERROR';
    message: string;
    source: string;
    /** The name of the copy that wrote it (its host). */
    copy: string;
    instanceId: string;
}

const LEVELS: Record<string, 'WARN' | 'ERROR'> = { WARN: 'WARN', WARNING: 'WARN', ERROR: 'ERROR', FATAL: 'ERROR', CRITICAL: 'ERROR' };

/** A forwarded line as data from a peer: the level must be warn or error, text is cleaned and cut; anything else is dropped (undefined). */
export function validateRemoteLog(raw: unknown): RemoteLogEntry | undefined {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
    const r = raw as Record<string, unknown>;
    const level = typeof r.level === 'string' ? LEVELS[r.level.toUpperCase()] : undefined;
    const instanceId = cleanPeerText(r.instanceId, 100);
    const message = cleanPeerText(r.message, 2000);
    if (!level || !instanceId || !message) return undefined;
    const time = typeof r.timestamp === 'string' ? Date.parse(r.timestamp) : NaN;
    return { timestamp: new Date(Number.isNaN(time) ? Date.now() : time).toISOString(), level, message, source: cleanPeerText(r.source, 100), copy: cleanPeerText(r.host, 100) || instanceId.slice(0, 8), instanceId };
}

/**
 * Forwards this copy's warnings and errors to the other copies and shows theirs (contract 29.1). Only on a shared transport. A forwarded line is
 * never forwarded again, and a copy that sends more than 20 lines a second is cut off (on both sides).
 */
export class RemoteLogs {
    private readonly send: EventTokenBucket;
    /** One bucket per sender, forgotten after 2 minutes without a line (an instance id is new on every start). */
    private readonly peers = new Map<string, { bucket: EventTokenBucket; at: number }>();
    private offs: Array<() => void> = [];
    /** Lines not forwarded because of the rate limit. */
    skipped = 0;
    private readonly host = cleanPeerText(hostname(), 100);

    constructor(
        private readonly bus: CliEventBus,
        private readonly sink: () => ((entry: RemoteLogEntry) => void) | undefined,
        private readonly now: () => number = () => Date.now(),
    ) {
        this.send = new EventTokenBucket(LOG_REMOTE_PER_SECOND, this.now());
    }

    start(): void {
        if (this.offs.length) return;
        this.offs.push(
            this.bus.subscribeUnlisted('log:entry', (event) => this.forward(event)),
            this.bus.subscribeUnlisted(LOG_REMOTE_EVENT, (event) => this.receive(event)),
        );
    }

    stop(): void {
        for (const off of this.offs) off();
        this.offs = [];
    }

    private forward(event: CliEvent): void {
        const d = event.data;
        // On the memory transport there is no other copy; a line that came from another copy is not sent on
        if (this.bus.transportName === 'memory' || d.copy !== undefined) return;
        const level = typeof d.level === 'string' ? LEVELS[d.level.toUpperCase()] : undefined;
        if (!level || typeof d.message !== 'string') return;
        if (this.send.take(1, this.now()) < 1) {
            this.skipped++;
            return;
        }
        void this.bus.publish(LOG_REMOTE_EVENT, { instanceId: this.bus.instanceId, host: this.host, level, message: d.message.slice(0, 2000), source: typeof d.source === 'string' ? d.source.slice(0, 100) : '', timestamp: typeof d.timestamp === 'string' ? d.timestamp : new Date(this.now()).toISOString() }).catch(() => undefined);
    }

    private receive(event: CliEvent): void {
        const entry = validateRemoteLog(event.data);
        if (!entry || entry.instanceId === this.bus.instanceId) return;
        const sink = this.sink();
        if (!sink) return;
        const now = this.now();
        let peer = this.peers.get(entry.instanceId);
        if (!peer) {
            for (const [id, p] of this.peers) if (now - p.at > COPY_TTL_MS) this.peers.delete(id);
            if (this.peers.size >= MAX_COPIES) {
                // Still full of recent senders: the one idle the longest makes room, a new sender is never refused
                let oldest: string | undefined;
                let at = Infinity;
                for (const [id, p] of this.peers) if (p.at < at) [oldest, at] = [id, p.at];
                if (oldest !== undefined) this.peers.delete(oldest);
            }
            peer = { bucket: new EventTokenBucket(LOG_REMOTE_PER_SECOND, now), at: now };
            this.peers.set(entry.instanceId, peer);
        }
        peer.at = now;
        if (peer.bucket.take(1, now) < 1) return;
        sink(entry);
    }
}
