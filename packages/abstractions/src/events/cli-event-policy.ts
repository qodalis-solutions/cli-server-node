import type { CliEvent, CliEventAudience, CliEventAudienceSpec, CliEventDeclaration } from './cli-event';

/** Most events one chain may carry before the bus drops the next (contract 3A.1). */
export const MAX_EVENT_HOPS = 16;
/** Data on the wire is at most this many bytes of JSON; a larger one is sent as `{ truncated: true }`. */
export const MAX_WIRE_DATA_BYTES = 16 * 1024;

/** A declaration as the catalog keeps it: the audience is always a {@link CliEventAudienceSpec} and the schema is there unless the type is internal. */
export interface CliNormalizedDeclaration extends Omit<CliEventDeclaration, 'audience' | 'permission'> {
    audience: CliEventAudienceSpec;
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** True for a well-formed audience. */
export function isEventAudienceSpec(value: unknown): value is CliEventAudienceSpec {
    if (value === 'internal' || value === 'authenticated') return true;
    if (!isObject(value)) return false;
    const keys = Object.keys(value);
    if (keys.some((k) => k !== 'permission' && k !== 'user')) return false;
    if (value.permission !== undefined && (typeof value.permission !== 'string' || !value.permission)) return false;
    if (value.user !== undefined && typeof value.user !== 'boolean') return false;
    return value.permission !== undefined || value.user === true;
}

/**
 * The audience of a declaration: `audience`, else the old `permission` (as `{ permission }`), else `internal` (`deprecated` is true for that
 * last case and for the old `permission`: the catalog warns once per plugin). Writing both is an error.
 */
export function normalizeEventAudience(declaration: Pick<CliEventDeclaration, 'type' | 'audience' | 'permission'>): { audience: CliEventAudienceSpec; deprecated: boolean } {
    if (declaration.audience !== undefined) {
        if (!isEventAudienceSpec(declaration.audience)) throw new Error(`invalid audience for event type ${declaration.type}`);
        return { audience: declaration.audience, deprecated: false };
    }
    if (declaration.permission) return { audience: { permission: declaration.permission }, deprecated: true };
    return { audience: 'internal', deprecated: true };
}

/** The properties a schema names (empty for none). */
export function schemaProperties(schema: Record<string, unknown> | undefined): string[] {
    const props = schema?.properties;
    return isObject(props) ? Object.keys(props) : [];
}

/** The JSON Schema type of a field, with an optional description for the catalog. */
export type EventFieldType = 'string' | 'number' | 'integer' | 'boolean' | 'array' | 'object' | 'null' | { type: 'string' | 'number' | 'integer' | 'boolean' | 'array' | 'object' | 'null'; description?: string };

/**
 * A schema naming these top-level fields (the ones of `data` that leave the server) with their types:
 * `eventFields({ jobId: 'string', attempt: 'integer', error: { type: 'string', description: 'The failure message' } })`.
 * Plain names (no type) are accepted for declarations written before and are typed from the declaration's sample.
 */
export function eventFields(...fields: Array<string | Record<string, EventFieldType>>): Record<string, unknown> {
    const properties: Record<string, unknown> = {};
    for (const field of fields) {
        if (typeof field === 'string') properties[field] = {};
        else for (const [name, def] of Object.entries(field)) properties[name] = typeof def === 'string' ? { type: def } : { ...def };
    }
    return { type: 'object', properties };
}

/** The JSON Schema type of a sample value. */
const jsonTypeOf = (value: unknown): string => (Array.isArray(value) ? 'array' : value === null ? 'null' : typeof value === 'object' ? 'object' : typeof value);

/** `schema` with a `type` on every property that has none, taken from the same field of the sample (a field the sample lacks stays untyped). */
export function typedSchema(schema: Record<string, unknown>, sample: Record<string, unknown> | undefined): Record<string, unknown> {
    const properties = schema.properties as Record<string, Record<string, unknown>> | undefined;
    if (!properties) return schema;
    const typed = Object.fromEntries(Object.entries(properties).map(([key, def]) => [key, def && typeof def === 'object' && def.type === undefined && sample && key in sample ? { ...def, type: jsonTypeOf(sample[key]) } : def]));
    return { ...schema, properties: typed };
}

/** A schema naming the top-level keys of a sample: what a declaration without a schema gets (the plugin's documented fields). */
export function schemaFromSample(sample: Record<string, unknown> | undefined): Record<string, unknown> {
    const properties: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(sample ?? {})) {
        properties[key] = { type: jsonTypeOf(value) };
    }
    return { type: 'object', properties };
}

/**
 * The data that may leave the server (sockets, history for people without `events:admin`): only the top-level properties the schema names;
 * a larger than 16 KB result is `{ truncated: true }`. Without a schema no property is named, so nothing leaves.
 */
export function limitWireData(schema: Record<string, unknown> | undefined, data: Record<string, unknown>): Record<string, unknown> {
    const allowed = new Set(schemaProperties(schema));
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(data)) if (allowed.has(key)) out[key] = value;
    return Buffer.byteLength(JSON.stringify(out)) > MAX_WIRE_DATA_BYTES ? { truncated: true } : out;
}

/** The audience a bus puts on an event: from the declaration, with the publisher's `userId` for `{ user: true }`. */
export function resolveEventAudience(spec: CliEventAudienceSpec | undefined, published?: CliEventAudience): CliEventAudience {
    if (spec === undefined || spec === 'internal') return { internal: true };
    // The declaration is the outer limit; the publisher's audience can only narrow it (a person must be admitted by both)
    // A narrowing that is present but empty (`userId: ''`, `userIds: []`) narrows to nobody (contract 21.1): it never widens
    const narrowUser = published?.userId !== undefined && !(typeof spec === 'object' && spec.user) ? published.userId : undefined;
    // A permission the declaration already requires narrows nothing
    const narrowPermission = published?.permission && !(typeof spec === 'object' && spec.permission === published.permission) ? published.permission : undefined;
    const narrowUsers = published?.userIds ? [...published.userIds] : undefined;
    const narrow = narrowUser !== undefined || narrowUsers || narrowPermission ? { narrow: { ...(narrowUser !== undefined ? { userId: narrowUser } : {}), ...(narrowUsers ? { userIds: narrowUsers } : {}), ...(narrowPermission ? { permission: narrowPermission } : {}) } } : {};
    if (spec === 'authenticated') return { authenticated: true, ...narrow };
    const user = spec.user && published?.userId ? published.userId : undefined;
    // `{ user: true }` without a user (and no permission) admits nobody
    if (!spec.permission && !user) return { internal: true };
    return { ...(spec.permission ? { permission: spec.permission } : {}), ...(user ? { userId: user } : {}), ...narrow };
}

/** Who asks: a signed-in principal (`undefined` on a server without sign-in). */
export interface CliEventPrincipal {
    userId?: string;
    can(permission: string): boolean;
}

/**
 * Whether a principal may receive an event with this audience. `signInRequired` is false on a server without any auth provider (a development
 * server: the connection is the local administrator and receives everything that is not internal).
 */
export function audienceAllows(audience: CliEventAudience, principal: CliEventPrincipal | undefined, signInRequired = true): boolean {
    if (audience.internal) return false;
    if (!signInRequired && !principal) return true;
    if (!principal) return false;
    const n = audience.narrow;
    // Narrowed by the publisher: the person must also be that user or hold that permission
    if (n && !((n.userId && principal.userId === n.userId) || (n.userIds && principal.userId !== undefined && n.userIds.includes(principal.userId)) || (n.permission && principal.can(n.permission)))) return false;
    if (audience.authenticated) return true;
    if (audience.userId && principal.userId === audience.userId) return true;
    return !!audience.permission && principal.can(audience.permission);
}

/** Whether the type may start or resume automation. */
export function eventTriggers(declaration: Pick<CliEventDeclaration, 'triggers' | 'local'> | undefined): boolean {
    if (!declaration) return true;
    return declaration.triggers ?? !declaration.local;
}

/**
 * The permission a flow or job needs to be triggered by this type, or why it never may be (contract 3A.1 "What automation may read"):
 * `{ ok: true }` for an undeclared or `authenticated` type, `{ permission }` when the audience names one, `{ ok: false, reason }` for
 * `{ user: true }` alone, and `{ permission: 'events:admin' }` for an internal declared type.
 */
export function triggerRequirement(declaration: CliNormalizedDeclaration | undefined): { ok: true; permission?: string } | { ok: false; reason: string } {
    if (!declaration) return { ok: true };
    const a = declaration.audience;
    if (a === 'authenticated') return { ok: true };
    if (a === 'internal') return { ok: true, permission: 'events:admin' };
    if (a.permission) return { ok: true, permission: a.permission };
    return { ok: false, reason: 'its audience is a single user' };
}

/** A problem found in an event's `data` against its declared schema. */
export interface CliEventDataIssue {
    field: string;
    message: string;
}

/**
 * Checks `data` against the top-level properties of a declared schema: each named property that is present has the declared `type`
 * (`string`, `number`, `integer`, `boolean`, `object`, `array`), and every name in `required` is present. A schema without properties checks nothing.
 */
export function validateEventData(schema: Record<string, unknown> | undefined, data: Record<string, unknown>): CliEventDataIssue[] {
    const issues: CliEventDataIssue[] = [];
    const properties = (schema?.properties ?? {}) as Record<string, { type?: unknown }>;
    for (const [name, spec] of Object.entries(properties)) {
        const value = data[name];
        if (value === undefined || value === null) continue;
        const type = typeof spec?.type === 'string' ? spec.type : undefined;
        if (!type) continue;
        const ok =
            type === 'string' ? typeof value === 'string'
            : type === 'number' ? typeof value === 'number'
            : type === 'integer' ? Number.isInteger(value)
            : type === 'boolean' ? typeof value === 'boolean'
            : type === 'array' ? Array.isArray(value)
            : type === 'object' ? !!value && typeof value === 'object' && !Array.isArray(value)
            : true;
        if (!ok) issues.push({ field: name, message: `${name} must be ${type === 'array' || type === 'object' || type === 'integer' ? 'an ' : 'a '}${type}` });
    }
    const required = Array.isArray(schema?.required) ? (schema!.required as unknown[]).filter((r): r is string => typeof r === 'string') : [];
    for (const name of required) if (data[name] === undefined || data[name] === null) issues.push({ field: name, message: `${name} is required` });
    return issues;
}

/** Why an event type may not start or resume a flow or job with these permissions (`holds`), or null when it may. */
export function checkEventTrigger(declaration: (CliNormalizedDeclaration & { type: string }) | undefined, holds: (permission: string) => boolean): { code: 'event_not_triggerable' | 'event_permission'; message: string } | null {
    if (!declaration) return null;
    if (!eventTriggers(declaration)) return { code: 'event_not_triggerable', message: `${declaration.type} never starts or resumes automation` };
    const need = triggerRequirement(declaration);
    if (!need.ok) return { code: 'event_not_triggerable', message: `${declaration.type} never starts or resumes automation: ${need.reason}` };
    if (need.permission && !holds(need.permission)) return { code: 'event_permission', message: `${declaration.type} carries data only ${need.permission} may read: add ${need.permission} to the permissions` };
    return null;
}

export type { CliEvent };
