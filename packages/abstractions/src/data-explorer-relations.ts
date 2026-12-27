import type { DataExplorerObject } from './data-explorer-types';
import { scrubSecrets } from './data-explorer-scrub';

/** The most objects one relations answer holds, and the default when a request names none. */
export const RELATIONS_DEFAULT_LIMIT = 200;
export const RELATIONS_MAX_LIMIT = 500;

/** The most fields one object of a relations answer lists; the rest is counted in `moreFields`. */
export const RELATIONS_MAX_FIELDS = 60;

/** The most objects the server examines for one access answer. */
export const ACCESS_MAX_OBJECTS = 1000;

/** What the server asks of `listRelationsAsync`: the namespace and search text the answer is narrowed by. */
export interface DataExplorerRelationsRequest {
    /** Only objects of this schema or database. */
    namespace?: string;
    /** Case-insensitive text the object's name contains. */
    q?: string;
}

/** A field of an object in a relations answer. */
export interface DataExplorerRelationField {
    name: string;
    type: string;
    key?: 'primary' | 'unique' | 'foreign';
    nullable?: boolean;
}

/** An object (a table or view) of a relations answer, named as `/objects` names it. */
export interface DataExplorerRelationObject {
    name: string;
    namespace?: string;
    label: string;
    type: string;
    fields: DataExplorerRelationField[];
    /** How many more fields the object has than `fields` lists. */
    moreFields?: number;
}

/** One end of a relation: an object and its fields, in key order. */
export interface DataExplorerRelationEnd {
    object: string;
    fields: string[];
}

/** A foreign key: `from` references `to`. Composite keys keep their fields in constraint order. */
export interface DataExplorerRelation {
    name?: string;
    from: DataExplorerRelationEnd;
    to: DataExplorerRelationEnd;
    /** The rule, lower case: `no action`, `restrict`, `cascade`, `set null`, `set default`. */
    onDelete?: string;
    onUpdate?: string;
}

/** What a provider answers: its objects and every relation among them (the server filters and limits them). */
export interface DataExplorerRelationsResult {
    objects: (Omit<DataExplorerRelationObject, 'label'> & { label?: string })[];
    relations: DataExplorerRelation[];
}

/** `GET /relations`. */
export interface DataExplorerRelations {
    source: string;
    truncated: boolean;
    /** How many objects matched `namespace` and `q` and the source's allowed objects, before `limit` cut the list. */
    total: number;
    objects: DataExplorerRelationObject[];
    relations: DataExplorerRelation[];
}

/** How much of the objects an account may do something with. */
export type DataExplorerAccessLevel = 'all' | 'some' | 'none' | 'unknown';

/** Whether the account may do one thing. */
export type DataExplorerAccessFlag = 'yes' | 'no' | 'unknown';

/** What the account may do, in four words. */
export interface DataExplorerAccessSummary {
    read: DataExplorerAccessLevel;
    write: DataExplorerAccessLevel;
    ddl: DataExplorerAccessFlag;
    admin: DataExplorerAccessFlag;
}

/** The effective privileges of the account on one object (lower-case verbs: select, insert, update, delete, ...). */
export interface DataExplorerAccessObject {
    object: string;
    namespace?: string;
    privileges: string[];
}

/** What a provider receives for `describeAccessAsync`. */
export interface DataExplorerAccessRequest {
    /**
     * The objects the source lists for the caller (after `allowedObjects`), at most {@link ACCESS_MAX_OBJECTS}. A function,
     * so a provider that needs none (Redis, or one that reads its own catalog) does not make the server list them. The
     * listing shows what the account can see: for the objects it cannot use at all, ask the catalog and `allowed`.
     */
    objects(): Promise<DataExplorerObject[]>;
    /** Whether `allowedObjects` allows an object (always true when the source sets none), for a provider that enumerates objects itself. */
    allowed(object: { name: string; namespace?: string }): boolean;
}

/** Who the source connects as. */
export interface DataExplorerAccessAccount {
    name: string;
    host?: string;
    database?: string;
    superuser?: boolean;
}

/** What a provider answers; the server filters, pages and hides what the caller may not see. */
export interface DataExplorerAccessResult {
    account: DataExplorerAccessAccount;
    roles?: string[];
    server: { product: string; version: string };
    summary: DataExplorerAccessSummary;
    objects: DataExplorerAccessObject[];
    /** The engine's own statements or documents, verbatim. */
    grants?: string[];
    notes: string[];
}

/** `GET /access`. */
export interface DataExplorerAccess {
    source: string;
    account: DataExplorerAccessAccount;
    roles?: string[];
    server: { product: string; version: string };
    /** The source's own `readOnly`, repeated so a page can show both layers. */
    readOnlySource: boolean;
    summary: DataExplorerAccessSummary;
    objects: { items: DataExplorerAccessObject[]; total: number };
    grants?: string[];
    /** True when the account has roles or grants that were left out because the caller lacks `data:manage`; absent otherwise. */
    grantsHidden?: true;
    notes: string[];
}

/** A foreign key rule as text, lower case with spaces: `SET_NULL` and `SET NULL` become `set null`. */
export function referentialRuleOf(rule: unknown): string | undefined {
    if (rule === null || rule === undefined) return undefined;
    const text = String(rule).trim().toLowerCase().replace(/_/g, ' ');
    return text === '' ? undefined : text;
}

const WRITE_VERBS = ['insert', 'update', 'delete'];

function levelOf(count: number, total: number, empty: DataExplorerAccessLevel): DataExplorerAccessLevel {
    if (total === 0) return empty;
    if (count === total) return 'all';
    return count > 0 ? 'some' : 'none';
}

/**
 * The read and write words of a summary from the per-object privileges: `read` is `all` when every object has
 * `select`, `some` when some has, `none` when none has; `write` is `all` when every object has `insert`, `update`
 * and `delete`, `some` when some object has at least one of them. Without objects the answer is `empty`
 * (`unknown` unless the provider knows better, for example a superuser).
 */
export function accessLevelsOf(
    objects: readonly DataExplorerAccessObject[],
    empty: { read: DataExplorerAccessLevel; write: DataExplorerAccessLevel } = { read: 'unknown', write: 'unknown' },
): { read: DataExplorerAccessLevel; write: DataExplorerAccessLevel } {
    const total = objects.length;
    const reads = objects.filter((o) => o.privileges.includes('select')).length;
    const someWrites = objects.filter((o) => WRITE_VERBS.some((v) => o.privileges.includes(v))).length;
    const allWrites = objects.filter((o) => WRITE_VERBS.every((v) => o.privileges.includes(v))).length;
    return {
        read: levelOf(reads, total, empty.read),
        write: total === 0 ? empty.write : allWrites === total ? 'all' : someWrites > 0 ? 'some' : 'none',
    };
}

/**
 * Runs one catalog call of an access report. A failure becomes a note and `undefined` (the report then says
 * `unknown` for what the call would have told), except when the operation was cancelled or timed out: that is
 * rethrown, so the server answers `cancelled` or `timeout`.
 * @param notes - Receives the note.
 * @param what - What the call reads, for the note ("the object privileges").
 * @param signal - The operation's signal.
 * @param call - The catalog call.
 */
export async function attemptAccess<T>(notes: string[], what: string, signal: AbortSignal | undefined, call: () => Promise<T>): Promise<T | undefined> {
    try {
        return await call();
    } catch (error) {
        if (signal?.aborted) throw error;
        const message = scrubSecrets(error instanceof Error ? error.message : String(error));
        notes.push(`Could not read ${what}: ${message}`);
        return undefined;
    }
}
