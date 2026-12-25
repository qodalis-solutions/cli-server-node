import { cliEventPatternMatches } from '@qodalis/cli-server-abstractions';

export const MAX_SUBSCRIPTIONS = 32;
export const MAX_PATTERNS = 16;
/** A pattern: `*`, `ns:*`, or an event type. */
export const SUBSCRIBE_PATTERN = /^(\*|[A-Za-z][\w.-]*:\*|[A-Za-z][\w.:-]*)$/;

/**
 * The state and rules of one protocol v2 events socket (contract 3A.4), apart from the socket itself: the subscriptions, what a client
 * frame answers, and which subscriptions an event type matches. The limits on size and rate are the socket's.
 */
export class EventSocketProtocol {
    readonly subs = new Map<string, string[]>();

    /** The server frames a client frame (text) causes. */
    handle(text: string): Array<Record<string, unknown>> {
        const error = (code: string, message: string, id?: string) => [{ op: 'error', code, message, ...(id !== undefined ? { id } : {}) }];
        let frame: { op?: unknown; id?: unknown; patterns?: unknown };
        try {
            frame = JSON.parse(text);
        } catch {
            return error('bad_frame', 'a frame is a JSON object');
        }
        if (!frame || typeof frame !== 'object' || Array.isArray(frame)) return error('bad_frame', 'a frame is a JSON object');
        const id = typeof frame.id === 'string' && frame.id.length >= 1 && frame.id.length <= 64 ? frame.id : undefined;
        switch (frame.op) {
            case 'ping':
                return [{ op: 'pong' }];
            case 'subscribe': {
                if (id === undefined) return error('bad_frame', 'id is 1 to 64 characters');
                const patterns = frame.patterns;
                if (!Array.isArray(patterns) || patterns.length === 0 || patterns.length > MAX_PATTERNS) return error('bad_pattern', `patterns is a list of 1 to ${MAX_PATTERNS}`, id);
                if (patterns.some((p) => typeof p !== 'string' || p.length > 100 || !SUBSCRIBE_PATTERN.test(p))) return error('bad_pattern', 'a pattern is an event type, `namespace:*` or `*`', id);
                if (!this.subs.has(id) && this.subs.size >= MAX_SUBSCRIPTIONS) return error('too_many_subscriptions', `at most ${MAX_SUBSCRIPTIONS} subscriptions`, id);
                const kept = [...new Set(patterns as string[])];
                this.subs.set(id, kept);
                return [{ op: 'subscribed', id, patterns: kept }];
            }
            case 'unsubscribe':
                if (id === undefined) return error('bad_frame', 'id is 1 to 64 characters');
                this.subs.delete(id);
                return [{ op: 'unsubscribed', id }];
            default:
                return error('bad_frame', 'unknown op');
        }
    }

    /** The ids of the subscriptions an event type matches, in subscription order. */
    matching(type: string): string[] {
        return [...this.subs].filter(([, patterns]) => patterns.some((p) => cliEventPatternMatches(type, p))).map(([id]) => id);
    }
}
