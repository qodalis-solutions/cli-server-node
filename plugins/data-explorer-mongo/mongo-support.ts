import { BSON, Document } from 'mongodb';
import { accessLevelsOf } from '@qodalis/cli-server-abstractions';
import type { DataExplorerAccessObject, DataExplorerAccessResult, DataExplorerField, DataExplorerIndex, DataExplorerObject, DataExplorerPlanNode } from '@qodalis/cli-server-abstractions';

const EJSON = BSON.EJSON;

/**
 * Turns parsed query data into driver values. The parser returns plain JSON plus the extended JSON wrappers
 * (`{$oid}`, `{$date}`, `{$numberLong}`, `{$numberDecimal}`); the driver's EJSON reader turns them into an
 * `ObjectId`, a `Date`, a `Long` and a `Decimal128`. Nothing here reads text as code.
 * @param value - Parsed arguments (a JSON value).
 * @returns The same value with driver types.
 * @throws Error naming the problem when a wrapper holds an invalid value (an ObjectId that is not 24 hex digits, a date that is not a date).
 */
export function toDriverValue<T>(value: T): T {
    let converted: unknown;
    try {
        converted = EJSON.deserialize(value as unknown as Document, { relaxed: false });
    } catch (error) {
        throw new Error(`Invalid value in the query: ${error instanceof Error ? error.message : String(error)}`);
    }
    assertNoInvalidDate(converted);
    return converted as T;
}

/** `{$date: 'nope'}` reads as an invalid Date instead of failing, so it is looked for after the conversion. */
function assertNoInvalidDate(value: unknown): void {
    if (value instanceof Date) {
        if (Number.isNaN(value.getTime())) throw new Error('Invalid value in the query: a date is not a valid ISO 8601 date');
        return;
    }
    if (Array.isArray(value)) {
        value.forEach(assertNoInvalidDate);
        return;
    }
    if (value && typeof value === 'object' && !(value as { _bsontype?: string })._bsontype) {
        Object.values(value).forEach(assertNoInvalidDate);
    }
}

/** A value as compact JSON (extended JSON for driver types), cut to `max` characters. */
export function compactJson(value: unknown, max = 300): string {
    let text: string;
    try {
        text = JSON.stringify(EJSON.serialize(value as Document, { relaxed: true }));
    } catch {
        text = String(value);
    }
    return text.length > max ? `${text.slice(0, max)}...` : text;
}

const BSON_NAMES: Record<string, string> = {
    Int32: 'int',
    Long: 'long',
    Double: 'double',
    Decimal128: 'decimal',
    ObjectId: 'objectId',
    ObjectID: 'objectId',
    Binary: 'binData',
    BSONRegExp: 'regex',
    BSONSymbol: 'symbol',
    Timestamp: 'timestamp',
    Code: 'javascript',
    MinKey: 'minKey',
    MaxKey: 'maxKey',
};

/** The BSON type name of a value as the driver gave it (`int`, `long`, `double`, `decimal`, `string`, `bool`, `date`, `objectId`, `object`, `array`, `binData`, `null`, ...). */
export function bsonTypeOf(value: unknown): string {
    if (value === null || value === undefined) return 'null';
    switch (typeof value) {
        case 'string':
            return 'string';
        case 'boolean':
            return 'bool';
        case 'number':
            return Number.isInteger(value) ? 'int' : 'double';
        case 'bigint':
            return 'long';
        default:
    }
    if (value instanceof Date) return 'date';
    if (value instanceof RegExp) return 'regex';
    if (Array.isArray(value)) return 'array';
    if (value instanceof Uint8Array) return 'binData';
    const tag = (value as { _bsontype?: string })._bsontype;
    if (tag) return BSON_NAMES[tag] ?? tag.charAt(0).toLowerCase() + tag.slice(1);
    return 'object';
}

interface FieldStats {
    types: Set<string>;
    present: number;
}

/**
 * Infers fields from sampled documents: the union of top-level keys in first-seen order, nested object keys
 * flattened one level with dots (`address.city`). A field's `type` is the sorted, `|`-joined set of BSON type
 * names seen; it is nullable when it was missing or null in any sampled document; `_id` is the primary key.
 * @param docs - Documents read with `promoteValues: false`, so integers, longs and doubles can be told apart.
 */
export function inferFields(docs: Document[]): DataExplorerField[] {
    const stats = new Map<string, FieldStats>();
    const record = (name: string, value: unknown): string => {
        let entry = stats.get(name);
        if (!entry) {
            entry = { types: new Set(), present: 0 };
            stats.set(name, entry);
        }
        const type = bsonTypeOf(value);
        entry.types.add(type);
        if (type !== 'null') entry.present++;
        return type;
    };
    for (const doc of docs) {
        const seen = new Set<string>();
        const note = (name: string, value: unknown): string => {
            // a field counts once per document even when a key repeats through flattening
            const type = record(name, value);
            if (seen.has(name)) stats.get(name)!.present--;
            seen.add(name);
            return type;
        };
        for (const [key, value] of Object.entries(doc)) {
            const type = note(key, value);
            if (type === 'object') {
                for (const [inner, innerValue] of Object.entries(value as Document)) note(`${key}.${inner}`, innerValue);
            }
        }
    }
    return [...stats].map(([name, entry]) => ({
        name,
        type: [...entry.types].sort().join('|'),
        nullable: entry.present < docs.length,
        ...(name === '_id' ? { key: 'primary' as const } : {}),
    }));
}

/**
 * The projection of a browse over the given field names. MongoDB refuses a projection in which one path is a prefix
 * of another ("Path collision at address.city" for `address` and `address.city`), and `inferFields` lists both a
 * sub-document and its members. Only the paths without a listed ancestor are projected: the sub-document stands for
 * its members, and the engine applies `dropColumns` and `maskColumns` to the documents it gets back. The `_id` is
 * left out unless it is asked for.
 */
export function projectionOf(fields: readonly string[]): Document {
    const unique = [...new Set(fields)];
    const kept = unique.filter((f) => !unique.some((other) => other !== f && f.startsWith(`${other}.`)));
    return { ...Object.fromEntries(kept.map((f) => [f, 1])), ...(kept.includes('_id') ? {} : { _id: 0 }) };
}

/** Maps a `listIndexes` entry: fields in key order; `type` is text, 2dsphere, hashed, ttl or partial when it applies. */
export function describeIndex(index: Document): DataExplorerIndex {
    const key = (index.key ?? {}) as Record<string, unknown>;
    const values = Object.values(key);
    let fields = Object.keys(key);
    let type: string | undefined;
    if (values.includes('text')) {
        type = 'text';
        const weights = index.weights as Record<string, unknown> | undefined;
        if (weights) fields = Object.keys(weights);
    } else if (values.includes('2dsphere')) {
        type = '2dsphere';
    } else if (values.includes('hashed')) {
        type = 'hashed';
    } else if (index.expireAfterSeconds !== undefined) {
        type = 'ttl';
    } else if (index.partialFilterExpression !== undefined) {
        type = 'partial';
    }
    return {
        name: String(index.name),
        fields,
        unique: index.unique === true || index.name === '_id_',
        primary: index.name === '_id_',
        ...(type ? { type } : {}),
    };
}

/** The plan of a `find` explain or one stage of an aggregate's, as a tree. */
function stageNode(stage: Document, depth: number): DataExplorerPlanNode {
    const node = (stage.queryPlan as Document | undefined) ?? stage;
    const children: DataExplorerPlanNode[] = [];
    if (depth < 64) {
        if (node.inputStage) children.push(stageNode(node.inputStage as Document, depth + 1));
        if (Array.isArray(node.inputStages)) for (const input of node.inputStages) children.push(stageNode(input as Document, depth + 1));
        if (Array.isArray(node.shards)) {
            for (const shard of node.shards as Document[]) {
                const winning = shard.winningPlan as Document | undefined;
                children.push({
                    label: String(shard.shardName ?? 'shard'),
                    children: winning ? [stageNode(winning, depth + 1)] : [],
                });
            }
        }
    }
    const detail = node.indexName ?? (node.filter ? compactJson(node.filter) : undefined);
    return {
        label: String(node.stage ?? 'STAGE'),
        ...(detail !== undefined ? { detail: String(detail) } : {}),
        children,
    };
}

/** A node per pipeline stage: the last stage is the root and every earlier stage is its child, so rows flow up. */
function pipelineNode(stages: Document[]): DataExplorerPlanNode {
    let node: DataExplorerPlanNode | undefined;
    for (const stage of stages) {
        const [name] = Object.keys(stage);
        const value = stage[name];
        let next: DataExplorerPlanNode;
        if (name === '$cursor' && value && typeof value === 'object' && (value as Document).queryPlanner?.winningPlan) {
            next = { label: '$cursor', children: [stageNode((value as Document).queryPlanner.winningPlan, 0)] };
        } else {
            next = { label: name ?? 'stage', ...(value !== undefined ? { detail: compactJson(value) } : {}), children: [] };
        }
        if (node) next.children.push(node);
        node = next;
    }
    return node ?? { label: 'AGGREGATE', children: [] };
}

/**
 * Maps the driver's `queryPlanner` explain to a plan tree. Stage nodes use the stage name as label, the index name
 * or the filter as detail and `inputStage`, `inputStages` and `shards` as children. An aggregate whose explain has
 * `stages` gets a node per stage.
 */
export function planOf(raw: Document): DataExplorerPlanNode {
    if (Array.isArray(raw.stages)) return pipelineNode(raw.stages as Document[]);
    const winning = (raw.queryPlanner as Document | undefined)?.winningPlan as Document | undefined;
    if (winning) return stageNode(winning, 0);
    if (raw.shards && typeof raw.shards === 'object') {
        return {
            label: 'SHARDS',
            children: Object.entries(raw.shards as Document).map(([name, shard]) => ({
                label: name,
                children: [planOf(shard as Document)],
            })),
        };
    }
    return { label: 'PLAN', children: [] };
}

const MAX_PLAIN_DEPTH = 64;

/**
 * Turns a value the driver read into one the data explorer's value rules can carry. The driver keeps BSON types as
 * class instances that JSON cannot carry (a `Long` serialises as `{low, high, unsigned}`): a 64-bit integer becomes a
 * `bigint` (the engine sends it as a number inside the safe range and as an exact decimal string outside it), a
 * `Decimal128` stays as it is (the engine writes it as a decimal string), an `ObjectId` its 24 hex digits, a UUID its
 * text, other binary data a `Buffer`, a `Timestamp` `{ $timestamp: { t, i } }`, `MinKey` and `MaxKey` `{ $minKey: 1 }`
 * and `{ $maxKey: 1 }`, a regular expression `{ $regex, $options }`, a symbol its text, and code `{ $code, $scope? }`.
 * Documents and arrays are converted inside, a new value is returned and the input is not changed.
 * @param value - A value or a document as the driver returned it.
 * @returns The same value with the BSON types replaced.
 */
export function toPlainValue(value: unknown, depth = 0): unknown {
    if (value === null || value === undefined || typeof value !== 'object') return value;
    if (value instanceof Date) return value;
    if (value instanceof RegExp) return { $regex: value.source, $options: value.flags };
    if (depth > MAX_PLAIN_DEPTH) return value;
    if (Array.isArray(value)) return value.map((item) => toPlainValue(item, depth + 1));
    const tag = (value as { _bsontype?: string })._bsontype;
    if (tag) {
        const bson = value as unknown as Record<string, any>;
        switch (tag) {
            case 'Long':
                return BigInt(bson.toString());
            case 'Timestamp':
                return { $timestamp: { t: bson.high >>> 0, i: bson.low >>> 0 } };
            case 'ObjectId':
                return bson.toHexString();
            case 'Binary':
                return bson.sub_type === 4 && bson.buffer.length >= 16 ? bson.toUUID().toHexString(true) : Buffer.from(bson.buffer.subarray(0, bson.position));
            case 'MinKey':
                return { $minKey: 1 };
            case 'MaxKey':
                return { $maxKey: 1 };
            case 'BSONRegExp':
                return { $regex: bson.pattern, $options: bson.options };
            case 'BSONSymbol':
                return bson.valueOf();
            case 'Code':
                return { $code: String(bson.code), ...(bson.scope ? { $scope: toPlainValue(bson.scope, depth + 1) } : {}) };
            case 'Int32':
            case 'Double':
                return bson.valueOf();
            default:
                // Decimal128 and the rest keep their own text form
                return value;
        }
    }
    if (value instanceof Uint8Array) return value;
    const copy: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
        Object.defineProperty(copy, key, { value: toPlainValue(item, depth + 1), enumerable: true, writable: true, configurable: true });
    }
    return copy;
}

// ── Access ──────────────────────────────────────────────────────────

/** What `connectionStatus` with `showPrivileges: true` answers (the parts read). */
export interface MongoConnectionStatus {
    authInfo?: {
        authenticatedUsers?: { user: string; db: string }[];
        authenticatedUserRoles?: { role: string; db: string }[];
        authenticatedUserPrivileges?: { resource: Record<string, unknown>; actions: string[] }[];
    };
}

/** Actions that read documents, and actions that change them (MongoDB's own names). */
const READ_ACTIONS = ['find'];
const WRITE_ACTIONS = ['insert', 'update', 'remove'];
const DDL_ACTIONS = ['createCollection', 'dropCollection', 'createIndex', 'dropIndex', 'collMod', 'dropDatabase', 'renameCollectionSameDB'];
const ADMIN_ACTIONS = ['createUser', 'dropUser', 'grantRole', 'revokeRole', 'createRole', 'dropRole', 'shutdown', 'anyAction'];
/** The most privilege documents kept as `grants`. */
const MAX_GRANT_DOCUMENTS = 200;

/** Whether a privilege's resource covers a collection of the database (`{db: '', collection: ''}` is any, `{db, collection: ''}` the whole database). */
function covers(resource: Record<string, unknown>, database: string, collection?: string): boolean {
    if (resource.anyResource === true) return true;
    if (resource.cluster === true) return false;
    const db = String(resource.db ?? '');
    const coll = String(resource.collection ?? '');
    if (db !== '' && db !== database) return false;
    return collection === undefined ? coll === '' : coll === '' || coll === collection;
}

/**
 * The access answer from `connectionStatus`. How the summary is decided:
 * - no authenticated user: the connection is anonymous and (the server answered it) the server asks for no sign-in, so
 *   everything is allowed: read `all`, write `all`, ddl `yes`, admin `yes`, account `(no authentication)`.
 * - read: the action `find` on the collection (from a privilege on that collection, on the whole database or on any
 *   resource), all, some or none of the listed collections; write: `insert`, `update` and `remove` (all of them: `all`,
 *   any: `some`); ddl: `createCollection`, `createIndex`, `dropCollection`, `dropIndex`, `collMod` or `dropDatabase` on
 *   the database; admin: a cluster or any-resource privilege with `createUser`, `grantRole`, `shutdown`, `anyAction`.
 * - superuser: the role `root`, or `anyAction` on any resource.
 * Collection actions are reported as MongoDB spells them (`find`, `insert`, `update`, `remove`, `createIndex`, ...).
 */
export function accessOf(input: {
    status: MongoConnectionStatus | undefined;
    version: string | undefined;
    database: string;
    objects: DataExplorerObject[];
    notes: string[];
}): DataExplorerAccessResult {
    const server = { product: 'MongoDB', version: input.version ?? '' };
    const info = input.status?.authInfo;
    if (!input.status) {
        return { account: { name: '(unknown)', database: input.database }, server, summary: { read: 'unknown', write: 'unknown', ddl: 'unknown', admin: 'unknown' }, objects: [], notes: input.notes };
    }
    const users = info?.authenticatedUsers ?? [];
    if (users.length === 0) {
        const all: DataExplorerAccessObject[] = input.objects.map((o) => ({ object: o.name, privileges: [...READ_ACTIONS, ...WRITE_ACTIONS, ...DDL_ACTIONS] }));
        return {
            account: { name: '(no authentication)', database: input.database, superuser: true },
            server,
            summary: { read: 'all', write: 'all', ddl: 'yes', admin: 'yes' },
            objects: all,
            notes: [...input.notes, 'The connection is not authenticated: the server does not ask for a sign-in, so it may do everything.'],
        };
    }
    const privileges = info?.authenticatedUserPrivileges ?? [];
    const roles = (info?.authenticatedUserRoles ?? []).map((r) => `${r.role}@${r.db}`);
    const actionsOn = (collection: string | undefined): Set<string> =>
        new Set(privileges.filter((p) => covers(p.resource, input.database, collection)).flatMap((p) => p.actions));
    const databaseActions = actionsOn(undefined);
    const objects: DataExplorerAccessObject[] = input.objects.map((o) => ({ object: o.name, privileges: [...actionsOn(o.name)] }));
    // The summary reasons with select/insert/update/delete: find reads, remove deletes
    const canonical = objects.map((o) => ({
        object: o.object,
        privileges: o.privileges.map((a) => (a === 'find' ? 'select' : a === 'remove' ? 'delete' : a)),
    }));
    const anyAction = privileges.some((p) => p.resource.anyResource === true && p.actions.includes('anyAction'));
    const superuser = anyAction || (info?.authenticatedUserRoles ?? []).some((r) => r.role === 'root');
    const levels = accessLevelsOf(canonical, superuser ? { read: 'all', write: 'all' } : { read: 'unknown', write: 'unknown' });
    const clusterActions = new Set(privileges.filter((p) => p.resource.cluster === true || p.resource.anyResource === true).flatMap((p) => p.actions));
    const ddl = superuser || DDL_ACTIONS.some((a) => databaseActions.has(a)) ? 'yes' : 'no';
    const admin = superuser || ADMIN_ACTIONS.some((a) => clusterActions.has(a)) ? 'yes' : 'no';
    return {
        account: { name: users.map((u) => u.user).join(', '), database: input.database, superuser },
        roles,
        server,
        summary: { read: levels.read, write: levels.write, ddl, admin },
        objects,
        grants: [...users.map((u) => JSON.stringify({ user: u.user, db: u.db })), ...privileges.slice(0, MAX_GRANT_DOCUMENTS).map((p) => JSON.stringify(p))],
        notes: input.notes,
    };
}
