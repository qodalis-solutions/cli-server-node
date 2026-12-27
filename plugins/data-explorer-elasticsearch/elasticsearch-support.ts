/**
 * Pure helpers of the Elasticsearch data explorer provider: reading a request line, flattening a mapping, turning
 * a search response into rows, and reading an error answer. Nothing here talks to a cluster.
 */
import { randomBytes } from 'crypto';
import type { DataExplorerAccessObject, DataExplorerAccessResult } from '@qodalis/cli-server-abstractions';
import { accessLevelsOf, scrubSecrets } from '@qodalis/cli-server-abstractions';
import { DataExplorerField } from '@qodalis/cli-server-abstractions';

/** The most documents a `from`/`size` search reaches (`index.max_result_window`). */
export const MAX_RESULT_WINDOW = 10000;

/** What a mapping property holds, as far as the explorer reads it. */
export interface MappingProperty {
    type?: string;
    properties?: Record<string, MappingProperty>;
    fields?: Record<string, MappingProperty>;
}

/** A request line and its optional JSON body, read. */
export interface ElasticsearchRequest {
    method: string;
    /** The path as written (no query string, no fragment). */
    path: string;
    querystring: Record<string, string>;
    body: Record<string, unknown> | undefined;
}

/** Reads `VERB /path?x=y` (or a bare path) plus an optional JSON body, the form the explorer has always accepted. */
export function parseRequest(query: string): ElasticsearchRequest {
    const trimmed = query.trim();
    const lines = trimmed.split('\n');
    const firstLine = lines[0].trim();
    const bodyLines = lines.slice(1).join('\n').trim();
    const body = bodyLines ? (parseJsonKeepingBigIntegers(bodyLines) as Record<string, unknown>) : undefined;

    let method: string;
    let target: string;

    // Convenience shortcut: bare path without verb (starts with _ or /)
    if (firstLine.startsWith('_') || firstLine.startsWith('/')) {
        method = 'GET';
        target = firstLine.startsWith('/') ? firstLine : `/${firstLine}`;
    } else {
        const spaceIdx = firstLine.indexOf(' ');
        if (spaceIdx === -1) {
            throw new Error(`Invalid query format. Expected "VERB /path" or a bare path starting with "_" or "/". Got: ${firstLine}`);
        }
        method = firstLine.substring(0, spaceIdx).toUpperCase();
        target = firstLine.substring(spaceIdx + 1).trim();
        if (!target.startsWith('/')) {
            target = `/${target}`;
        }

        const allowedMethods = ['GET', 'POST', 'PUT', 'DELETE', 'HEAD'];
        if (!allowedMethods.includes(method)) {
            throw new Error(`Unsupported HTTP method: ${method}. Allowed: ${allowedMethods.join(', ')}`);
        }
    }

    const hash = target.indexOf('#');
    const noFragment = hash < 0 ? target : target.slice(0, hash);
    const mark = noFragment.indexOf('?');
    const path = mark < 0 ? noFragment : noFragment.slice(0, mark);
    // A `.` or `..` segment (also written `%2e%2e`) has no use in a request and could name another endpoint than the one the checks read
    for (const segment of path.split('/')) {
        let text = segment;
        for (let i = 0; i < 3; i++) {
            try {
                const decoded = decodeURIComponent(text);
                if (decoded === text) break;
                text = decoded;
            } catch {
                break;
            }
        }
        if (text === '.' || text === '..') throw new Error('Invalid query format: the path holds a "." or ".." segment');
    }
    const querystring: Record<string, string> = {};
    if (mark >= 0) {
        for (const [name, value] of new URLSearchParams(noFragment.slice(mark + 1))) querystring[name] = value;
    }
    return { method, path, querystring, body };
}

/** The segments of a path. */
export const segmentsOf = (path: string): string[] => path.split('/').filter(Boolean);

/** Whether a path is a `_cat` endpoint. */
export const isCatPath = (path: string): boolean => path.includes('/_cat/') || path === '/_cat';

/** Whether a path is a search (its answer holds `hits.hits`): `_search`, and the scroll and template forms of it. */
export function isSearchPath(path: string): boolean {
    const segments = segmentsOf(path);
    const at = segments.lastIndexOf('_search');
    return at >= 0 && (at === segments.length - 1 || (at === segments.length - 2 && ['scroll', 'template'].includes(segments[at + 1])));
}

/** Whether a path is exactly `[/<indices>]/_search`: the request whose size and timeout the provider may set. */
export function isPlainSearchPath(path: string): boolean {
    const segments = segmentsOf(path);
    return segments.length > 0 && segments[segments.length - 1] === '_search' && segments.slice(0, -1).every((s) => !s.startsWith('_') || s === '_all');
}

/** The index part of a `_search` path as written (`/a,b`), or an empty text for a cluster-wide search. */
export function indexPartOf(path: string): string {
    const segments = segmentsOf(path);
    return segments.length > 1 ? `/${segments.slice(0, -1).join('/')}` : '';
}

/** Flattens mapping properties with dots (objects and nested alike); a multi-field is `name.sub`. */
export function flattenMapping(properties: Record<string, MappingProperty> | undefined, prefix = ''): DataExplorerField[] {
    const fields: DataExplorerField[] = [];
    for (const [key, value] of Object.entries(properties ?? {})) {
        const name = prefix ? `${prefix}.${key}` : key;
        if (value.properties) {
            fields.push(...flattenMapping(value.properties, name));
            continue;
        }
        fields.push({ name, type: value.type ?? 'object', nullable: true });
        for (const [sub, def] of Object.entries(value.fields ?? {})) {
            fields.push({ name: `${name}.${sub}`, type: def.type ?? 'object', nullable: true });
        }
    }
    return fields;
}

/** The mapping properties of an index answer: the entry named `index`, else the only entry. */
export function propertiesOf(answer: unknown, index: string): Record<string, MappingProperty> {
    const data = (answer ?? {}) as Record<string, { mappings?: { properties?: Record<string, MappingProperty> } }>;
    const entry = data[index] ?? Object.values(data)[0];
    return entry?.mappings?.properties ?? {};
}

interface Hit {
    _id?: string;
    _index?: string;
    _score?: number | null;
    _source?: Record<string, unknown>;
    fields?: unknown;
    highlight?: unknown;
    sort?: unknown;
}

/**
 * Hits as a table: `_id`, `_index`, `_score`, then the keys of `_source` in the order first seen, then `fields`,
 * `highlight` and `sort` when some hit has them (a key of `_source` of the same name wins). When `columns` is given
 * the rows are laid out on those columns (a later chunk of an export keeps the header of the first).
 */
export function hitsToTable(hits: Hit[], columns?: string[]): { columns: string[]; rows: unknown[][] } {
    let layout = columns;
    if (!layout) {
        const seen = new Set<string>(['_id', '_index', '_score']);
        const sources: string[] = [];
        for (const hit of hits) {
            for (const key of Object.keys(hit._source ?? {})) {
                if (!seen.has(key)) {
                    seen.add(key);
                    sources.push(key);
                }
            }
        }
        const extras = (['fields', 'highlight', 'sort'] as const).filter((name) => !seen.has(name) && hits.some((hit) => hit[name] !== undefined));
        layout = ['_id', '_index', '_score', ...sources, ...extras];
    }
    const rows = hits.map((hit) =>
        layout!.map((column) => {
            if (column === '_id' || column === '_index' || column === '_score') return hit[column];
            const source = hit._source ?? {};
            if (Object.prototype.hasOwnProperty.call(source, column)) return source[column];
            return column === 'fields' || column === 'highlight' || column === 'sort' ? hit[column] : undefined;
        }),
    );
    return { columns: layout, rows };
}

/** The status and the engine's reason of a failed request (a `ResponseError` of the client), when it is one. */
export function engineError(error: unknown): { status?: number; message: string } {
    const err = error as { statusCode?: number; body?: unknown; meta?: { statusCode?: number; body?: unknown }; message?: string; engineStatus?: number } | undefined;
    // An error this provider already read (see `engineFailure`)
    if (err?.engineStatus !== undefined) return { status: err.engineStatus, message: err.message ?? '' };
    const status = err?.statusCode ?? err?.meta?.statusCode;
    const body = (err?.body ?? err?.meta?.body) as { error?: { reason?: string; type?: string } | string } | undefined;
    if (status === undefined || status < 400) return { message: error instanceof Error ? error.message : String(error) };
    const engine = body?.error;
    const reason = typeof engine === 'string' ? engine : engine?.reason ?? engine?.type ?? err?.message ?? 'request failed';
    const type = typeof engine === 'object' && engine?.reason && engine.type ? ` (${engine.type})` : '';
    return { status, message: `Elasticsearch answered ${status}: ${reason}${type}` };
}

/** An error carrying the engine's reason as its message (so every caller shows it) and its status. */
export function engineFailure(error: unknown): unknown {
    const { status, message } = engineError(error);
    if (status !== undefined) return Object.assign(new Error(scrubSecrets(message)), { engineStatus: status });
    // A connection failure may carry the node's URL with its `user:password@`: the copy has the credentials masked
    if (error instanceof Error && scrubSecrets(error.message) !== error.message) {
        return Object.assign(new Error(scrubSecrets(error.message)), { name: error.name, ...((error as { code?: unknown }).code !== undefined ? { code: (error as { code?: unknown }).code } : {}) });
    }
    return error;
}

const MAX_SAFE_DIGITS = String(Number.MAX_SAFE_INTEGER).length;

/** True when the integer literal `digits` (no sign) is more than a JavaScript number holds exactly. */
function beyondSafeInteger(digits: string): boolean {
    const significant = digits.replace(/^0+(?=\d)/, '');
    return significant.length > MAX_SAFE_DIGITS || (significant.length === MAX_SAFE_DIGITS && significant > String(Number.MAX_SAFE_INTEGER));
}

/**
 * `JSON.parse` that keeps big integers exact: an integer literal beyond 2^53 - 1 (a `long` field's value, a document
 * count of a huge index) becomes a string holding its digits instead of a rounded number, so `9007199254740993`
 * reads as `"9007199254740993"` and not `9007199254740992`. Every other value parses as `JSON.parse` does, and a
 * number with a fraction or an exponent is left alone. With `asBigInt` such an integer becomes a `bigint` instead (what an
 * answer's values are, so the engine sends the exact digits and names the type `bigint`, as the other servers do).
 * @param text - JSON text.
 * @param asBigInt - Read a big integer as a `bigint` rather than as its digits in a string.
 * @returns The parsed value.
 */
export function parseJsonKeepingBigIntegers(text: string, asBigInt = false): unknown {
    // A marker of this call only: a stored text that starts with a fixed marker cannot turn into a bigint (or throw)
    const mark = `\u0001bigint${randomBytes(6).toString('hex')}:`;
    const markEscaped = `\\u0001bigint${mark.slice('\u0001bigint'.length)}`;
    let out = '';
    let last = 0;
    let i = 0;
    while (i < text.length) {
        const ch = text[i];
        if (ch === '"') {
            i++;
            while (i < text.length && text[i] !== '"') i += text[i] === '\\' ? 2 : 1;
            i++;
        } else if (ch === '-' || (ch >= '0' && ch <= '9')) {
            let j = i + (ch === '-' ? 1 : 0);
            const digitsStart = j;
            while (j < text.length && text[j] >= '0' && text[j] <= '9') j++;
            const integerOnly = !'.eE'.includes(text[j] ?? '');
            if (integerOnly && j > digitsStart && beyondSafeInteger(text.slice(digitsStart, j))) {
                out += `${text.slice(last, i)}"${asBigInt ? markEscaped : ''}${text.slice(i, j)}"`;
                last = j;
            }
            while (j < text.length && /[0-9.eE+-]/.test(text[j])) j++;
            i = j;
        } else {
            i++;
        }
    }
    const rest = out + text.slice(last);
    return asBigInt ? JSON.parse(rest, (_key, value) => (typeof value === 'string' && value.startsWith(mark) ? BigInt(value.slice(mark.length)) : value)) : JSON.parse(rest);
}

// ── Access ──────────────────────────────────────────────────────────

/** The index privileges `_has_privileges` is asked about, and the cluster privileges. */
export const ACCESS_INDEX_PRIVILEGES = ['read', 'write', 'create_index', 'delete_index', 'manage'];
export const ACCESS_CLUSTER_PRIVILEGES = ['all', 'manage', 'manage_security', 'monitor'];

/** The authenticated user (`GET /_security/_authenticate`, the parts read). */
export interface EsAuthenticatedUser {
    username?: string;
    roles?: string[];
    enabled?: boolean;
    authentication_realm?: { name?: string; type?: string };
}

/** What `_has_privileges` answers (the parts read). */
export interface EsPrivilegeAnswer {
    index?: Record<string, Record<string, boolean>>;
    cluster?: Record<string, boolean>;
}

/** Whether an answer of `_security/_authenticate` says the cluster runs without security (status 400, 404 or 405: no such handler). */
export function securityDisabledStatus(status: number | undefined): boolean {
    return status === 400 || status === 404 || status === 405;
}

/**
 * The access answer from `_security/_authenticate` and `_security/user/_has_privileges`. How the summary is decided:
 * - security disabled (the authenticate endpoint does not exist): account `(security disabled)`, everything is allowed:
 *   read `all`, write `all`, ddl `yes`, admin `yes`.
 * - read: the index privilege `read` on every listed index (`all`), some (`some`) or none (`none`); write: `write` the
 *   same way; ddl: `create_index`, `delete_index` or `manage` on a listed index, or the cluster privilege `manage` or
 *   `all`; admin: the cluster privilege `all`, `manage` or `manage_security`.
 * - superuser: the role `superuser` or the cluster privilege `all`.
 * Per index the verbs are the privileges the index has (`read`, `write`, `create_index`, `delete_index`, `manage`).
 * With no listed index (or when `_has_privileges` failed) read and write are `all` for a superuser and `unknown`
 * otherwise.
 */
export function accessOf(input: {
    user: EsAuthenticatedUser | undefined;
    securityDisabled: boolean;
    version: string | undefined;
    privileges: EsPrivilegeAnswer | undefined;
    indices: { name: string }[];
    notes: string[];
}): DataExplorerAccessResult {
    const server = { product: 'Elasticsearch', version: input.version ?? '' };
    if (input.securityDisabled) {
        return {
            account: { name: '(security disabled)', superuser: true },
            server,
            summary: { read: 'all', write: 'all', ddl: 'yes', admin: 'yes' },
            objects: input.indices.map((i) => ({ object: i.name, privileges: [...ACCESS_INDEX_PRIVILEGES] })),
            notes: [...input.notes, 'Security is not enabled on this cluster: every request is allowed.'],
        };
    }
    const user = input.user;
    const cluster = input.privileges?.cluster ?? {};
    const superuser = !!user && ((user.roles ?? []).includes('superuser') || cluster.all === true);
    const objects: DataExplorerAccessObject[] = input.privileges
        ? input.indices.map((i) => ({ object: i.name, privileges: ACCESS_INDEX_PRIVILEGES.filter((p) => input.privileges?.index?.[i.name]?.[p] === true) }))
        : [];
    const canonical = objects.map((o) => ({
        object: o.object,
        privileges: [...(o.privileges.includes('read') ? ['select'] : []), ...(o.privileges.includes('write') ? ['insert', 'update', 'delete'] : [])],
    }));
    const levels = input.privileges ? accessLevelsOf(canonical, superuser ? { read: 'all', write: 'all' } : { read: 'unknown', write: 'unknown' }) : { read: 'unknown' as const, write: 'unknown' as const };
    const known = !!user && !!input.privileges;
    const ddl = !known ? 'unknown' : superuser || cluster.manage === true || cluster.all === true || objects.some((o) => ['create_index', 'delete_index', 'manage'].some((p) => o.privileges.includes(p))) ? 'yes' : 'no';
    const admin = !known ? 'unknown' : superuser || cluster.all === true || cluster.manage === true || cluster.manage_security === true ? 'yes' : 'no';
    return {
        account: { name: user?.username ?? '(unknown)', ...(user ? { superuser } : {}) },
        ...(user?.roles ? { roles: user.roles } : {}),
        server,
        summary: { read: levels.read, write: levels.write, ddl, admin },
        objects,
        ...(user ? { grants: [JSON.stringify(user), ...(input.privileges ? [JSON.stringify({ cluster })] : [])] } : {}),
        notes: input.notes,
    };
}
