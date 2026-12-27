import {
    DataExplorerProviderOptions,
} from '@qodalis/cli-server-abstractions';
import {
    MAX_MASK_WALK_DEPTH,
    decodeJsonEscapes,
    isPlainObject,
    maskedColumnMessage,
    maskedRefusal,
} from './limits';
import {
    PatternSet,
    columnPatterns,
    fieldMaskHit,
    fieldPathError,
    hasWildcard,
} from './patterns';

/** The Elasticsearch endpoints that return values of fields as text or by their own query language, which the mask of result keys does not read. */
export const ES_MASK_REFUSED_SEGMENTS = new Set(['_sql', '_xpack', '_eql', '_esql', '_terms_enum', '_termvectors', '_mtermvectors', '_graph']);
/** Body keys whose whole value is refused on a source with masks: new fields built by scripts. */
export const ES_SCRIPT_KEYS = new Set(['script_fields', 'runtime_mappings']);
/**
 * Body keys holding a field name or a list of them (strings, or documents with a `field`): `field` (aggregations,
 * `collapse`, `exists`), `fields`, `docvalue_fields`, `stored_fields` and `default_field`.
 */
export const ES_FIELD_LIST_KEYS = new Set(['field', 'fields', 'docvalue_fields', 'stored_fields', 'default_field']);
/** The `_source` filter: its names are exact or masked in the result by key, so only a wildcard is refused there. */
export const ES_SOURCE_FILTER_KEYS = new Set(['_source', 'includes', 'excludes']);
/** URL parameters that name fields, as a comma separated list (`sort` items may end in `:asc` or `:desc`, in any case). */
export const ES_FIELD_PARAMETERS = new Set(['sort', 'docvalue_fields', 'stored_fields', 'fields']);
/** URL parameters of the `_source` filter. */
export const ES_SOURCE_PARAMETERS = new Set(['_source', '_source_includes', '_source_excludes', '_source_include', '_source_exclude']);
/** URL parameters that name the default field of a query string `q`. */
export const ES_DEFAULT_FIELD_PARAMETERS = new Set(['df', 'default_field']);

/** Whether a body key holds script code: `script`, `source`, `inline` and every `*_script`. */
export const esScriptKey = (key: string): boolean => key === 'script' || key === 'source' || key === 'inline' || key.endsWith('_script');

/** The first name in a script's text (identifiers and dotted names, also inside quotes) that is a masked field. */
export function scriptMaskHit(text: string, patterns: PatternSet): string | undefined {
    for (const word of text.match(/[A-Za-z_][\w.\-]*/g) ?? []) {
        const hit = fieldMaskHit(word, patterns);
        if (hit) return hit;
    }
    return undefined;
}

/**
 * Why a field name written in a request is refused on a source with masks or drops: it holds a wildcard (the request
 * must name fields exactly, so the name can be checked exactly: `fields: ["c*"]` covers `contact.email` without
 * saying so), or it is (or goes through) a masked field, or it is longer than the policy reads.
 */
export function esFieldError(field: string, patterns: PatternSet): string | undefined {
    if (hasWildcard(field)) return maskedRefusal('a wildcard field name (name the fields exactly)');
    return fieldPathError(field, patterns);
}

/** Walks a parsed Elasticsearch body for a masked field named in a place that returns its values under another key. */
export function esMaskWalk(value: unknown, key: string | undefined, patterns: PatternSet, depth: number, inAggs: boolean, inScript: boolean): string | undefined {
    if (depth > MAX_MASK_WALK_DEPTH) return maskedRefusal('a request nested this deeply');
    if (typeof value === 'string') {
        if (inScript) {
            const hit = scriptMaskHit(value, patterns);
            return hit ? maskedColumnMessage(hit) : maskedRefusal('a script (it can build a field name)');
        }
        if (key !== undefined && (ES_FIELD_LIST_KEYS.has(key) || key === 'sort')) return esFieldError(value.replace(/^[+-]/, ''), patterns);
        if (key !== undefined && ES_SOURCE_FILTER_KEYS.has(key) && hasWildcard(value)) return maskedRefusal('a wildcard field name (name the fields exactly)');
        return undefined;
    }
    if (Array.isArray(value)) {
        for (const item of value) {
            const error = esMaskWalk(item, key, patterns, depth + 1, inAggs, inScript);
            if (error) return error;
        }
        return undefined;
    }
    if (value === null || typeof value !== 'object') return undefined;
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        if (ES_SCRIPT_KEYS.has(k)) return maskedRefusal(k);
        // A key under `sort` is a field name (exact); under an aggregation any key may be one
        if ((key === 'sort' || inAggs) && !k.startsWith('_')) {
            const error = key === 'sort' ? esFieldError(k, patterns) : fieldPathError(k, patterns);
            if (error) return error;
        }
        // highlight: { fields: { email: {} } } (or a list of such documents)
        if (k === 'highlight' && isPlainObject(v)) {
            const documents = Array.isArray(v.fields) ? v.fields : [v.fields];
            for (const document of documents) {
                for (const name of isPlainObject(document) ? Object.keys(document) : []) {
                    const error = esFieldError(name, patterns);
                    if (error) return error;
                }
            }
        }
        const error = esMaskWalk(v, k, patterns, depth + 1, inAggs || k === 'aggs' || k === 'aggregations', inScript || esScriptKey(k));
        if (error) return error;
    }
    return undefined;
}

/** The JSON documents of an Elasticsearch body (one, or one per line for `_msearch`); undefined when a line is not JSON. */
export function esBodyDocuments(body: string): unknown[] | undefined {
    try {
        return [JSON.parse(body)];
    } catch {
        // newline-delimited
    }
    const documents: unknown[] = [];
    try {
        for (const line of body.split('\n')) if (line.trim()) documents.push(JSON.parse(line));
    } catch {
        return undefined;
    }
    return documents;
}

/**
 * Why an Elasticsearch request is refused on a source with `maskColumns` or `dropColumns`: it names a masked field
 * where its values come back under another key, or in a language the mask does not read. Read from the parsed JSON
 * body (a body that is not valid JSON is refused): the string value of a `field` key (aggregations, `collapse`) and
 * `fields`, `docvalue_fields`, `stored_fields`, `sort` (also as URL parameters), a key under `highlight` or
 * `aggs`/`aggregations`, every `script_fields` and `runtime_mappings`, and any `script` or `source` text (a script can
 * build the name of a field: `doc['em' + 'ail']`); the SQL, EQL and terms endpoints (`_sql`, `_eql`, `_terms_enum`,
 * `_termvectors`, ...).
 */
export function esMaskError(options: DataExplorerProviderOptions, query: string): string | undefined {
    const patterns = columnPatterns(options).all;
    if (!patterns.size) return undefined;
    const line = esRequestLine(query);
    if (line.undecodable) return maskedRefusal('an encoded path');
    const segment = line.path.split('/').find((s) => ES_MASK_REFUSED_SEGMENTS.has(s.toLowerCase()));
    if (segment) return maskedRefusal(segment);
    let queryString: string | undefined;
    let defaultField = false;
    for (const [name, text] of line.parameters) {
        if (name === 'source') {
            const error = esBodyError(text, patterns);
            if (error) return error;
        } else if (ES_FIELD_PARAMETERS.has(name)) {
            for (const item of text.split(',')) {
                const error = esParameterFieldError(item, name === 'sort', patterns);
                if (error) return error;
            }
        } else if (ES_SOURCE_PARAMETERS.has(name)) {
            if (text.split(',').some(hasWildcard)) return maskedRefusal('a wildcard field name (name the fields exactly)');
        } else if (name === 'q') {
            queryString = text;
        } else if (ES_DEFAULT_FIELD_PARAMETERS.has(name)) {
            const error = esFieldError(text, patterns);
            // The default field decides which field a bare `q` searches: a masked one refuses every `q`
            if (error) defaultField = true;
        }
    }
    if (queryString !== undefined) {
        const error = defaultField ? maskedRefusal('a query string `q` with a masked or wildcard default field (df)') : esQueryStringError(queryString, patterns);
        if (error) return error;
    }
    const body = query.trim().split('\n').slice(1).join('\n').trim();
    return body ? esBodyError(body, patterns) : undefined;
}

/**
 * Why one item of a field list parameter is refused: a sign (`-email`) and, for `sort`, a direction (`email:asc`, in any
 * case: Elasticsearch takes `:ASC` and `:Desc` too) are not part of the field name.
 */
export function esParameterFieldError(item: string, sort: boolean, patterns: PatternSet): string | undefined {
    // `+email` arrives as ` email` (a `+` in a URL is a space)
    const unsigned = item.trim().replace(/^[+-]/, '').trim();
    const field = sort ? unsigned.replace(/:[A-Za-z]*$/, '') : unsigned;
    return esFieldError(field, patterns) ?? (field === unsigned ? undefined : esFieldError(unsigned, patterns));
}

/**
 * Why a query string `q` is refused on a source with masks: it names a masked field (`email:foo`, `_exists_:email`,
 * `contact.email:x`) or writes a wildcard where a field goes (`em*:foo`). Read word by word in one pass: a word followed
 * by a colon is a field; `_exists_` and `_missing_` take the next word as one.
 */
export function esQueryStringError(text: string, patterns: PatternSet): string | undefined {
    const word = /[A-Za-z0-9_.@*?\-]+/g;
    let previousIsExists = false;
    for (let m = word.exec(text); m; m = word.exec(text)) {
        let j = m.index + m[0].length;
        while (j < text.length && /\s/.test(text[j])) j++;
        const field = text[j] === ':';
        if (field || previousIsExists) {
            const error = esFieldError(m[0], patterns);
            if (error) return error;
        }
        previousIsExists = field && (m[0] === '_exists_' || m[0] === '_missing_');
    }
    return undefined;
}

export function esBodyError(body: string, patterns: PatternSet): string | undefined {
    const documents = esBodyDocuments(body);
    if (!documents) return maskedRefusal('a body that is not JSON');
    for (const document of documents) {
        const error = esMaskWalk(document, undefined, patterns, 0, false, false);
        if (error) return error;
    }
    return undefined;
}

// ── Elasticsearch ───────────────────────────────────────────────────

/** POST endpoints that only read, after the index names. */
export const ES_READ_POST = /^(.*)\/(_search|_count|_msearch|_mget|_field_caps|_validate\/query)$/;

/** Percent-decodes a text again and again (at most 3 times); undefined when it still holds a `%` after that, or is no valid encoding. */
export function decodeRepeatedly(text: string): string | undefined {
    let current = text;
    for (let n = 0; n < 3 && current.includes('%'); n++) {
        try {
            current = decodeURIComponent(current);
        } catch {
            return undefined;
        }
    }
    return current.includes('%') ? undefined : current;
}

/** The URL parameters of a request line, decoded as written (a parameter that does not decode is kept as it is). */
export function esParameters(rawQuery: string): [string, string][] {
    const decode = (text: string): string => {
        try {
            return decodeURIComponent(text.replace(/\+/g, ' '));
        } catch {
            return text;
        }
    };
    return rawQuery
        .split('&')
        .filter(Boolean)
        .slice(0, 256)
        .map((pair): [string, string] => {
            const eq = pair.indexOf('=');
            return eq < 0 ? [decode(pair), ''] : [decode(pair.slice(0, eq)), decode(pair.slice(eq + 1))];
        });
}

/**
 * The verb, the path with each segment's percent-encoding decoded (Elasticsearch decodes the path: `/orders%2Csecret/_search`
 * searches two indices, `/logs/%5Fdoc/x` indexes a document) and the URL parameters. The path is cut at `?` or `#` (the
 * HTTP client drops the fragment). `undecodable` when a segment still holds a `%` after 3 rounds, is not a valid
 * encoding, or holds a `/` or `\` once decoded (an encoded slash would change the segments).
 */
export function esRequestLine(query: string): { verb: string; path: string; undecodable: boolean; parameters: [string, string][] } {
    const first = query.trim().split('\n')[0].trim();
    const m = /^(GET|POST|PUT|DELETE|HEAD|PATCH)\s+(\S+)/i.exec(first);
    const verb = m ? m[1].toUpperCase() : 'GET';
    const raw = m ? m[2] : first;
    const full = raw.startsWith('/') ? raw : `/${raw}`;
    const hash = full.indexOf('#');
    const noFragment = hash < 0 ? full : full.slice(0, hash);
    const mark = noFragment.indexOf('?');
    const rawPath = mark < 0 ? noFragment : noFragment.slice(0, mark);
    // A leading and a trailing slash are no segment; an empty one (`//`), `.` and `..` (also written `%2e%2e`) are refused
    const parts = rawPath.split('/');
    if (parts[0] === '') parts.shift();
    if (parts.length && parts[parts.length - 1] === '') parts.pop();
    const segments = parts.map((segment) => decodeRepeatedly(segment));
    const undecodable = segments.some((segment) => segment === undefined || /[\\/]/.test(segment) || segment === '' || segment === '.' || segment === '..');
    return {
        verb,
        path: undecodable ? rawPath : `/${segments.join('/')}`,
        undecodable,
        parameters: mark < 0 ? [] : esParameters(noFragment.slice(mark + 1)),
    };
}

export function esReadOnlyError(query: string): string | undefined {
    const { verb, path, undecodable } = esRequestLine(query);
    if (undecodable) return `Read-only source: ${verb} ${path} is not allowed (the path holds an encoding that cannot be read)`;
    if (verb === 'GET' || verb === 'HEAD') return undefined;
    const m = ES_READ_POST.exec(path);
    // Only index names before the endpoint: `/logs/_doc/_search` indexes a document
    if (verb === 'POST' && m && m[1].split('/').filter(Boolean).every((s) => !s.startsWith('_') || s === '_all')) return undefined;
    return `Read-only source: ${verb} ${path} is not allowed`;
}

/**
 * The indices a request names: the first path segment, percent-decoded and split at `,`, each part matched as it
 * stands (so `orders*` is covered by an allowed `orders*` and `*`, `_all`, `<logs-{now/d}>`, `-secret` and an empty
 * part, which no allowed pattern covers literally, are refused). Undefined (refused) for a request that names no
 * index (a cluster-wide `/_search`), an index with a `/` or `\` after decoding, an undecodable path, or a body that
 * names indices itself.
 */
export function esObjects(query: string): string[] | undefined {
    const { path, undecodable } = esRequestLine(query);
    if (undecodable) return undefined;
    const first = path.split('/').filter(Boolean)[0];
    if (!first || first.startsWith('_')) return undefined;
    // `_msearch` headers, `_mget` docs and terms lookups name indices in the body
    const body = decodeJsonEscapes(query.trim().split('\n').slice(1).join('\n'));
    if (/"_?index"\s*:/.test(body)) return undefined;
    const parts = first.split(',');
    // `cluster:index` (cross-cluster search) and `index::failures` name an index of another cluster or its failure store: no pattern covers them
    return parts.some((p) => p === '' || /[\\/:]/.test(p)) ? undefined : parts;
}
