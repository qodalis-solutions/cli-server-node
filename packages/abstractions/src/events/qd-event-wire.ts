import type { QdEvent, QdEventAudience } from './qd-event';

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
export function eventToCloudEvent(event: QdEvent): Record<string, unknown> {
    return {
        specversion: '1.0',
        id: event.id,
        type: event.type,
        source: `qd/${event.source}`,
        time: event.timestamp,
        datacontenttype: 'application/json',
        data: event.data,
        qdaudience: event.audience,
        ...(event.correlationId ? { qdcorrelationid: event.correlationId } : {}),
        ...(event.causationId ? { qdcausationid: event.causationId } : {}),
        qdhops: event.hops,
        ...(event.requestedAt ? { qdrequestedat: event.requestedAt } : {}),
    };
}

export const NOT_A_CLOUD_EVENT = 'not a CloudEvents message';

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const text = (v: unknown): v is string => typeof v === 'string' && v.length > 0;

/** The source prefix 3.0.0 wrote (`qcli/<source>`): still read, never written. */
const OLD_SOURCE_PREFIX = 'qcli/';

/**
 * The event of a CloudEvents document, or `not a CloudEvents message`. A document is refused unless it is an object with `specversion` "1.0",
 * text `id`, `type` and `time`, a `source` that starts with `qd/` (or `qcli/`, written by 3.0.0), an object `data` (absent means `{}`), an object `qdaudience`
 * (absent means `{}`), text `qdcorrelationid` / `qdcausationid` when present, and a whole `qdhops` of 0 or more (absent means 0).
 */
export function cloudEventToEvent(doc: unknown): { ok: true; event: QdEvent } | { ok: false; error: string } {
    const refused = { ok: false as const, error: NOT_A_CLOUD_EVENT };
    if (!isObject(doc) || doc.specversion !== '1.0' || !text(doc.id) || !text(doc.type) || !text(doc.time) || !isoTime(doc.time as string)) return refused;
    // A message a 3.0.0 server queued before the upgrade carries `qcli/<source>`: still ours, read as the same source
    const prefix = text(doc.source) ? (doc.source.startsWith('qd/') ? 'qd/' : doc.source.startsWith(OLD_SOURCE_PREFIX) ? OLD_SOURCE_PREFIX : '') : '';
    if (!text(doc.source) || !prefix || doc.source.length === prefix.length) return refused;
    if (doc.data !== undefined && !isObject(doc.data)) return refused;
    if (doc.qdaudience !== undefined && !isObject(doc.qdaudience)) return refused;
    if (doc.qdcorrelationid !== undefined && !text(doc.qdcorrelationid)) return refused;
    if (doc.qdcausationid !== undefined && !text(doc.qdcausationid)) return refused;
    if (doc.qdhops !== undefined && !(Number.isInteger(doc.qdhops) && (doc.qdhops as number) >= 0 && (doc.qdhops as number) <= MAX_WIRE_HOPS)) return refused;
    return {
        ok: true,
        event: {
            id: doc.id,
            type: doc.type,
            timestamp: doc.time,
            data: (doc.data as Record<string, unknown> | undefined) ?? {},
            audience: (doc.qdaudience as QdEventAudience | undefined) ?? {},
            source: doc.source.slice(prefix.length),
            ...(doc.qdcorrelationid ? { correlationId: doc.qdcorrelationid as string } : {}),
            ...(doc.qdcausationid ? { causationId: doc.qdcausationid as string } : {}),
            hops: (doc.qdhops as number | undefined) ?? 0,
            // A delayed event released later: when it was asked for (contract 28.1); not an ISO time is left out
            ...(text(doc.qdrequestedat) && isoTime(doc.qdrequestedat as string) ? { requestedAt: doc.qdrequestedat as string } : {}),
        },
    };
}
