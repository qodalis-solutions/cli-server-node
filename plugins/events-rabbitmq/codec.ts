import { createHmac, timingSafeEqual } from 'crypto';
import type { CliEvent } from '@qodalis/cli-server-abstractions';

/** The header that carries the signature: hex HMAC-SHA256 of the message body (contract 3A.5). */
export const SIGNATURE_HEADER = 'x-qcli-signature';
export const ATTEMPTS_HEADER = 'x-qcli-attempts';
export const ERROR_HEADER = 'x-qcli-error';
export const FAILED_AT_HEADER = 'x-qcli-failed-at';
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

/** The CloudEvents 1.0 structured JSON of an event, with the qcli extension attributes. */
export function encodeEvent(event: CliEvent): Buffer {
    const body: Record<string, unknown> = {
        specversion: '1.0',
        id: event.id,
        type: event.type,
        source: `qcli/${event.source}`,
        time: event.timestamp,
        datacontenttype: 'application/json',
        data: event.data,
        qcliaudience: event.audience,
        qclihops: event.hops,
    };
    if (event.correlationId) body.qclicorrelationid = event.correlationId;
    if (event.causationId) body.qclicausationid = event.causationId;
    return Buffer.from(JSON.stringify(body), 'utf8');
}

/** The event of a message body; undefined when it is not a CloudEvents document of ours. */
export function decodeEvent(body: Buffer): CliEvent | undefined {
    let doc: Record<string, unknown>;
    try {
        doc = JSON.parse(body.toString('utf8')) as Record<string, unknown>;
    } catch {
        return undefined;
    }
    if (!doc || typeof doc !== 'object' || doc.specversion !== '1.0' || typeof doc.id !== 'string' || typeof doc.type !== 'string' || typeof doc.source !== 'string') return undefined;
    const data = doc.data && typeof doc.data === 'object' && !Array.isArray(doc.data) ? (doc.data as Record<string, unknown>) : {};
    const audience = doc.qcliaudience && typeof doc.qcliaudience === 'object' ? (doc.qcliaudience as CliEvent['audience']) : {};
    return {
        id: doc.id,
        type: doc.type,
        source: doc.source.startsWith('qcli/') ? doc.source.slice(5) : doc.source,
        timestamp: typeof doc.time === 'string' ? doc.time : new Date().toISOString(),
        data,
        audience,
        hops: typeof doc.qclihops === 'number' ? doc.qclihops : 0,
        ...(typeof doc.qclicorrelationid === 'string' ? { correlationId: doc.qclicorrelationid } : {}),
        ...(typeof doc.qclicausationid === 'string' ? { causationId: doc.qclicausationid } : {}),
    };
}
