import { createHmac, timingSafeEqual } from 'crypto';
import { cloudEventToEvent, type QdEvent } from '@qodalis/server-abstractions';

/** The header that carries the signature: hex HMAC-SHA256 of the message body (contract 3A.5). */
export const SIGNATURE_HEADER = 'x-qd-signature';
export const ATTEMPTS_HEADER = 'x-qd-attempts';
export const ERROR_HEADER = 'x-qd-error';
export const FAILED_AT_HEADER = 'x-qd-failed-at';
export const CLOUDEVENTS_CONTENT_TYPE = 'application/cloudevents+json';

/** `job:completed` becomes `job.completed`. */
export function routingKey(type: string): string {
    return type.replace(/:/g, '.');
}

/** `*` is `#`, `ns:*` is `ns.#`, an exact type its routing key. */
export function bindingKey(pattern: string): string {
    if (pattern === '*') return '#';
    if (pattern.endsWith(':*')) return `${routingKey(pattern.slice(0, -2))}.#`;
    return routingKey(pattern);
}

export const sign = (secret: string, body: Buffer | string): string => createHmac('sha256', secret).update(body).digest('hex');

export function validSignature(secret: string, body: Buffer, signature: unknown): boolean {
    if (typeof signature !== 'string' || !/^[0-9a-f]{64}$/i.test(signature)) return false;
    return timingSafeEqual(Buffer.from(sign(secret, body), 'hex'), Buffer.from(signature, 'hex'));
}

/** The CloudEvents 1.0 structured JSON of an event, with the qd extension attributes. */
export function encodeEvent(event: QdEvent): Buffer {
    const body: Record<string, unknown> = {
        specversion: '1.0',
        id: event.id,
        type: event.type,
        source: `qd/${event.source}`,
        time: event.timestamp,
        datacontenttype: 'application/json',
        data: event.data,
        qdaudience: event.audience,
        qdhops: event.hops,
    };
    if (event.correlationId) body.qdcorrelationid = event.correlationId;
    if (event.causationId) body.qdcausationid = event.causationId;
    if (event.requestedAt) body.qdrequestedat = event.requestedAt;
    return Buffer.from(JSON.stringify(body), 'utf8');
}

/**
 * The event of a message body; undefined when it is not a CloudEvents document of ours. Strict, as the contract's section 6 says (the same
 * rules as `cloudEventToEvent`): a `time`, a source that starts with `qd/`, a whole `qdhops` of 0 or more.
 */
export function decodeEvent(body: Buffer): QdEvent | undefined {
    let doc: unknown;
    try {
        doc = JSON.parse(body.toString('utf8'));
    } catch {
        return undefined;
    }
    const decoded = cloudEventToEvent(doc);
    return decoded.ok ? decoded.event : undefined;
}
