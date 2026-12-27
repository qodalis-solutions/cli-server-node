import {
    DataExplorerProviderOptions,
    MONGO_READ_OPERATIONS,
    MongoQuery,
    parseMongoQuery,
} from '@qodalis/cli-server-abstractions';
import {
    DataExplorerWriteEstimate,
    MAX_MASK_WALK_DEPTH,
    isPlainObject,
    maskedRefusal,
} from './limits';
import {
    PatternSet,
    columnPatterns,
    fieldPathError,
    fieldPathTooLong,
} from './patterns';

// ── MongoDB ─────────────────────────────────────────────────────────

export const MONGO_READ_ONLY_MESSAGE =
    'Read-only source: only find, findOne, countDocuments, estimatedDocumentCount, distinct and aggregate are allowed';



/** Whether a parsed value has a key `$out` or `$merge` at any depth. */
export function hasWriteStage(value: unknown): boolean {
    if (Array.isArray(value)) return value.some(hasWriteStage);
    if (value === null || typeof value !== 'object') return false;
    return Object.entries(value as Record<string, unknown>).some(([key, v]) => key === '$out' || key === '$merge' || hasWriteStage(v));
}

/**
 * Operators that run JavaScript on the server (`$where`, `$function`, `$accumulator`). They can burn CPU
 * until `maxTimeMS`, and code a policy cannot read decides what they touch, so a source that only reads, or
 * that limits the objects or columns it shows, refuses them.
 */
export const MONGO_SERVER_SCRIPT_OPERATORS: readonly string[] = ['$where', '$function', '$accumulator'];

/** The first server-side JavaScript operator used as a key anywhere in a parsed value. */
export function findServerScript(value: unknown): string | undefined {
    if (Array.isArray(value)) {
        for (const item of value) {
            const found = findServerScript(item);
            if (found) return found;
        }
        return undefined;
    }
    if (value === null || typeof value !== 'object') return undefined;
    for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
        if (MONGO_SERVER_SCRIPT_OPERATORS.includes(key)) return key;
        const found = findServerScript(v);
        if (found) return found;
    }
    return undefined;
}

/** A parse error with the forms an argument may take (queries once relied on JavaScript there, such as `new Date()`). */
export function mongoParseMessage(error: string): string {
    return `${error}. Arguments are data, not code: use JSON, ObjectId("..."), ISODate("..."), NumberLong(...) or NumberDecimal("...")`;
}

export function mongoReadOnlyError(query: string): string | undefined {
    const parsed = parseMongoQuery(query);
    if ('error' in parsed) return parsed.error;
    if (parsed.kind === 'show') return undefined;
    if (!MONGO_READ_OPERATIONS.includes(parsed.operation)) return MONGO_READ_ONLY_MESSAGE;
    if (parsed.operation === 'aggregate' && hasWriteStage(parsed.args)) return 'Read-only source: $out and $merge are not allowed';
    const script = findServerScript(parsed.args);
    if (script) return `Read-only source: server-side JavaScript (${script}) is not allowed`;
    return undefined;
}

/** Why a Mongo text reaches outside the read: it writes a collection (`$out`, `$merge`) or runs server-side JavaScript. */
export function mongoOutsideError(query: string): string | undefined {
    const parsed = parseMongoQuery(query);
    if ('error' in parsed || parsed.kind === 'show') return undefined;
    if (parsed.operation === 'aggregate' && hasWriteStage(parsed.args)) return 'Read-only source: $out and $merge are not allowed';
    const script = findServerScript(parsed.args);
    return script ? `Read-only source: server-side JavaScript (${script}) is not allowed` : undefined;
}



/** The collection a stage value names: a string, or a document whose `key` is one (`db` is another database: refused). */
export function stageCollection(stage: string, value: unknown, key: string, out: string[], optional: boolean): string | undefined {
    if (typeof value === 'string') {
        out.push(value);
        return undefined;
    }
    if (!isPlainObject(value)) return `${stage} takes a collection name or a document`;
    if (value.db !== undefined) return `${stage} of another database is not allowed`;
    const name = value[key];
    if (name === undefined && optional) return undefined;
    if (typeof name !== 'string') return `${stage} needs a collection name as a string`;
    out.push(name);
    return undefined;
}

/** Walks a pipeline (an array of stages), collecting the collections its stages read or write; an error text for a shape it cannot read. */
export function pipelineCollections(pipeline: unknown, out: string[]): string | undefined {
    if (!Array.isArray(pipeline)) return 'A pipeline is an array of stages';
    for (const stage of pipeline) {
        if (!isPlainObject(stage)) return 'A pipeline stage is a document';
        const keys = Object.keys(stage);
        if (keys.length !== 1) return 'A pipeline stage has exactly one operator';
        const name = keys[0];
        const value = stage[name];
        let error: string | undefined;
        switch (name) {
            case '$lookup':
            case '$graphLookup': {
                if (!isPlainObject(value)) return `${name} takes a document`;
                if (value.from !== undefined) {
                    if (typeof value.from !== 'string') return `${name} needs 'from' as a string`;
                    out.push(value.from);
                } else if (name === '$graphLookup') {
                    return `${name} needs 'from'`;
                }
                if (value.pipeline !== undefined) error = pipelineCollections(value.pipeline, out);
                break;
            }
            case '$unionWith': {
                error = stageCollection(name, value, 'coll', out, true);
                if (!error && isPlainObject(value) && value.pipeline !== undefined) error = pipelineCollections(value.pipeline, out);
                break;
            }
            case '$merge':
                error = isPlainObject(value) && value.into !== undefined ? stageCollection(name, value.into, 'coll', out, false) : stageCollection(name, value, 'into', out, false);
                break;
            case '$out':
                error = stageCollection(name, value, 'coll', out, false);
                break;
            case '$facet': {
                if (!isPlainObject(value)) return `${name} takes a document of pipelines`;
                for (const branch of Object.values(value)) {
                    error = pipelineCollections(branch, out);
                    if (error) break;
                }
                break;
            }
            default:
                break;
        }
        if (error) return error;
    }
    return undefined;
}

/**
 * The collections a parsed Mongo query touches: its own, and for `aggregate` every collection a stage reads or
 * writes, found by walking the parsed pipeline (stages, `$lookup`/`$unionWith` pipelines and `$facet` branches at
 * any depth): `$lookup.from`, `$graphLookup.from`, `$unionWith` (a string or `.coll`), `$merge.into` (a string or
 * `.coll`) and `$out` (a string or `.coll`). Never read from the text, so a string that looks like a stage cannot
 * hide one. `{ error }` when a stage has a shape the policy cannot read, a `from` that is not a string, or names
 * another database (`db`).
 * @param query - The parsed query ({@link parseMongoQuery}).
 * @returns The collection names (the query's own first), or `{ error }`.
 */
export function mongoQueryCollections(query: MongoQuery): string[] | { error: string } {
    if (query.kind === 'show') return [];
    const collections = [query.collection];
    if (query.operation === 'aggregate') {
        const error = pipelineCollections(query.args[0], collections);
        if (error) return { error };
    }
    return collections;
}

/** The collections of a Mongo text, or an error text; undefined when the text is not a query the reader accepts. */
export function mongoObjectsOrError(query: string): string[] | { error: string } | undefined {
    const parsed = parseMongoQuery(query);
    return 'error' in parsed ? undefined : mongoQueryCollections(parsed);
}

/** Why a Mongo text is refused on a source with `allowedObjects`, `maskColumns` or `dropColumns`: server-side JavaScript. */
export function mongoRestrictedError(query: string): string | undefined {
    const parsed = parseMongoQuery(query);
    if ('error' in parsed || parsed.kind === 'show') return undefined;
    const script = findServerScript(parsed.args);
    return script ? `This source restricts objects or columns: server-side JavaScript (${script}) is not allowed` : undefined;
}

// ── Masked fields renamed (Mongo, Elasticsearch) ────────────────────



/** Operators that return the whole document, its fields under other names, or a field by a name built at run time, so a masked field leaves under a new key or by a name no text check can read. */
export const MONGO_RENAMING_OPERATORS = new Set(['$objectToArray', '$replaceRoot', '$replaceWith', '$getField', '$setField', '$unsetField']);
/** Variables that hold the whole document. */
export const MONGO_ROOT_VARIABLES = new Set(['ROOT', 'CURRENT']);
/** Document keys whose string value is a plain field name (no `$`). */
export const MONGO_FIELD_NAME_KEYS = new Set(['localField', 'foreignField', 'connectFromField', 'connectToField', 'field']);
/** Operators that take a field name as a plain string. */
export const MONGO_FIELD_NAME_OPERATORS = new Set(['$unset']);
/** Stages whose document keys name the fields they output or group by (a masked key there renames or reads it). */
export const MONGO_KEYED_STAGES = new Set(['$sort', '$group', '$project', '$addFields', '$set', '$bucket', '$bucketAuto', '$sortByCount', '$setWindowFields', '$fill', '$densify']);

/** `$field.path`, `$$ROOT.path`, `$$var.path` as the field path it reads; `{ root: true }` for the bare whole-document variables; undefined for a string that is no path. */
export function mongoPathOf(text: string): string | { root: true } | undefined {
    if (!text.startsWith('$')) return undefined;
    if (!text.startsWith('$$')) return text.slice(1);
    const dot = text.indexOf('.');
    const variable = text.slice(2, dot < 0 ? undefined : dot);
    if (MONGO_ROOT_VARIABLES.has(variable)) return dot < 0 ? { root: true } : text.slice(dot + 1);
    return dot < 0 ? undefined : text.slice(dot + 1);
}

/** Walks a parsed Mongo value for strings that read a masked field (`'$email'`, `'$$ROOT'`, a plain field name where one is expected) and for the renaming operators. */
export function mongoFieldWalk(value: unknown, patterns: PatternSet, depth: number, plainName = false): string | undefined {
    if (depth > MAX_MASK_WALK_DEPTH) return maskedRefusal('a query nested this deeply');
    if (typeof value === 'string') {
        if (plainName) {
            return fieldPathError(value.replace(/^\$/, ''), patterns);
        }
        const path = mongoPathOf(value);
        if (path === undefined) return undefined;
        if (typeof path !== 'string') return maskedRefusal(`${value} (it holds every field)`);
        return fieldPathError(path, patterns);
    }
    if (Array.isArray(value)) {
        for (const item of value) {
            const error = mongoFieldWalk(item, patterns, depth + 1, plainName);
            if (error) return error;
        }
        return undefined;
    }
    if (value === null || typeof value !== 'object') return undefined;
    for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
        if (MONGO_RENAMING_OPERATORS.has(key)) return maskedRefusal(key);
        // `{$literal: '$email'}` is the text, not the field
        if (key === '$literal') continue;
        const error = mongoFieldWalk(v, patterns, depth + 1, (typeof v === 'string' || Array.isArray(v)) && (MONGO_FIELD_NAME_KEYS.has(key) || MONGO_FIELD_NAME_OPERATORS.has(key)));
        if (error) return error;
    }
    return undefined;
}

/** A key of a stage document that names a masked field (`{$group: {_id: null, email: {...}}}`), at any depth, keys that are operators left out. */
export function mongoMaskedKey(value: unknown, patterns: PatternSet, depth: number, plainPick: boolean): string | undefined {
    if (depth > MAX_MASK_WALK_DEPTH) return maskedRefusal('a query nested this deeply');
    if (Array.isArray(value)) {
        for (const item of value) {
            const error = mongoMaskedKey(item, patterns, depth + 1, false);
            if (error) return error;
        }
        return undefined;
    }
    if (value === null || typeof value !== 'object') return undefined;
    for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
        if (!key.startsWith('$')) {
            // `$project: {email: 1}` only keeps the field under its own name: masked in the result like `SELECT email`
            const pick = plainPick && (typeof v === 'number' || typeof v === 'boolean');
            const refused = fieldPathError(key, patterns);
            if (refused && !(pick && !fieldPathTooLong(key))) return refused;
        }
        const error = mongoMaskedKey(v, patterns, depth + 1, false);
        if (error) return error;
    }
    return undefined;
}

/** The stages of a pipeline, and of the pipelines inside `$facet`, `$lookup` and `$unionWith`: each checked for keys that name a masked field. */
export function mongoPipelineMask(pipeline: unknown, patterns: PatternSet, depth: number): string | undefined {
    if (depth > MAX_MASK_WALK_DEPTH) return maskedRefusal('a query nested this deeply');
    if (!Array.isArray(pipeline)) return undefined;
    for (const stage of pipeline) {
        if (!isPlainObject(stage)) continue;
        for (const [name, v] of Object.entries(stage)) {
            if (MONGO_KEYED_STAGES.has(name)) {
                const error = mongoMaskedKey(v, patterns, depth + 1, name === '$project');
                if (error) return error;
            } else if (name === '$facet' && isPlainObject(v)) {
                for (const branch of Object.values(v)) {
                    const error = mongoPipelineMask(branch, patterns, depth + 1);
                    if (error) return error;
                }
            } else if ((name === '$lookup' || name === '$unionWith') && isPlainObject(v)) {
                const error = mongoPipelineMask(v.pipeline, patterns, depth + 1);
                if (error) return error;
            }
        }
    }
    return undefined;
}

/**
 * Why a Mongo text is refused on a source with `maskColumns` or `dropColumns`: it reads a masked field under another
 * name than its own, which the mask by result key would not see. Read from the parsed query: `distinct` of a masked
 * field; a string `$path`, `$$ROOT.path` or a plain field name (`localField`, `$getField`) that is or goes through a masked
 * field; `$$ROOT`, `$$CURRENT`, `$objectToArray`, `$replaceRoot`, `$replaceWith`, which carry every field under a new
 * name, and `$getField`, `$setField`, `$unsetField`, which take a field by a name that can be built at run time; a key naming a masked field in `$group`, `$project`, `$addFields`, `$set`, `$bucket`, `$bucketAuto`,
 * `$sortByCount`, `$sort`, `$setWindowFields`, `$fill` and `$densify`, and a masked field in `.sort()` (also inside `$facet`, `$lookup` and `$unionWith` pipelines). Keys in a filter
 * (`find({email: 'a'})`) and a plain `{email: 1}` pick in `$project` or a find projection are left alone.
 */
export function mongoMaskError(options: DataExplorerProviderOptions, query: string): string | undefined {
    const patterns = columnPatterns(options).all;
    if (!patterns.size) return undefined;
    const parsed = parseMongoQuery(query);
    // A text the reader cannot read is no query the policy can check
    if ('error' in parsed) return maskedRefusal(`a query that cannot be read (${parsed.error})`);
    if (parsed.kind === 'show') return undefined;
    if (parsed.operation === 'distinct') {
        const field = parsed.args[0];
        if (typeof field !== 'string') return maskedRefusal('distinct of anything but a field name');
        const refused = fieldPathError(field, patterns);
        if (refused) return refused;
    }
    // Ordering by a masked field tells its order (`ORDER BY email` is refused for SQL too)
    for (const key of Object.keys(parsed.sort ?? {})) {
        const refused = fieldPathError(key, patterns);
        if (refused) return refused;
    }
    const error = mongoFieldWalk(parsed.args, patterns, 0);
    if (error) return error;
    return parsed.operation === 'aggregate' ? mongoPipelineMask(parsed.args[0], patterns, 0) : undefined;
}

export const MONGO_ESTIMATED_OPERATIONS = new Set(['updateOne', 'updateMany', 'deleteOne', 'deleteMany']);
export const PLAIN_COLLECTION_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function mongoWriteEstimate(statement: string): DataExplorerWriteEstimate | undefined {
    const parsed = parseMongoQuery(statement);
    if ('error' in parsed || parsed.kind !== 'call' || !MONGO_ESTIMATED_OPERATIONS.has(parsed.operation)) return undefined;
    const filter = parsed.args[0] ?? {};
    if (filter === null || typeof filter !== 'object' || Array.isArray(filter)) return undefined;
    // An update that inserts when nothing matches touches a document the count does not show
    const options = parsed.args[2];
    if (parsed.operation.startsWith('update') && isPlainObject(options) && options.upsert === true) return undefined;
    const collection = PLAIN_COLLECTION_NAME.test(parsed.collection) ? `db.${parsed.collection}` : `db.getCollection('${parsed.collection}')`;
    return { object: parsed.collection, countQuery: `${collection}.countDocuments(${JSON.stringify(filter)})` };
}
