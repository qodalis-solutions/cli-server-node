import { AsyncLocalStorage } from 'async_hooks';
import {
    CliEvent,
    CliEventAudience,
    CliEventHandler,
    CliEventPublishOptions,
    ICliEventBus,
    MAX_EVENT_HOPS,
    cliEventPatternMatches,
    createCliEvent,
    resolveEventAudience,
} from '@qodalis/cli-server-abstractions';
import type { CliCatalogEntry } from '../events/cli-event-catalog';
import { createLogger } from '../utils/logger';

const logger = createLogger('EventBus');

export interface CliEventBusOptions {
    /** The event catalog (declarations decide audience, ownership and locality); without one every type is undeclared, so internal. */
    catalog?: () => { find(type: string): CliCatalogEntry | undefined } | undefined;
}

/**
 * The server's event bus (`createCliServer` creates one: `result.eventBus`). Handlers
 * run in subscription order; a handler that throws is logged and the others still run,
 * so publishing never fails the action that publishes.
 *
 * The bus decides, once, who may see an event (contract 3A.1): the declaration's audience (an undeclared type is internal), the owner of
 * a declared type (a publish from another source is refused unless the type is `publishable`), and the chain: an event published while a
 * handler runs takes that event as its cause (`causationId`, `correlationId`, `hops + 1`), and a chain over 16 hops is dropped.
 */
export class CliEventBus implements ICliEventBus {
    private readonly _handlers: Array<{ pattern: string; handler: CliEventHandler }> = [];
    private readonly _chain = new AsyncLocalStorage<CliEvent>();
    private readonly _loggedAt = new Map<string, number>();
    /**
     * Set while a handler error is logged. A captured log line is an event too (`log:entry`),
     * so failures while logging, or while handling `log:*` events, are not logged again.
     */
    private _reporting = false;

    private readonly _trusted = new Map<string, Set<string>>();

    constructor(private readonly _options: CliEventBusOptions = {}) {}

    /** Lets `source` publish these declared types of another source (the server's own admin plugin publishes `config:changed`). */
    trust(source: string, types: readonly string[]): void {
        this._trusted.set(source, new Set([...(this._trusted.get(source) ?? []), ...types]));
    }

    async publish(type: string, data?: Record<string, unknown>, audience?: CliEventAudience, options?: CliEventPublishOptions): Promise<void> {
        const parent = this._chain.getStore();
        const chained: CliEventPublishOptions = { ...options };
        if (parent) {
            chained.causationId ??= parent.id;
            chained.correlationId ??= parent.correlationId ?? parent.id;
            chained.hops ??= parent.hops + 1;
        }
        const event = createCliEvent(type, data, audience, chained);
        if (event.hops > MAX_EVENT_HOPS) {
            this._logOnce(`hops:${type}`, `dropped ${type}: its chain is more than ${MAX_EVENT_HOPS} events long`);
            return;
        }
        const declared = this._options.catalog?.()?.find(type);
        // The host's own bus reference (source `core`, which a plugin's view can never claim) may publish any declared type
        if (declared && declared.source !== event.source && event.source !== 'core' && !declared.publishable && !this._trusted.get(event.source)?.has(type)) {
            // Delivered to nobody: the type belongs to its plugin
            this._logOnce(`owner:${type}:${event.source}`, `refused ${type} from ${event.source}: it belongs to ${declared.source}`, true);
            return;
        }
        // The declaration decides who may see it; the publisher's `audience` only names the user (a permission in it is ignored)
        event.audience = resolveEventAudience(declared?.audience, audience);
        if (options?.local || declared?.local) event.local = true;
        for (const entry of [...this._handlers]) {
            if (!cliEventPatternMatches(type, entry.pattern)) continue;
            try {
                await this._chain.run(event, () => entry.handler(event));
            } catch (err) {
                if (this._reporting || type.startsWith('log:')) continue;
                this._reporting = true;
                try {
                    logger.error('Handler of %s failed for %s: %s', entry.pattern, type, (err as Error)?.message ?? err);
                } finally {
                    this._reporting = false;
                }
            }
        }
    }

    subscribe(pattern: string, handler: CliEventHandler): () => void {
        const entry = { pattern, handler };
        this._handlers.push(entry);
        return () => {
            const i = this._handlers.indexOf(entry);
            if (i >= 0) this._handlers.splice(i, 1);
        };
    }

    /** Logs a refusal once per key per minute (a type published in a loop must not flood the log, which is an event stream too). */
    private _logOnce(key: string, message: string, error = false): void {
        const now = Date.now();
        if (now - (this._loggedAt.get(key) ?? 0) < 60_000) return;
        this._loggedAt.set(key, now);
        if (this._reporting) return;
        this._reporting = true;
        try {
            if (error) logger.error('%s', message);
            else logger.warn('%s', message);
        } finally {
            this._reporting = false;
        }
    }
}
