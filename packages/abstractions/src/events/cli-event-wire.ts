import type { CliEvent, CliEventAudience } from './cli-event';

/** The routing key of an event on a topic exchange: its type with `:` replaced by `.`. */
/** A document with more hops than this is malformed (the bus drops an event over 16 hops; the bound keeps the number one a person could have written). */
export const MAX_WIRE_HOPS = 1024;

/** `time` is an ISO 8601 / RFC 3339 timestamp (CloudEvents): a date and a time, with a `Z` or an offset. */
function isoTime(value: string): boolean {
    return /^\d{4}-\d{2}-\d{2}[Tt]\d{2}:\d{2}(:\d{2}(\.\d+)?)?([Zz]|[+-]\d{2}:\d{2})$/.test(value) && !Number.isNaN(Date.parse(value));
}

export function eventRoutingKey(type: string): string {
    return type.replace(/:/g, '.');
}

/** The binding key of a pattern: `*` is `#`, `ns:*` is `ns.#`, an exact type is its routing key. */
export function eventBindingKey(pattern: string): string {
    if (pattern === '*') return '#';
    if (pattern.endsWith(':*')) return `${eventRoutingKey(pattern.slice(0, -2))}.#`;
    return eventRoutingKey(pattern);
}

/** An event as a CloudEvents 1.0 structured JSON document (the broker transports' message body). */
export function eventToCloudEvent(event: CliEvent): Record<string, unknown> {
    return {
        specversion: '1.0',
        id: event.id,
        type: event.type,
        source: `qcli/${event.source}`,
        time: event.timestamp,
        datacontenttype: 'application/json',
        data: event.data,
        qcliaudience: event.audience,
        ...(event.correlationId ? { qclicorrelationid: event.correlationId } : {}),
        ...(event.causationId ? { qclicausationid: event.causationId } : {}),
        qclihops: event.hops,
        ...(event.requestedAt ? { qclirequestedat: event.requestedAt } : {}),
    };
}

export const NOT_A_CLOUD_EVENT = 'not a CloudEvents message';

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const text = (v: unknown): v is string => typeof v === 'string' && v.length > 0;

/**
 * The event of a CloudEvents document, or `not a CloudEvents message`. A document is refused unless it is an object with `specversion` "1.0",
 * text `id`, `type` and `time`, a `source` that starts with `qcli/`, an object `data` (absent means `{}`), an object `qcliaudience`
 * (absent means `{}`), text `qclicorrelationid` / `qclicausationid` when present, and a whole `qclihops` of 0 or more (absent means 0).
 */
export function cloudEventToEvent(doc: unknown): { ok: true; event: CliEvent } | { ok: false; error: string } {
    const refused = { ok: false as const, error: NOT_A_CLOUD_EVENT };
    if (!isObject(doc) || doc.specversion !== '1.0' || !text(doc.id) || !text(doc.type) || !text(doc.time) || !isoTime(doc.time as string)) return refused;
    if (!text(doc.source) || !doc.source.startsWith('qcli/') || doc.source.length === 'qcli/'.length) return refused;
    if (doc.data !== undefined && !isObject(doc.data)) return refused;
    if (doc.qcliaudience !== undefined && !isObject(doc.qcliaudience)) return refused;
    if (doc.qclicorrelationid !== undefined && !text(doc.qclicorrelationid)) return refused;
    if (doc.qclicausationid !== undefined && !text(doc.qclicausationid)) return refused;
    if (doc.qclihops !== undefined && !(Number.isInteger(doc.qclihops) && (doc.qclihops as number) >= 0 && (doc.qclihops as number) <= MAX_WIRE_HOPS)) return refused;
    return {
        ok: true,
        event: {
            id: doc.id,
            type: doc.type,
            timestamp: doc.time,
            data: (doc.data as Record<string, unknown> | undefined) ?? {},
            audience: (doc.qcliaudience as CliEventAudience | undefined) ?? {},
            source: doc.source.slice('qcli/'.length),
            ...(doc.qclicorrelationid ? { correlationId: doc.qclicorrelationid as string } : {}),
            ...(doc.qclicausationid ? { causationId: doc.qclicausationid as string } : {}),
            hops: (doc.qclihops as number | undefined) ?? 0,
            // A delayed event released later: when it was asked for (contract 28.1); not an ISO time is left out
            ...(text(doc.qclirequestedat) && isoTime(doc.qclirequestedat as string) ? { requestedAt: doc.qclirequestedat as string } : {}),
        },
    };
}
