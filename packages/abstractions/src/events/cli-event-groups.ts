import type { CliEventGroupDeclaration } from './cli-event-transport';

/**
 * A token bucket for `ratePerSecond` (contract 28.2): it holds at most `max(1, rate)` tokens and starts full, so a rate under 1/s
 * (which could never fill a bucket of a fraction) still lets one delivery start. Time is passed in, so it is testable and shared as vectors.
 */
export class EventTokenBucket {
    private tokens: number;
    private at: number;
    readonly capacity: number;

    constructor(
        readonly ratePerSecond: number,
        nowMs: number,
    ) {
        this.capacity = Math.max(1, ratePerSecond);
        this.tokens = this.capacity;
        this.at = nowMs;
    }

    private refill(nowMs: number): void {
        // A clock stepped back (NTP, a manual change) restarts the bucket from the new time with no tokens, instead of freezing it until the old time is reached again
        if (nowMs < this.at) this.tokens = 0;
        else if (nowMs > this.at) this.tokens = Math.min(this.capacity, this.tokens + ((nowMs - this.at) / 1000) * this.ratePerSecond);
        this.at = nowMs;
    }

    /** Whole tokens available now. */
    available(nowMs: number): number {
        this.refill(nowMs);
        return Math.floor(this.tokens + 1e-9);
    }

    /** Takes up to `wanted` whole tokens; answers how many were taken. */
    take(wanted: number, nowMs: number): number {
        const n = Math.min(wanted, this.available(nowMs));
        this.tokens -= n;
        return n;
    }

    /** Milliseconds until one whole token is there (0 when there is one). */
    msUntilToken(nowMs: number): number {
        this.refill(nowMs);
        if (this.tokens >= 1 - 1e-9) return 0;
        return Math.ceil(((1 - this.tokens) / this.ratePerSecond) * 1000);
    }
}

/**
 * The groups the server needs (contract 28.2). The three servers flag the same list: `system` groups need `confirm=<group>` for every action,
 * `purge: false` refuses a purge, `pauseEffect` is the sentence the Console shows. The plugins that subscribe them spread their entry into the options.
 */
export const EVENT_GROUP_DECLARATIONS: Readonly<Record<string, Required<Pick<CliEventGroupDeclaration, 'system' | 'purge'>> & { title: string; pauseEffect: string }>> = {
    'flows.triggers': { title: 'Starts the flows an event triggers', system: true, purge: true, pauseEffect: 'No flow is started by an event while this is paused' },
    'flows.waits': { title: 'Resumes the flow runs that wait for an event', system: true, purge: true, pauseEffect: 'Waiting runs still reach their timeouts while this is paused, and the events they missed are not delivered again after the timeout' },
    'jobs.events': { title: 'Starts the jobs set to run on an event', system: true, purge: true, pauseEffect: 'No job set to start on an event is started while this is paused' },
    'jobs.run-requests': { title: 'Starts the jobs that were asked to run now', system: true, purge: true, pauseEffect: 'No job that was asked to run now is started while this is paused' },
    'identity.links': { title: 'Unlinks the sign-in accounts of a deleted user', system: true, purge: false, pauseEffect: 'The linked sign-in accounts of a deleted user are not removed while this is paused' },
};

/** The options of `subscribe` a system group declares (`{ title, system, purge, pauseEffect }`); empty for any other group. */
export function eventGroupDeclaration(group: string): { title?: string; system?: true; purge?: boolean; pauseEffect?: string } {
    const d = EVENT_GROUP_DECLARATIONS[group];
    return d ? { title: d.title, system: true, purge: d.purge, pauseEffect: d.pauseEffect } : {};
}
