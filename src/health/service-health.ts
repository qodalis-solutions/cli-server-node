import { redactUrlsInText, scrubSecrets, CliServiceHealthEntry, CliServiceState, ICliServiceHealth, SERVICE_ERROR_MAX_LENGTH } from '@qodalis/cli-server-abstractions';

/** Credentials in URLs (user info, query tokens) and in connection strings, bearer tokens and `password=` forms: the data explorer's one scrubber. */
const hide = (text: string): string => scrubSecrets(redactUrlsInText(text));

const HOUR_MS = 3_600_000;
const WINDOW_HOURS = 24;

interface ServiceRecord {
    id: string;
    name: string;
    description: string | null;
    state: CliServiceState;
    lastOkAt: number | null;
    lastFailureAt: number | null;
    lastError: string | null;
    failuresInRow: number;
    /** When the record entered its current state. */
    since: number;
    /** Reports per hour (hour number since the epoch). */
    buckets: Map<number, { checks: number; failures: number }>;
}

/** The registry of outside services (`ICliServiceHealth`): in memory, with 24 hours of hourly buckets. */
export class CliServiceHealth implements ICliServiceHealth {
    private readonly services = new Map<string, ServiceRecord>();
    /** Ids that were unregistered: late reports for them are ignored until `register` is called again (contract 38). */
    private readonly forgotten = new Set<string>();

    /** `now` is the clock (tests set it). */
    constructor(private readonly now: () => number = Date.now) {}

    register(id: string, name: string, description?: string): void {
        this.forgotten.delete(id);
        const known = this.services.get(id);
        if (known) {
            known.name = name;
            known.description = description === undefined ? known.description : hide(description);
            return;
        }
        this.services.set(id, this.create(id, name, description));
    }

    reportOk(id: string): void {
        const s = this.ensure(id);
        if (!s) return;
        const now = this.now();
        if (s.state !== 'ok') s.since = now;
        s.state = 'ok';
        s.lastOkAt = now;
        s.failuresInRow = 0;
        this.count(s, now, false);
    }

    reportFailure(id: string, error: unknown): void {
        const s = this.ensure(id);
        if (!s) return;
        const now = this.now();
        if (s.state !== 'failing') s.since = now;
        s.state = 'failing';
        s.lastFailureAt = now;
        s.lastError = hide(errorText(error)).slice(0, SERVICE_ERROR_MAX_LENGTH);
        s.failuresInRow++;
        this.count(s, now, true);
    }

    /**
     * Forgets an entry (a problem that ended, a plugin that stopped). A report for that id that arrives later (a request still in flight) is ignored
     * until the id is registered again; an id that was never registered is created by its first report (a caller that only reports works).
     */
    unregister(id: string): void {
        this.services.delete(id);
        this.forgotten.add(id);
    }

    get(id: string): CliServiceHealthEntry | undefined {
        const s = this.services.get(id);
        return s ? this.entry(s) : undefined;
    }

    list(): CliServiceHealthEntry[] {
        return [...this.services.values()]
            .map((s) => this.entry(s))
            .sort((a, b) => Number(b.state === 'failing') - Number(a.state === 'failing') || compareNames(a.name, b.name));
    }

    private create(id: string, name: string, description?: string): ServiceRecord {
        return { id, name, description: description === undefined ? null : hide(description), state: 'unknown', lastOkAt: null, lastFailureAt: null, lastError: null, failuresInRow: 0, since: this.now(), buckets: new Map() };
    }

    private ensure(id: string): ServiceRecord | undefined {
        if (this.forgotten.has(id)) return undefined;
        let s = this.services.get(id);
        if (!s) {
            s = this.create(id, id);
            this.services.set(id, s);
        }
        return s;
    }

    private count(s: ServiceRecord, now: number, failed: boolean): void {
        const hour = Math.floor(now / HOUR_MS);
        const bucket = s.buckets.get(hour) ?? { checks: 0, failures: 0 };
        bucket.checks++;
        if (failed) bucket.failures++;
        s.buckets.set(hour, bucket);
        for (const key of s.buckets.keys()) if (key <= hour - WINDOW_HOURS) s.buckets.delete(key);
    }

    private entry(s: ServiceRecord): CliServiceHealthEntry {
        const hour = Math.floor(this.now() / HOUR_MS);
        let checks = 0;
        let failures = 0;
        for (const [key, b] of s.buckets) {
            if (key > hour - WINDOW_HOURS && key <= hour) {
                checks += b.checks;
                failures += b.failures;
            }
        }
        const iso = (t: number | null) => (t === null ? null : new Date(t).toISOString());
        return {
            id: s.id,
            name: s.name,
            description: s.description,
            state: s.state,
            lastOkAt: iso(s.lastOkAt),
            lastFailureAt: iso(s.lastFailureAt),
            lastError: s.lastError,
            failuresInRow: s.failuresInRow,
            since: new Date(s.since).toISOString(),
            checks24h: checks,
            failures24h: failures,
        };
    }
}

/** Case-insensitive, ordinal name order (the same on every server). */
function compareNames(a: string, b: string): number {
    const x = a.toLowerCase();
    const y = b.toLowerCase();
    return x < y ? -1 : x > y ? 1 : 0;
}

function errorText(error: unknown): string {
    if (error instanceof Error) return error.message || error.name;
    return typeof error === 'string' ? error : String(error);
}
