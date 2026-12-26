/**
 * The RabbitMQ events transport (contract section 6, signed messages 3A.5): a topic exchange, a durable queue per group with
 * retry queues (TTL and dead-lettering back to the group queue) and a dead queue, an exclusive queue per copy for the broadcast.
 * Messages are CloudEvents 1.0 documents signed with an HMAC; an unsigned or foreign message is never delivered.
 */
import { randomUUID } from 'crypto';
import type { Channel, ChannelModel, ConfirmChannel, ConsumeMessage, GetMessage, Options } from 'amqplib';
import {
    createCliEvent,
    DEFAULT_EVENT_PARALLEL,
    EVENT_HANDLER_TIMEOUT_MS,
    EVENT_RETRY_DELAYS_MS,
    cliEventPatternMatches,
    EventTokenBucket,
    type CliEvent,
    type CliEventDeadLetter,
    type CliEventGroup,
    type CliEventGroupStats,
    type CliEventTransportHost,
    type CliEventTransportStats,
    type ICliEventTransport,
    type ICliScheduledEventStore,
} from '@qodalis/cli-server-abstractions';
import { ATTEMPTS_HEADER, CLOUDEVENTS_CONTENT_TYPE, ERROR_HEADER, FAILED_AT_HEADER, SIGNATURE_HEADER, bindingKey, decodeEvent, encodeEvent, routingKey, sign, validSignature } from './codec';

/** The names of the four retry queues, by the delay they hold a failed delivery. */
export const RETRY_SUFFIXES = ['5s', '30s', '3m', '18m'] as const;
const MAX_LISTED_DEAD = 200;
const MAX_ERROR_CHARS = 2000;

/** The part of `amqplib` the transport uses, so a test may bring its own. */
export interface AmqpDriver {
    connect(url: string): Promise<ChannelModel>;
}

/** The internal broadcast announcing a pause or resume (contract 28.2): the other copies read the states again at once. */
export const GROUP_CHANGED_EVENT = 'events:group-changed';

export interface RabbitEventTransportOptions {
    url: string;
    /** At least 32 characters (contract 3A.5). */
    secret: string;
    exchange?: string;
    /** Unacknowledged messages per group consumer when the group sets no `parallel` (default 10). */
    prefetch?: number;
    /** The four retry delays (default 5 s, 30 s, 3 min, 18 min); tests shorten them, with queues of their own exchange. */
    retryDelaysMs?: readonly [number, number, number, number];
    handlerTimeoutMs?: number;
    publishTimeoutMs?: number;
    reconnectMinMs?: number;
    reconnectMaxMs?: number;
    /** How long `stop` waits for running handlers (default 10 s, contract 4.3). */
    stopWaitMs?: number;
    /** A broadcast message older than this (by its signed `time`) is dropped (default 5 minutes): a replayed old message does nothing. */
    maxBroadcastAgeMs?: number;
    /** Where delayed events wait (contract 28.1): a table of a database of the `databases` plugin. Without one a delayed publish is refused (409 `delay_needs_database`). */
    scheduledEvents?: ICliScheduledEventStore;
    /** How often a copy reads the paused groups from the broker again, for the copy that missed `events:group-changed` (default 60 s). */
    stateRefreshMs?: number;
    /** How long a failed republish waits before its message is requeued (default 1 s): a broker that is down must not make a hot redelivery loop. */
    requeueDelayMs?: number;
    driver?: AmqpDriver;
}

interface Runtime {
    group: CliEventGroup;
    channel?: Channel;
    consumerTag?: string;
    inFlight: number;
    buffer: Array<{ msg: ConsumeMessage; event: CliEvent }>;
    batchRunning: boolean;
    drainScheduled: boolean;
    /** The group's queues exist in the broker on the current connection (declared by `attach`): only then may their depth be read (a passive declare of a missing queue closes the channel). */
    declared?: boolean;
    lastDeliveredAt?: string;
    /** `ratePerSecond`: a delivery starts only with a token; what the broker pushed meanwhile waits in `rated` (at most the prefetch). */
    bucket?: EventTokenBucket;
    rated: Array<{ msg: ConsumeMessage; event: CliEvent }>;
    rateTimer?: ReturnType<typeof setTimeout>;
    /** A consumer is being started (the broker has not answered yet). */
    starting?: boolean;
}

const cut = (text: unknown): string => String((text as Error)?.message ?? text).slice(0, MAX_ERROR_CHARS);

/** How far ahead of this clock a broadcast may be stamped (clock skew between copies). */
const BROADCAST_FUTURE_SKEW_MS = 60_000;
/** Broadcasts waiting for this copy's subscribers; beyond it a broadcast is dropped and counted. */
const MAX_PENDING_BROADCASTS = 10_000;
/** How long one broadcast subscriber may take. */
const BROADCAST_HANDLER_MS = 30_000;

/** Why a signed broadcast is not delivered by its `time`: too old (a replay) or stamped in the future beyond the clock skew; undefined when it is fresh. */
export function broadcastAgeProblem(ageMs: number, maxAgeMs: number): 'old' | 'future' | undefined {
    if (!(ageMs <= maxAgeMs)) return 'old';
    if (ageMs < -BROADCAST_FUTURE_SKEW_MS) return 'future';
    return undefined;
}

/** The attempts a message has had; a header that is missing or not a whole number counts as 0 (the publisher may be hostile), so a message is always settled. */
export function attemptsOf(msg: { properties: { headers?: Record<string, unknown> } }): number {
    const n = Number(msg.properties.headers?.[ATTEMPTS_HEADER] ?? 0);
    return Number.isInteger(n) && n >= 0 ? n : 0;
}

export class RabbitEventTransport implements ICliEventTransport {
    readonly name = 'rabbitmq';
    readonly durable = true;

    private readonly exchange: string;
    private readonly retryDelays: readonly number[];
    private host?: CliEventTransportHost;
    private connection?: ChannelModel;
    private publisher?: ConfirmChannel;
    private admin?: Channel;
    private readonly channels = new Set<Channel>();
    private readonly groups = new Map<string, Runtime>();
    private readonly running = new Set<Promise<unknown>>();
    private stopped = false;
    private reconnectTimer?: ReturnType<typeof setTimeout>;
    private backoff: number;
    private connecting?: Promise<void>;
    /** Broadcast messages dropped for a bad signature (counted, never delivered). */
    droppedBroadcasts = 0;
    /** The delayed events' store, when a database was configured for it. */
    get scheduledEvents(): ICliScheduledEventStore | undefined {
        return this.options.scheduledEvents;
    }
    /** The groups whose marker queue exists in the broker, as this copy last read it (a pause is a durable queue `<exchange>.paused.<group>`: exists = paused, deleted = running). */
    private readonly paused = new Set<string>();
    /** The groups whose state was read from the broker on the current connection: a consumer is never started for a group before that (contract 30, 32). */
    private readonly known = new Set<string>();
    private stateTimer?: ReturnType<typeof setInterval>;
    /** A channel of its own for the passive declares of the markers (a missing queue closes the channel that asked: it is opened again). */
    private stateChannel?: Channel;
    private stateChain: Promise<unknown> = Promise.resolve();
    /** Per group, the tail of what runs on it: reading its state and applying it, attaching it and `setGroupState` run one at a time (contract 34). */
    private readonly groupLocks = new Map<string, Promise<unknown>>();
    /** Per group, raised by every `setGroupState`: a state read that began under an older number is thrown away when it ends. */
    private readonly stateVersions = new Map<string, number>();

    private withGroupLock<T>(name: string, fn: () => Promise<T>): Promise<T> {
        const tail = this.groupLocks.get(name) ?? Promise.resolve();
        const next = tail.then(fn, fn);
        const settled = next.catch(() => undefined);
        this.groupLocks.set(name, settled);
        void settled.then(() => {
            if (this.groupLocks.get(name) === settled) this.groupLocks.delete(name);
        });
        return next;
    }

    constructor(private readonly options: RabbitEventTransportOptions) {
        if (!options.url) throw new Error('events-rabbitmq: the broker url is required');
        if (!options.secret || options.secret.length < 32) throw new Error('events-rabbitmq: the secret must be at least 32 characters');
        this.exchange = options.exchange || 'qcli.events.default';
        this.retryDelays = options.retryDelaysMs ?? EVENT_RETRY_DELAYS_MS;
        this.backoff = options.reconnectMinMs ?? 1000;
    }

    // ------------------------------------------------------------------ names

    private groupQueue = (group: string): string => `${this.exchange}.${group}`;
    private retryQueue = (group: string, index: number): string => `${this.groupQueue(group)}.retry.${RETRY_SUFFIXES[index]}`;
    private deadQueue = (group: string): string => `${this.groupQueue(group)}.dead`;
    private pausedMarker = (group: string): string => `${this.exchange}.paused.${group}`;
    private instanceQueue = (): string => `${this.exchange}.instance.${this.host!.instanceId}`;

    // ------------------------------------------------------------------ connection

    async start(host: CliEventTransportHost): Promise<void> {
        this.host = host;
        this.stopped = false;
        this.stateTimer = setInterval(() => void this.refreshStates(), this.options.stateRefreshMs ?? 60_000);
        this.stateTimer.unref?.();
        await this.connectOnce();
    }

    private async connectOnce(): Promise<void> {
        if (this.connection || this.stopped) return;
        this.connecting ??= this.open().finally(() => {
            this.connecting = undefined;
        });
        await this.connecting;
    }

    private async open(): Promise<void> {
        let connection: ChannelModel | undefined;
        try {
            const driver = this.options.driver ?? (require('amqplib') as AmqpDriver);
            connection = await driver.connect(this.options.url);
            connection.on('error', (err: Error) => this.host?.log.warn('the events broker connection failed', err));
            connection.on('close', () => this.onClosed(connection!));
            this.connection = connection;
            this.publisher = await connection.createConfirmChannel();
            this.watch(this.publisher);
            this.admin = await connection.createChannel();
            this.watch(this.admin);
            await this.admin.assertExchange(this.exchange, 'topic', { durable: true });
            await this.openInstanceQueue(connection);
            for (const runtime of this.groups.values()) await this.attach(runtime);
            this.backoff = this.options.reconnectMinMs ?? 1000;
            this.host?.health.ok();
        } catch (err) {
            const message = `the events broker is not reachable: ${cut(err)}`;
            this.host?.log.warn(message);
            this.host?.health.failing(message);
            this.teardown(connection);
            this.scheduleReconnect();
        }
    }

    /** A channel that fails takes the connection with it: everything is declared again on the next one. */
    private watch(channel: Channel, lost?: () => void): void {
        this.channels.add(channel);
        channel.on('error', (err: Error) => this.host?.log.warn('an events broker channel failed', err));
        channel.on('close', () => {
            this.channels.delete(channel);
            if (this.stopped || !this.connection) return;
            if ([this.publisher, this.admin].includes(channel as never)) void this.connection.close().catch(() => undefined);
            else lost?.();
        });
    }

    /** A consumer channel that closed alone (a channel-level error of the broker): opened again with its consumer, after a moment. */
    private restoreLater(what: string, restore: () => Promise<void>): void {
        this.host?.log.warn(`the events broker closed the channel of ${what}: opening it again`);
        const timer = setTimeout(() => {
            if (this.stopped || !this.connection) return;
            restore().catch((err) => {
                this.host?.log.warn(`opening the channel of ${what} again failed`, err);
                this.restoreLater(what, restore);
            });
        }, this.options.reconnectMinMs ?? 1000);
        timer.unref?.();
    }

    private onClosed(connection: ChannelModel): void {
        if (this.connection !== connection) return;
        this.teardown(connection);
        if (this.stopped) return;
        this.host?.health.failing('the events broker connection closed');
        this.scheduleReconnect();
    }

    private teardown(connection?: ChannelModel): void {
        if (connection && this.connection === connection) this.connection = undefined;
        this.publisher = undefined;
        this.admin = undefined;
        this.stateChannel = undefined;
        this.known.clear();
        this.channels.clear();
        for (const runtime of this.groups.values()) {
            runtime.channel = undefined;
            runtime.consumerTag = undefined;
            runtime.declared = false;
            runtime.buffer = [];
            runtime.rated = [];
        }
        if (connection && this.connection === undefined) void connection.close().catch(() => undefined);
    }

    private scheduleReconnect(): void {
        if (this.stopped || this.reconnectTimer) return;
        const delay = this.backoff;
        this.backoff = Math.min(this.backoff * 2, this.options.reconnectMaxMs ?? 30_000);
        this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = undefined;
            void this.connectOnce();
        }, delay);
    }

    private requireConnected(): { publisher: ConfirmChannel; admin: Channel } {
        if (!this.connection || !this.publisher || !this.admin) throw new Error('the events broker is not connected');
        return { publisher: this.publisher, admin: this.admin };
    }

    async stop(): Promise<void> {
        this.stopped = true;
        if (this.stateTimer) clearInterval(this.stateTimer);
        this.stateTimer = undefined;
        if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
        this.reconnectTimer = undefined;
        for (const runtime of this.groups.values()) {
            if (runtime.channel && runtime.consumerTag) await runtime.channel.cancel(runtime.consumerTag).catch(() => undefined);
        }
        await Promise.race([Promise.allSettled([...this.running]), new Promise((resolve) => setTimeout(resolve, this.options.stopWaitMs ?? 10_000).unref?.())]);
        const connection = this.connection;
        this.connection = undefined;
        this.publisher = undefined;
        this.admin = undefined;
        this.channels.clear();
        for (const runtime of this.groups.values()) {
            runtime.channel = undefined;
            runtime.consumerTag = undefined;
        }
        await connection?.close().catch(() => undefined);
    }

    async idle(): Promise<void> {
        while (this.running.size) await Promise.allSettled([...this.running]);
    }

    // ------------------------------------------------------------------ publishing

    async publish(events: CliEvent[]): Promise<void> {
        const { publisher } = this.requireConnected();
        await Promise.all(
            events.map((event) => {
                const body = encodeEvent(event);
                return this.confirm(publisher, this.exchange, routingKey(event.type), body, {
                    persistent: true,
                    messageId: event.id,
                    appId: this.host!.instanceId,
                    contentType: CLOUDEVENTS_CONTENT_TYPE,
                    timestamp: Math.floor(Date.parse(event.timestamp) / 1000) || undefined,
                    headers: { [SIGNATURE_HEADER]: sign(this.options.secret, body) },
                });
            }),
        );
    }

    /** Publishes on the confirm channel; resolves on the broker's confirm, rejects on a nack or after 10 seconds. */
    private confirm(channel: ConfirmChannel, exchange: string, key: string, body: Buffer, options: Options.Publish): Promise<void> {
        const timeoutMs = this.options.publishTimeoutMs ?? 10_000;
        return new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error(`the events broker did not confirm within ${timeoutMs / 1000} seconds`)), timeoutMs);
            try {
                channel.publish(exchange, key, body, options, (err) => {
                    clearTimeout(timer);
                    if (err) reject(err instanceof Error ? err : new Error('the events broker refused the message'));
                    else resolve();
                });
            } catch (err) {
                clearTimeout(timer);
                reject(err);
            }
        });
    }

    /** A message to a queue through the default exchange (retry, dead, replay), keeping its body and signature. */
    private async toQueue(queue: string, msg: { content: Buffer; properties: { messageId?: string; appId?: string; headers?: Record<string, unknown> } }, headers: Record<string, unknown>): Promise<void> {
        const { publisher } = this.requireConnected();
        await this.confirm(publisher, '', queue, msg.content, {
            persistent: true,
            messageId: msg.properties.messageId,
            appId: msg.properties.appId,
            contentType: CLOUDEVENTS_CONTENT_TYPE,
            headers: { ...RabbitEventTransport.withoutDeathHistory(msg.properties.headers), ...headers },
        });
    }

    /** The broker's own `x-death` bookkeeping of a retry round trip is not carried on. */
    private static withoutDeathHistory(headers: Record<string, unknown> | undefined): Record<string, unknown> {
        const out = { ...headers };
        for (const key of Object.keys(out)) if (key === 'x-death' || key.startsWith('x-first-death') || key === 'x-last-death-reason') delete out[key];
        return out;
    }

    // ------------------------------------------------------------------ the broadcast queue of this copy

    private async openInstanceQueue(connection: ChannelModel): Promise<void> {
        const channel = await connection.createChannel();
        this.watch(channel, () => this.restoreLater('the broadcast queue', () => this.openInstanceQueue(this.connection!)));
        const queue = this.instanceQueue();
        await channel.assertQueue(queue, { exclusive: true, autoDelete: true, durable: false });
        await channel.bindQueue(queue, this.exchange, '#');
        await channel.consume(
            queue,
            (msg) => {
                if (!msg || msg.properties.appId === this.host!.instanceId) return;
                if (!validSignature(this.options.secret, msg.content, msg.properties.headers?.[SIGNATURE_HEADER])) {
                    this.droppedBroadcasts++;
                    this.host!.log.warn(`a broadcast event with a bad signature was dropped (${this.droppedBroadcasts} so far)`);
                    return;
                }
                const event = decodeEvent(msg.content);
                if (!event) return;
                // The signature covers the body, including its `time`, and nothing else is fresh: a signed message older than 5 minutes is a replay
                const problem = broadcastAgeProblem(Date.now() - Date.parse(event.timestamp), this.options.maxBroadcastAgeMs ?? 5 * 60_000);
                if (problem) {
                    this.droppedBroadcasts++;
                    this.host!.log.warn(`a broadcast event ${problem === 'old' ? `older than ${(this.options.maxBroadcastAgeMs ?? 5 * 60_000) / 1000} seconds` : 'stamped in the future'} was dropped (${this.droppedBroadcasts} dropped so far)`);
                    return;
                }
                // In order, one at a time, with a bound: a slow subscriber makes the queue grow only to a limit, beyond it a broadcast is dropped and counted
                if (this.broadcasts.length >= MAX_PENDING_BROADCASTS) {
                    this.droppedBroadcasts++;
                    this.host!.log.warn(`a broadcast event was dropped: ${MAX_PENDING_BROADCASTS} wait for the subscribers (${this.droppedBroadcasts} dropped so far)`);
                    return;
                }
                // A pause or resume by another copy (signed and fresh): applied from its own data, whether or not a store exists, then reconciled with the store
                if (event.type === GROUP_CHANGED_EVENT) void this.applyAnnouncement(event);
                this.broadcasts.push(event);
                this.pumpBroadcasts();
            },
            { noAck: true },
        );
    }

    private readonly broadcasts: CliEvent[] = [];
    private broadcastRunning = false;

    private pumpBroadcasts(): void {
        if (this.broadcastRunning) return;
        this.broadcastRunning = true;
        const job = (async () => {
            while (this.broadcasts.length && !this.stopped) {
                const event = this.broadcasts.shift()!;
                let timer: ReturnType<typeof setTimeout> | undefined;
                try {
                    await Promise.race([
                        this.host!.deliverBroadcast(event),
                        new Promise<never>((_, reject) => {
                            timer = setTimeout(() => reject(new Error(`took more than ${BROADCAST_HANDLER_MS / 1000} seconds`)), BROADCAST_HANDLER_MS);
                            timer.unref?.();
                        }),
                    ]);
                } catch (err) {
                    this.host!.log.warn(`a broadcast subscriber failed for ${event.type}: ${cut(err)}`);
                } finally {
                    if (timer) clearTimeout(timer);
                }
            }
        })().finally(() => {
            this.broadcastRunning = false;
            if (this.broadcasts.length && !this.stopped) this.pumpBroadcasts();
        });
        this.track(job);
    }

    private track<T>(promise: Promise<T>): void {
        this.running.add(promise);
        void promise.finally(() => this.running.delete(promise)).catch(() => undefined);
    }

    // ------------------------------------------------------------------ groups

    async addGroup(group: CliEventGroup): Promise<void> {
        const known = this.groups.get(group.name);
        if (known) await this.detach(known);
        const runtime: Runtime = { group, inFlight: 0, buffer: [], rated: [], batchRunning: false, drainScheduled: false, ...(group.ratePerSecond ? { bucket: new EventTokenBucket(group.ratePerSecond, Date.now()) } : {}) };
        this.groups.set(group.name, runtime);
        if (this.connection) await this.attach(runtime);
    }

    async removeGroup(name: string): Promise<void> {
        const runtime = this.groups.get(name);
        if (!runtime) return;
        this.groups.delete(name);
        await this.detach(runtime);
    }

    private async detach(runtime: Runtime): Promise<void> {
        const { channel, consumerTag } = runtime;
        runtime.channel = undefined;
        runtime.consumerTag = undefined;
        runtime.buffer = [];
        runtime.rated = [];
        if (runtime.rateTimer) clearTimeout(runtime.rateTimer);
        runtime.rateTimer = undefined;
        if (channel && consumerTag) await channel.cancel(consumerTag).catch(() => undefined);
        if (channel) await channel.close().catch(() => undefined);
    }

    /** Declares the queues of a group and starts consuming its queue. */
    private attach(runtime: Runtime): Promise<void> {
        return this.withGroupLock(runtime.group.name, () => this.attachLocked(runtime));
    }

    private async attachLocked(runtime: Runtime): Promise<void> {
        const { group } = runtime;
        const { admin } = this.requireConnected();
        const queue = this.groupQueue(group.name);
        await admin.assertQueue(queue, { durable: true });
        await admin.bindQueue(queue, this.exchange, bindingKey(group.pattern));
        for (let i = 0; i < RETRY_SUFFIXES.length; i++) {
            await admin.assertQueue(this.retryQueue(group.name, i), {
                durable: true,
                arguments: { 'x-message-ttl': this.retryDelays[i], 'x-dead-letter-exchange': '', 'x-dead-letter-routing-key': queue },
            });
        }
        await admin.assertQueue(this.deadQueue(group.name), { durable: true });
        runtime.declared = true;
        // Registered without consuming (contract 28.2): the queues exist and are listed, another copy takes the deliveries
        if (group.consume === false) return;
        const channel = await this.connection!.createChannel();
        this.watch(channel, () => {
            // Still this runtime's channel (not replaced or detached): the consumer is gone with it
            if (runtime.channel !== channel || this.groups.get(group.name) !== runtime) return;
            runtime.channel = undefined;
            runtime.consumerTag = undefined;
            runtime.buffer = [];
            runtime.rated = [];
            this.restoreLater(`the group ${group.name}`, async () => {
                if (this.groups.get(group.name) === runtime && !runtime.channel) await this.attach(runtime);
            });
        });
        runtime.channel = channel;
        await channel.prefetch(RabbitEventTransport.prefetchOf(group, this.options.prefetch));
        // The state is read from the broker before anything is consumed; when it cannot be read the group waits for the next refresh (never consume first)
        await this.readState(runtime.group.name);
        await this.applyState(runtime);
    }

    private async startConsumer(runtime: Runtime, channel: Channel): Promise<void> {
        // One consumer per group: nothing to do when it has one or is starting one
        if (runtime.consumerTag || runtime.starting) return;
        runtime.starting = true;
        try {
            const queue = this.groupQueue(runtime.group.name);
            const consumer = await channel.consume(queue, (msg) => (msg ? this.onGroupMessage(runtime, channel, msg) : this.onConsumerCancelled(runtime)), { noAck: false });
            runtime.consumerTag = consumer.consumerTag;
        } finally {
            runtime.starting = false;
        }
    }

    /** An `events:group-changed` announcement (signed and fresh): the broker is the truth, so the group's marker is read again (the announcement's own data is not trusted). */
    private async applyAnnouncement(event: CliEvent): Promise<void> {
        const { group } = (event.data ?? {}) as { group?: unknown };
        await this.refreshStates(typeof group === 'string' ? group : undefined);
    }

    /**
     * One passive declare of a marker queue on the channel kept for it: found = paused, a 404 = running (the broker closes that channel, so the next check opens
     * another); anything else (no connection, a timeout) rejects, and the state stays unknown. Checks run one at a time.
     */
    private async markerExists(group: string): Promise<boolean> {
        const run = async (): Promise<boolean> => {
            const connection = this.connection;
            if (!connection) throw new Error('the events broker is not connected');
            let channel = this.stateChannel;
            if (!channel) {
                channel = await connection.createChannel();
                // A failed passive declare closes this channel and raises 'error' on it: expected, not a failure of the transport
                channel.on('error', () => undefined);
                channel.on('close', () => {
                    if (this.stateChannel === channel) this.stateChannel = undefined;
                });
                this.stateChannel = channel;
            }
            try {
                await channel.checkQueue(this.pausedMarker(group));
                return true;
            } catch (err) {
                this.stateChannel = undefined;
                if ((err as { code?: number })?.code === 404) return false;
                await channel.close().catch(() => undefined);
                throw err;
            }
        };
        const next = this.stateChain.then(run, run) as Promise<boolean>;
        this.stateChain = next.catch(() => undefined);
        return next;
    }

    /** Reads one group's state from the broker and remembers it; a failure leaves the group unknown (no consumer) and is logged. Resolves whether the state is known. */
    private async readState(group: string): Promise<boolean> {
        const version = this.stateVersions.get(group) ?? 0;
        try {
            const exists = await this.markerExists(group);
            // This copy paused or resumed the group while the marker was being read: what it knows is newer than this answer
            if ((this.stateVersions.get(group) ?? 0) !== version) return this.known.has(group);
            if (exists) this.paused.add(group);
            else this.paused.delete(group);
            this.known.add(group);
            return true;
        } catch (err) {
            this.known.delete(group);
            this.host?.log.warn(`reading the state of the event group ${group} failed: it is not consumed until it can be read`, err);
            return false;
        }
    }

    /** Reads the state of the groups this copy has (one group, or all) from the broker and applies what changed. */
    private async refreshStates(only?: string): Promise<void> {
        if (!this.connection || this.stopped) return;
        for (const runtime of [...this.groups.values()]) {
            if (only !== undefined && runtime.group.name !== only) continue;
            await this.withGroupLock(runtime.group.name, async () => {
                await this.readState(runtime.group.name);
                await this.applyState(runtime).catch((err) => this.host?.log.warn(`applying the state of ${runtime.group.name} failed`, err));
            });
        }
    }

    /** Consumes the group when its state is known and it is running; cancels the consumer of a paused one (what it holds unstarted goes back to the queue, no attempt counted). */
    private async applyState(runtime: Runtime): Promise<void> {
        const channel = runtime.channel;
        if (!channel || runtime.group.consume === false) return;
        const name = runtime.group.name;
        const wanted = this.known.has(name) && !this.paused.has(name);
        if (!wanted && runtime.consumerTag) {
            const tag = runtime.consumerTag;
            runtime.consumerTag = undefined;
            await channel.cancel(tag).catch(() => undefined);
            if (runtime.rateTimer) clearTimeout(runtime.rateTimer);
            runtime.rateTimer = undefined;
            // Delivered to this copy but not started: back to the queue, the header with the attempts is untouched
            for (const held of [...runtime.buffer.splice(0), ...runtime.rated.splice(0)]) this.safely(() => channel.nack(held.msg, false, true));
        } else if (wanted && !runtime.consumerTag) {
            await this.startConsumer(runtime, channel);
        }
    }

    /**
     * Pauses or resumes a group (contract 28.2, 32): a durable marker queue in the broker, so every copy on any host reads the same state and two pauses of
     * different groups cannot overwrite each other. The other copies follow the announcement, or their next refresh.
     */
    async setGroupState(name: string, state: 'running' | 'paused'): Promise<{ durable: boolean }> {
        if (!this.connection) throw new Error('the events broker is not connected');
        // Raised at once: a state read that is running or waiting for the group's turn is older than this call and its answer is thrown away
        this.stateVersions.set(name, (this.stateVersions.get(name) ?? 0) + 1);
        await this.withGroupLock(name, async () => {
            const connection = this.connection;
            if (!connection) throw new Error('the events broker is not connected');
            const channel = await connection.createChannel();
            channel.on('error', () => undefined);
            try {
                if (state === 'paused') await channel.assertQueue(this.pausedMarker(name), { durable: true });
                else await channel.deleteQueue(this.pausedMarker(name));
            } finally {
                await channel.close().catch(() => undefined);
            }
            if (state === 'paused') this.paused.add(name);
            else this.paused.delete(name);
            this.known.add(name);
            const runtime = this.groups.get(name);
            if (runtime) await this.applyState(runtime);
        });
        // Best effort: a copy that misses it follows within a refresh
        const announcement = createCliEvent(GROUP_CHANGED_EVENT, { group: name, state }, { internal: true }, { source: 'core', serverTime: true });
        await this.publish([announcement]).catch((err) => this.host?.log.warn('announcing the group change failed', err));
        return { durable: true };
    }

    /**
     * Unacknowledged messages the broker may hold for the consumer: the group's `parallel`; under a rate limit no more than the rate needs
     * (`ceil(rate)`), so messages do not sit unacknowledged for long at a low rate, where the broker's consumer timeout could close the channel.
     */
    static prefetchOf(group: CliEventGroup, fallback?: number): number {
        const base = group.batch ? group.batch.maxBatch : group.parallel ?? fallback ?? DEFAULT_EVENT_PARALLEL;
        return group.ratePerSecond ? Math.max(1, Math.min(base, Math.ceil(group.ratePerSecond))) : base;
    }

    /** The broker cancelled the consumer (the queue was deleted): start over on a new connection. */
    private onConsumerCancelled(runtime: Runtime): void {
        this.host?.log.warn(`the events broker cancelled the consumer of ${runtime.group.name}`);
        if (!this.stopped) void this.connection?.close().catch(() => undefined);
    }

    private onGroupMessage(runtime: Runtime, channel: Channel, msg: ConsumeMessage): void {
        // A message the broker pushed before the cancel of a paused group took effect (or before its state was known): back to the queue
        if (this.paused.has(runtime.group.name) || !this.known.has(runtime.group.name)) {
            this.safely(() => channel.nack(msg, false, true));
            return;
        }
        if (!validSignature(this.options.secret, msg.content, msg.properties.headers?.[SIGNATURE_HEADER])) {
            this.track(this.deadRaw(runtime, channel, msg, 'bad signature'));
            return;
        }
        const event = decodeEvent(msg.content);
        if (!event) {
            this.track(this.deadRaw(runtime, channel, msg, 'not a CloudEvents message'));
            return;
        }
        // A binding can match more than the pattern: what does not match is acknowledged and dropped
        if (!cliEventPatternMatches(event.type, runtime.group.pattern)) {
            this.safely(() => channel.ack(msg));
            return;
        }
        if (runtime.group.batch) {
            runtime.buffer.push({ msg, event });
            this.scheduleDrain(runtime, channel);
            return;
        }
        if (runtime.bucket) {
            runtime.rated.push({ msg, event });
            this.startRated(runtime, channel);
            return;
        }
        this.track(this.deliver(runtime, channel, msg, event));
    }

    /** Starts the waiting deliveries of a rate-limited group while there are tokens; a timer comes back for the rest. */
    private startRated(runtime: Runtime, channel: Channel): void {
        const bucket = runtime.bucket!;
        while (runtime.rated.length && bucket.take(1, Date.now()) === 1) {
            const next = runtime.rated.shift()!;
            this.track(this.deliver(runtime, channel, next.msg, next.event));
        }
        if (runtime.rated.length && !runtime.rateTimer) {
            runtime.rateTimer = setTimeout(() => {
                runtime.rateTimer = undefined;
                if (runtime.channel === channel) this.startRated(runtime, channel);
            }, Math.max(1, bucket.msUntilToken(Date.now())));
            runtime.rateTimer.unref?.();
        }
    }

    private safely(action: () => void): void {
        try {
            action();
        } catch {
            // the channel is gone: the broker delivers the message again
        }
    }

    private async withTimeout(call: () => void | Promise<void>): Promise<void> {
        const timeoutMs = this.options.handlerTimeoutMs ?? EVENT_HANDLER_TIMEOUT_MS;
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            await Promise.race([
                Promise.resolve().then(call),
                new Promise<never>((_, reject) => {
                    timer = setTimeout(() => reject(new Error(`the handler took more than ${timeoutMs / 1000} seconds`)), timeoutMs);
                }),
            ]);
        } finally {
            if (timer) clearTimeout(timer);
        }
    }

    private async deliver(runtime: Runtime, channel: Channel, msg: ConsumeMessage, event: CliEvent): Promise<void> {
        runtime.inFlight++;
        try {
            await this.withTimeout(() => runtime.group.handler(event));
            this.safely(() => channel.ack(msg));
            runtime.lastDeliveredAt = new Date().toISOString();
            this.host?.observe?.(runtime.group.name, 'delivered', event);
        } catch (err) {
            await this.failed(runtime, channel, msg, event, err);
        } finally {
            runtime.inFlight--;
        }
    }

    private scheduleDrain(runtime: Runtime, channel: Channel): void {
        if (runtime.drainScheduled) return;
        runtime.drainScheduled = true;
        // What arrived in this turn is one batch; the handler never waits for more
        setImmediate(() => {
            runtime.drainScheduled = false;
            this.track(this.drain(runtime, channel));
        });
    }

    /** One call of a batch group's handler with what is ready (at most `maxBatch`); one at a time. */
    private async drain(runtime: Runtime, channel: Channel): Promise<void> {
        const batch = runtime.group.batch!;
        if (runtime.batchRunning || runtime.buffer.length === 0) return;
        // A rate-limited batch group takes as many events as it has tokens (a token is one event)
        const allowed = runtime.bucket ? runtime.bucket.take(Math.min(batch.maxBatch, runtime.buffer.length), Date.now()) : batch.maxBatch;
        if (allowed === 0) {
            if (!runtime.rateTimer) {
                runtime.rateTimer = setTimeout(() => {
                    runtime.rateTimer = undefined;
                    if (runtime.channel === channel) this.scheduleDrain(runtime, channel);
                }, Math.max(1, runtime.bucket!.msUntilToken(Date.now())));
                runtime.rateTimer.unref?.();
            }
            return;
        }
        const taken = runtime.buffer.splice(0, allowed);
        runtime.batchRunning = true;
        runtime.inFlight += taken.length;
        try {
            await this.withTimeout(() => batch.handler(taken.map((t) => t.event)));
            for (const t of taken) this.safely(() => channel.ack(t.msg));
            runtime.lastDeliveredAt = new Date().toISOString();
            for (const t of taken) this.host?.observe?.(runtime.group.name, 'delivered', t.event);
        } catch (err) {
            // The call fails as a whole: every event of it goes to its retry queue, each counting an attempt
            await Promise.all(taken.map((t) => this.failed(runtime, channel, t.msg, t.event, err)));
        } finally {
            runtime.batchRunning = false;
            runtime.inFlight -= taken.length;
            if (runtime.buffer.length) this.scheduleDrain(runtime, channel);
        }
    }

    /** A failed delivery is republished (confirmed) to the retry queue of its attempt, or to the dead queue, then acknowledged. */
    private async failed(runtime: Runtime, channel: Channel, msg: ConsumeMessage, event: CliEvent, err: unknown): Promise<void> {
        const attempts = attemptsOf(msg) + 1;
        const error = cut(err);
        const headers = { [ATTEMPTS_HEADER]: attempts, [ERROR_HEADER]: error, [FAILED_AT_HEADER]: new Date().toISOString() };
        const group = runtime.group;
        this.host?.observe?.(group.name, 'failed', event, error);
        this.host?.observe?.(group.name, attempts >= group.maxAttempts ? 'dead' : 'retried', event);
        try {
            if (attempts >= group.maxAttempts) {
                await this.toQueue(this.deadQueue(group.name), msg, headers);
                this.host?.log.error(`event ${event.type} (${event.id}) is a dead letter of ${group.name}: ${error}`);
            } else {
                await this.toQueue(this.retryQueue(group.name, Math.min(attempts, RETRY_SUFFIXES.length) - 1), msg, headers);
            }
            this.safely(() => channel.ack(msg));
        } catch (republishError) {
            // The broker did not take it: it stays with the broker and is delivered again
            this.host?.log.warn(`could not move the failed delivery of ${event.type} to its retry queue`, republishError);
            await this.requeueLater(channel, msg);
        }
    }

    /** A message that is not ours to deliver goes to the group's dead queue with the reason. */
    private async deadRaw(runtime: Runtime, channel: Channel, msg: ConsumeMessage, error: string): Promise<void> {
        const attempts = attemptsOf(msg);
        try {
            await this.toQueue(this.deadQueue(runtime.group.name), msg, { [ATTEMPTS_HEADER]: attempts, [ERROR_HEADER]: error, [FAILED_AT_HEADER]: new Date().toISOString() });
            this.safely(() => channel.ack(msg));
            this.host?.log.warn(`a message for ${runtime.group.name} went to its dead queue: ${error}`);
        } catch {
            await this.requeueLater(channel, msg);
        }
    }

    /** Requeues after a delay (not at once): a failed republish would otherwise be delivered, fail and be requeued as fast as the broker can go. */
    private async requeueLater(channel: Channel, msg: ConsumeMessage): Promise<void> {
        await new Promise((resolve) => setTimeout(resolve, this.options.requeueDelayMs ?? 1000));
        this.safely(() => channel.nack(msg, false, true));
    }

    // ------------------------------------------------------------------ stats and dead letters

    async stats(): Promise<CliEventTransportStats> {
        const groups: CliEventGroupStats[] = [];
        for (const runtime of [...this.groups.values()].sort((a, b) => (a.group.name < b.group.name ? -1 : 1))) {
            const { group } = runtime;
            let pending = 0;
            let dead = 0;
            if (this.admin && runtime.declared) {
                try {
                    pending = (await this.admin.checkQueue(this.groupQueue(group.name))).messageCount;
                    for (let i = 0; i < RETRY_SUFFIXES.length; i++) pending += (await this.admin.checkQueue(this.retryQueue(group.name, i))).messageCount;
                    dead = (await this.admin.checkQueue(this.deadQueue(group.name))).messageCount;
                } catch (err) {
                    this.host?.log.warn(`reading the queues of ${group.name} failed`, err);
                }
            }
            groups.push({ group: group.name, pattern: group.pattern, source: group.source, pending, inFlight: runtime.inFlight, dead, maxAttempts: group.maxAttempts, ...(this.paused.has(group.name) ? { state: 'paused' as const } : {}), pauseDurable: true, ...(runtime.lastDeliveredAt ? { lastDeliveredAt: runtime.lastDeliveredAt } : {}) });
        }
        return { name: this.name, durable: true, groups };
    }

    /** The dead queue's messages, held unacknowledged on a channel of their own (closing it puts them back). */
    private async holdDead(group: string, limit: number): Promise<{ channel: Channel; messages: GetMessage[]; total: number } | undefined> {
        if (!this.connection) throw new Error('the events broker is not connected');
        const channel = await this.connection.createChannel();
        channel.on('error', () => undefined);
        try {
            const total = (await channel.checkQueue(this.deadQueue(group))).messageCount;
            const messages: GetMessage[] = [];
            while (messages.length < Math.min(total, limit)) {
                const next = await channel.get(this.deadQueue(group), { noAck: false });
                if (!next) break;
                messages.push(next);
            }
            return { channel, messages, total };
        } catch {
            // the queue does not exist (no copy ever subscribed this group)
            await channel.close().catch(() => undefined);
            return undefined;
        }
    }

    private static idOf(msg: GetMessage): string {
        return decodeEvent(msg.content)?.id ?? msg.properties.messageId ?? '';
    }

    async deadLetters(group: string, page: number, size: number): Promise<{ items: CliEventDeadLetter[]; total: number }> {
        const held = await this.holdDead(group, MAX_LISTED_DEAD);
        if (!held) return { items: [], total: 0 };
        try {
            const letters = held.messages.map((msg): CliEventDeadLetter => {
                const headers = msg.properties.headers ?? {};
                const event = decodeEvent(msg.content) ?? { id: msg.properties.messageId || randomUUID(), type: 'unknown', source: 'unknown', timestamp: new Date().toISOString(), data: {}, audience: {}, hops: 0 };
                return { id: event.id, group, event, attempts: Number(headers[ATTEMPTS_HEADER] ?? 0), error: String(headers[ERROR_HEADER] ?? ''), failedAt: String(headers[FAILED_AT_HEADER] ?? '') };
            });
            letters.sort((a, b) => (a.failedAt < b.failedAt ? 1 : a.failedAt > b.failedAt ? -1 : 0));
            const from = Math.max(0, (page - 1) * size);
            return { items: letters.slice(from, from + size), total: held.total };
        } finally {
            await held.channel.close().catch(() => undefined);
        }
    }

    async replay(group: string, ids?: string[], limit?: number, before?: string): Promise<number> {
        // A group queue that does not exist would swallow the message: look first
        if (!this.connection) throw new Error('the events broker is not connected');
        const probe = await this.connection.createChannel();
        probe.on('error', () => undefined);
        try {
            await probe.checkQueue(this.groupQueue(group));
        } catch {
            return 0;
        } finally {
            await probe.close().catch(() => undefined);
        }
        return this.settle(group, ids, limit, before, async (msg) => {
            const headers: Record<string, unknown> = { ...msg.properties.headers, [ATTEMPTS_HEADER]: 0 };
            delete headers[ERROR_HEADER];
            delete headers[FAILED_AT_HEADER];
            await this.toQueue(this.groupQueue(group), { content: msg.content, properties: { ...msg.properties, headers } }, { [ATTEMPTS_HEADER]: 0 });
        });
    }

    async discard(group: string, ids?: string[], limit?: number, before?: string): Promise<number> {
        return this.settle(group, ids, limit, before, async () => undefined);
    }

    /**
     * Drops the pending messages of a group: its queue and its four retry queues (the answer is the sum). Messages in flight are not purged, and if their
     * handler then fails they are retried (a purge is not a barrier for what was already running).
     */
    async purgeGroup(name: string): Promise<number> {
        const { admin } = this.requireConnected();
        let purged = 0;
        for (const queue of [this.groupQueue(name), ...RETRY_SUFFIXES.map((_, i) => this.retryQueue(name, i))]) {
            try {
                purged += (await admin.purgeQueue(queue)).messageCount;
            } catch (err) {
                // the queue does not exist: nothing to purge (a failed purge closes the channel; the watch reopens everything)
                this.host?.log.warn(`purging ${queue} failed`, err);
            }
        }
        return purged;
    }

    /** Takes the chosen dead letters (all when `ids` is omitted), does `act` for each and acknowledges it; the rest go back. */
    private async settle(group: string, ids: string[] | undefined, limit: number | undefined, before: string | undefined, act: (msg: GetMessage) => Promise<void>): Promise<number> {
        const held = await this.holdDead(group, limit ?? 10_000);
        if (!held) return 0;
        const wanted = ids ? new Set(ids) : undefined;
        let done = 0;
        try {
            for (const msg of held.messages) {
                if (wanted && !wanted.has(RabbitEventTransport.idOf(msg))) continue;
                // Dead since before the call (a letter buried again meanwhile has a newer time and stays)
                if (before !== undefined && String(msg.properties.headers?.[FAILED_AT_HEADER] ?? '') >= before) continue;
                try {
                    await act(msg);
                    held.channel.ack(msg);
                    done++;
                } catch (err) {
                    this.host?.log.warn(`could not settle a dead letter of ${group}`, err);
                }
            }
        } finally {
            await held.channel.close().catch(() => undefined);
        }
        return done;
    }
}
