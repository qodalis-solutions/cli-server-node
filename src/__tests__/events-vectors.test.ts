/** The shared events vectors (2026-12-25 events-transport-and-cache design, section 16): routing keys, retry delays, CloudEvents, group names, audiences, wire data, socket frames, custom types. */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import {
    EVENT_GROUP_NAME,
    audienceAllows,
    cloudEventToEvent,
    eventBindingKey,
    eventRetryDelay,
    eventRoutingKey,
    eventToCloudEvent,
    hasCliPermission,
    limitWireData,
    resolveEventAudience,
    type CliEvent,
    type CliEventAudienceSpec,
} from '@qodalis/cli-server-abstractions';
import { EventSocketProtocol } from '../services/event-socket-protocol';
import { customTypeDeclaration, type CustomTypeIssue } from '../events/custom-event-types';

const file = JSON.parse(readFileSync(join(__dirname, 'fixtures', '2026-12-25-events-cache-vectors.json'), 'utf8'));

/** `{"$repeat":[text,n]}` stands for the text repeated n times, anywhere in a value. */
function expand(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(expand);
    if (value && typeof value === 'object') {
        const repeat = (value as { $repeat?: [string, number] }).$repeat;
        if (repeat) return repeat[0].repeat(repeat[1]);
        return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, expand(v)]));
    }
    return value;
}

describe('routingKeys', () => {
    it.each(file.routingKeys.types.map((c: { type: string; key: string }) => [c.type, c]))('%s', (_n, c) => expect(eventRoutingKey(c.type)).toBe(c.key));
    it.each(file.routingKeys.patterns.map((c: { pattern: string; binding: string }) => [c.pattern, c]))('binding of %s', (_n, c) => expect(eventBindingKey(c.pattern)).toBe(c.binding));
});

describe('retryDelays', () => {
    it.each(file.retryDelays.map((c: { attempt: number; seconds: number }) => [`attempt ${c.attempt}`, c]))('%s', (_n, c) => expect(eventRetryDelay(c.attempt) / 1000).toBe(c.seconds));
});

describe('cloudEvents', () => {
    it.each(file.cloudEvents.toDocument.map((c: { event: CliEvent; document: unknown }, i: number) => [`event ${i} to document`, c]))('%s', (_n, c) => expect(eventToCloudEvent(c.event)).toEqual(c.document));
    it.each(file.cloudEvents.toEvent.map((c: { event: CliEvent; document: unknown }, i: number) => [`document ${i} to event`, c]))('%s', (_n, c) => {
        const result = cloudEventToEvent(c.document);
        expect(result).toEqual({ ok: true, event: c.event });
    });
    it.each(file.cloudEvents.refused.map((d: unknown, i: number) => [`refused ${i}: ${JSON.stringify(d)?.slice(0, 60)}`, d]))('%s', (_n, d) => expect(cloudEventToEvent(d)).toEqual({ ok: false, error: 'not a CloudEvents message' }));
    it('an event survives the round trip', () => {
        for (const { event } of file.cloudEvents.toDocument) expect(cloudEventToEvent(eventToCloudEvent(event))).toEqual({ ok: true, event });
    });
});

describe('groupNames', () => {
    it.each(file.groupNames.valid.map((n: string) => [n]))('valid %s', (n) => expect(EVENT_GROUP_NAME.test(n)).toBe(true));
    it.each(file.groupNames.invalid.map((n: string) => [n || '(empty)', n]))('invalid %s', (_l, n) => expect(EVENT_GROUP_NAME.test(n)).toBe(false));
});

describe('audiences', () => {
    interface Case {
        name: string;
        declaration: CliEventAudienceSpec | null;
        publish: { userId?: string; permission?: string } | null;
        principal: { userId: string; permissions: string[] } | null;
        signInRequired: boolean;
        delivered: boolean;
    }
    it.each((file.audiences as Case[]).map((c, i) => [`${i}: ${c.name}`, c] as const))('%s', (_n, c) => {
        const audience = resolveEventAudience(c.declaration ?? undefined, c.publish ?? undefined);
        const principal = c.principal ? { userId: c.principal.userId, can: (p: string) => hasCliPermission(c.principal!.permissions, p) } : undefined;
        expect(audienceAllows(audience, principal, c.signInRequired)).toBe(c.delivered);
    });
});

describe('wireData', () => {
    it.each((file.wireData as Array<{ name: string; schema: Record<string, unknown> | null; data: unknown; wire?: unknown; wireBytesAtMost?: number }>).map((c, i) => [`${i}: ${c.name}`, c] as const))('%s', (_n, c) => {
        const wire = limitWireData(c.schema ?? undefined, expand(c.data) as Record<string, unknown>);
        if (c.wire !== undefined) expect(wire).toEqual(c.wire);
        if (c.wireBytesAtMost !== undefined) {
            expect(wire).not.toHaveProperty('truncated');
            expect(Buffer.byteLength(JSON.stringify(wire))).toBeLessThanOrEqual(c.wireBytesAtMost);
        }
    });
});

describe('socketFrames', () => {
    type Step = { send: unknown; replies: unknown[] } | { match: string; subs: string[] };
    it.each((file.socketFrames as Array<{ name: string; steps: Step[] }>).map((c, i) => [`${i}: ${c.name}`, c] as const))('%s', (_n, c) => {
        const protocol = new EventSocketProtocol();
        for (const step of c.steps) {
            if ('send' in step) expect(protocol.handle(typeof step.send === 'string' ? step.send : JSON.stringify(step.send))).toEqual(step.replies);
            else expect(protocol.matching(step.match)).toEqual(step.subs);
        }
    });
});

describe('customTypes', () => {
    it.each((file.customTypes as Array<{ name: string; input: unknown; valid: boolean; fields?: string[] }>).map((c, i) => [`${i}: ${c.name}`, c] as const))('%s', (_n, c) => {
        const issues: CustomTypeIssue[] = [];
        const declaration = customTypeDeclaration(expand(c.input), issues);
        expect(!!declaration).toBe(c.valid);
        expect([...new Set(issues.map((i) => i.field))].sort()).toEqual(c.valid ? [] : c.fields);
    });
});
