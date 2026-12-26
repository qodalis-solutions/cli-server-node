import type { CliEventSubscriberOutcome, CliEventSubscriberDraft, CliEventSubscriberEntry, CliEventSubscribersProvider, CliEventSubscribersRegistrar } from '@qodalis/cli-server-abstractions';
import { EVENT_SUBSCRIBER_KINDS } from '@qodalis/cli-server-abstractions';
import { isOfficialSource } from './official-plugins';

const KINDS: readonly string[] = EVENT_SUBSCRIBER_KINDS;
const optionalText = (v: unknown): boolean => v === undefined || typeof v === 'string';

/** Whether a provider's entry has the shape of a draft: a known kind, a pattern that is text, text where text is expected, a whole count. */
export function validDraft(draft: unknown): draft is CliEventSubscriberDraft {
    if (typeof draft !== 'object' || draft === null || Array.isArray(draft)) return false;
    const d = draft as Record<string, unknown>;
    return (
        typeof d.kind === 'string' &&
        KINDS.includes(d.kind) &&
        typeof d.pattern === 'string' &&
        d.pattern !== '' &&
        optionalText(d.id) &&
        optionalText(d.title) &&
        optionalText(d.link) &&
        optionalText(d.group) &&
        optionalText(d.readPermission) &&
        (d.count === undefined || (typeof d.count === 'number' && Number.isInteger(d.count) && d.count >= 0)) &&
        (d.system === undefined || typeof d.system === 'boolean')
    );
}

/** A provider that takes longer than this is left out of the answer (contract 26.1). */
export const SUBSCRIBERS_PROVIDER_TIMEOUT_MS = 2000;

interface Registration {
    source: string;
    group?: string;
    provider: CliEventSubscribersProvider;
}

export interface CliEventSubscribersBusView {
    subscriptions(): Array<{ pattern: string; source: string; group?: string; title?: string; system?: boolean }>;
}

/**
 * Who reacts to events (contract 26.1): plugins register providers for what their catch-all groups do, the bus lists the rest, the sockets
 * are counted by pattern. Asked on every request, nothing is kept. `forSource` gives a plugin its handle, which stamps the plugin's source.
 */
export class CliEventSubscribersRegistry {
    private readonly registrations = new Set<Registration>();

    constructor(
        private readonly bus: () => CliEventSubscribersBusView,
        private readonly sockets: () => Array<{ protocol: 1 | 2; patterns: readonly string[] }>,
        private readonly log: { warn(message: string): void } = { warn: () => undefined },
        private readonly timeoutMs: () => number = () => SUBSCRIBERS_PROVIDER_TIMEOUT_MS,
        /** Counts what a flow or job did with an event (contract 27.1): the bus's `countSubscriber`. */
        private readonly counter: (source: string, kind: 'flow' | 'job', id: string, outcome: CliEventSubscriberOutcome) => void = () => undefined,
    ) {}

    forSource(source: string): CliEventSubscribersRegistrar {
        return {
            register: (group, provider) => {
                const registration: Registration = { source, ...(group ? { group } : {}), provider };
                this.registrations.add(registration);
                return () => void this.registrations.delete(registration);
            },
            count: (id, outcome, kind) => {
                // The kind is the plugin's to say; the official ones are known by their id
                const k = kind ?? (source.endsWith('flows') ? 'flow' : source.endsWith('jobs') ? 'job' : undefined);
                if (k) this.counter(source, k, id, outcome);
            },
        };
    }

    /** Every subscriber of this copy, unordered, with the read permission still on it; `incomplete` when a provider threw or was too slow. */
    async collect(): Promise<{ entries: CliEventSubscriberEntry[]; incomplete: boolean }> {
        let incomplete = false;
        const entries: CliEventSubscriberEntry[] = [];
        const replaced = new Set<string>();
        await Promise.all(
            [...this.registrations].map(async (registration) => {
                // A provider that names a group replaces that group's handler entry, even when it fails
                if (registration.group) replaced.add(registration.group);
                try {
                    const drafts = await this.ask(registration);
                    for (const draft of drafts) {
                        // A malformed entry (no pattern, a pattern that is not text, an unknown kind, ...) is left out and the answer is incomplete; it never fails the route
                        if (!validDraft(draft)) {
                            incomplete = true;
                            this.log.warn(`events: an entry of the subscribers of ${registration.source}${registration.group ? ` (${registration.group})` : ''} is malformed and left out`);
                            continue;
                        }
                        const { system, ...rest } = draft;
                        // `system` is for the core and the official plugins, as for a subscription
                        entries.push({ ...rest, source: registration.source, ...(system && isOfficialSource(registration.source) ? { system: true } : {}) });
                    }
                } catch (err) {
                    incomplete = true;
                    this.log.warn(`events: the subscribers of ${registration.source}${registration.group ? ` (${registration.group})` : ''} are left out: ${(err as Error)?.message ?? err}`);
                }
            }),
        );
        for (const sub of this.bus().subscriptions()) {
            if (sub.group && replaced.has(sub.group)) continue;
            entries.push({ kind: 'handler', pattern: sub.pattern, source: sub.source, ...(sub.group ? { group: sub.group } : {}), ...(sub.title ? { title: sub.title } : {}), ...(sub.system ? { system: true } : {}) });
        }
        // Sockets: connections per pattern, never who. A version-1 socket receives everything it may see: pattern `*`
        const perPattern = new Map<string, number>();
        for (const socket of this.sockets()) {
            for (const pattern of new Set(socket.protocol === 1 ? ['*'] : socket.patterns)) perPattern.set(pattern, (perPattern.get(pattern) ?? 0) + 1);
        }
        for (const [pattern, count] of perPattern) entries.push({ kind: 'socket', pattern, source: 'core', count });
        return { entries, incomplete };
    }

    private async ask(registration: Registration): Promise<CliEventSubscriberDraft[]> {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timeout = new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error(`took longer than ${this.timeoutMs()} ms`)), this.timeoutMs());
            timer.unref?.();
        });
        try {
            const drafts = await Promise.race([Promise.resolve().then(() => registration.provider()), timeout]);
            return Array.isArray(drafts) ? drafts : [];
        } finally {
            if (timer) clearTimeout(timer);
        }
    }
}
