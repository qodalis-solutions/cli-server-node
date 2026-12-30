import { DataExplorerFacade, DataExplorerExecutor, DataExplorerRegistry, EXPORT_DEFAULT_ROWS, EXPORT_MAX_ROWS, DATA_EXPLORER_EXPORT_FORMATS, isReadOnly, outsideAccessError, queryParseError, readOnlyError, splitSqlStatements, statementKind } from '@qodalis/server-plugin-data-explorer';
import { DataExplorerLanguage } from '@qodalis/server-abstractions';
import type { DataAnswer, DataCall, DataExplorerSavedQueryStore, SavedQueryAuditEntry } from '@qodalis/server-plugin-data-explorer';
import { DataExplorerCaller } from '@qodalis/server-abstractions';
import { QdServerPermissions as P } from '../../auth/qd-server-auth';
import { renderRows } from '../mcp-render';
import { McpPropertySchema, McpTool, McpToolCallContext, McpToolProvider, McpToolResult, QdToolClass, mcpJson, mcpObjectSchema } from '../mcp-types';

/** Rows an export tool returns as text unless the call asks for fewer or more (the source's own `exportMaxRows` still applies). */
export const MCP_EXPORT_DEFAULT_ROWS = EXPORT_DEFAULT_ROWS;
/** The most rows one export call may return as text. */
export const MCP_EXPORT_MAX_ROWS = EXPORT_MAX_ROWS;

const READ_ONLY = { readOnlyHint: true } as const;
const DESTRUCTIVE = { destructiveHint: true } as const;
const SAVED_SCOPES = ['mine', 'shared', 'all'] as const;

/** A tool error: the message as text and `{ error, errorCode?, ... }` as structured content. */
function failed(answer: DataAnswer): McpToolResult {
    return { text: answer.error ?? 'The operation failed', structured: answer.data, isError: true };
}

/** The answer of an operation as a tool result: its JSON as text (or `text` of it), or its failure. */
function json(answer: DataAnswer, text?: (data: Record<string, any>) => string): McpToolResult {
    if (!answer.ok) return failed(answer);
    return mcpJson(answer.data, text ? text(answer.data) : JSON.stringify(answer.data, null, 2));
}

/** What a person is told when a statement that changes data was not run. */
function confirmationText(answer: DataAnswer): string {
    const lines = ['NOT EXECUTED: this request changes data. Show it to the person, and run it only if they agree, by calling this tool again with the same arguments and "confirmationToken": "' + (answer.confirmation?.token ?? '') + '" (single use, valid for 5 minutes).'];
    for (const item of answer.confirmation?.statements ?? []) {
        const parts = [item.statement.trim()];
        if (item.object) parts.push(`object: ${item.object}`);
        if (item.estimatedRows !== undefined) parts.push(`about ${item.estimatedRows} rows`);
        lines.push(`- ${parts.filter(Boolean).join(' | ')}`);
    }
    return lines.join('\n');
}

/** The tool result of a query: the table as text, the confirmation to ask, or its failure. */
function queryResult(answer: DataAnswer): McpToolResult {
    const result = answer.result;
    if (!result) return failed(answer);
    if (result.errorCode === 'confirmation_required') return { text: confirmationText(answer), structured: answer.data, isError: false };
    if (!result.success) return { text: result.error ?? 'Query failed', structured: answer.data, isError: true };
    const table = renderRows(result.columns, result.rows as unknown[]);
    const footer = `(${result.rowCount} row${result.rowCount === 1 ? '' : 's'}${result.truncated ? ', truncated' : ''})`;
    return { text: table ? `${table}\n${footer}` : footer, structured: answer.data, isError: false };
}

/** What `data_saved_*` needs from the server: the store (read on every call) and where audit entries go. */
export interface DataExplorerMcpSavedQueries {
    store: () => DataExplorerSavedQueryStore | undefined;
    audit?: () => ((entry: SavedQueryAuditEntry) => Promise<void>) | undefined;
}

const sourceProp: McpPropertySchema = { type: 'string', description: 'Name of the data source, as data_sources lists it.' };
const objectProp: McpPropertySchema = { type: 'string', description: 'Name of the object (table, view, collection, key or index) exactly as data_objects lists it.' };
const parametersProp: McpPropertySchema = {
    type: 'object',
    description: 'Values for the named parameters of the query: @name in a SQL query, by name (a list value fills IN (@ids)). Leave out when the query has none.',
};
const parameterTypesProp: McpPropertySchema = {
    type: 'object',
    description:
        'The type of a parameter by name, for an exact number: "integer", "decimal" or "number" (also "text", "boolean", "date", "datetime", "null", "json"). ' +
        'Send a number a double cannot hold (an integer beyond 2^53, a decimal with more than 15 significant digits) as a string and name its type here, so it is bound exactly. Leave out when not needed.',
};
const requestIdProp: McpPropertySchema = {
    type: 'string',
    description: 'A name you choose (at most 128 characters) for this run so data_cancel can stop it while it runs. One caller cannot run two requests with the same id at once.',
};
const confirmationTokenProp: McpPropertySchema = {
    type: 'string',
    description:
        'The confirmationToken of the answer that listed what this exact source, query and parameters would change, sent only after the person has seen it and agreed. Single use, valid for 5 minutes, bound to you. Without a valid token a statement that changes data is not run: the answer lists the statements and a fresh token.',
};
const confirmedProp: McpPropertySchema = {
    type: 'boolean',
    description: 'Deprecated and ignored: a statement that changes data runs only with confirmationToken.',
};
const statementProp: McpPropertySchema = {
    type: ['integer', 'string'],
    description: 'For a script of several statements: the number of the one to run (from 0), or "all" (the default). Leave out for a single query.',
};
const savedIdProp: McpPropertySchema = { type: 'string', description: 'Id of the saved query, as data_saved_list shows it.' };
const savedFields: Record<string, McpPropertySchema> = {
    name: { type: 'string', description: 'Name of the saved query, 1 to 120 characters.' },
    description: { type: 'string', description: 'What the query is for (optional, at most 500 characters).' },
    source: { type: ['string', 'null'], description: 'The source the query runs on, or null for a query any source of the language may run (then give language).' },
    language: { type: 'string', description: 'Language of the query (sql, json, redis, elasticsearch); needed only when source is null.' },
    query: { type: 'string', description: 'The query text, in the language of the source.' },
    parameters: { type: 'object', description: "Default values of the query's named parameters." },
    shared: { type: 'boolean', description: 'Share the query with everyone who may use its source. Needs the data:manage permission. Default false (private).' },
};
const QUERY_TOOL_NOTE =
    " The source's read-only rule, allowed objects, masked columns, row cap and rate limit apply. A statement that changes data is not run on the first call: the answer says what it would change and gives a confirmationToken; after the person agrees, call again with the same arguments and that confirmationToken (single use, valid for 5 minutes).";
/**
 * The `data_*` tools: every operation of the data explorer API (`/api/qd/data-explorer`) as a tool, over the same
 * registry, executor and saved query service, as the same caller, so the source's permissions, rate limit, allowed
 * objects, masked columns, read-only rules and audit entries apply unchanged. Each tool needs `data:query` (an API
 * token's scopes decide who sees the tools); what the routes ask of a caller on top of it (`data:manage` for shared
 * saved queries and for the `grants` and `roles` of `data_access`, a source's `exportPermissions`) is asked here too.
 *
 * - Reads: `data_sources`, `data_schema`, `data_objects`, `data_describe`, `data_browse`, `data_count`, `data_explain`,
 *   `data_relations`, `data_access`.
 * - `data_query` runs a query or a script; a statement that changes data never runs without the `confirmationToken` of its first answer (the
 *   first call answers with what it would change and runs nothing).
 * - `data_cancel` stops a run by its `requestId`; `data_export` returns rows as CSV, JSON or NDJSON text.
 * - `data_saved_list`, `data_saved_get`, `data_saved_create`, `data_saved_update`, `data_saved_delete` and
 *   `data_saved_run`, only when the server keeps saved queries.
 *
 * Answers are the REST answers as structured JSON (a big integer stays a string). A failure is a tool error whose
 * text is the message and whose structured content has `error` and, when the failure has one, `errorCode`. A client
 * that goes away aborts the call. The definitions (names, descriptions, input schemas, annotations) are pinned by the
 * shared file `mcp-data-tools.json`, which the Python and .NET servers are held to as well.
 */

/** The words of one SQL statement outside comments, strings, quoted names and parentheses (what is left decides what the statement is), upper case. */
function topLevelWords(sql: string): string {
    let text = sql.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/--[^\n]*/g, ' ').replace(/'(?:[^']|'')*'|"(?:[^"]|"")*"|`[^`]*`|\[[^\]]*\]/g, ' ');
    // Parenthesised parts (subqueries, lists) are not the statement: a WHERE in one does not count as the statement's own
    for (let before = ''; before !== text; ) {
        before = text;
        text = text.replace(/\([^()]*\)/g, ' ');
    }
    return ` ${text.replace(/[^A-Za-z0-9_]+/g, ' ').toUpperCase()} `;
}

/** One SQL statement that drops or truncates, alters with a DROP clause, or deletes or updates with no condition of its own. */
function cannotBeUndone(statement: string): boolean {
    const words = topLevelWords(statement);
    const first = words.trim().split(' ')[0];
    if (first === 'DROP' || first === 'TRUNCATE') return true;
    if (first === 'ALTER') return words.includes(' DROP ');
    if ((first === 'DELETE' || first === 'UPDATE') && !words.includes(' WHERE ')) return true;
    return false;
}

export class DataExplorerMcpToolProvider implements McpToolProvider {
    readonly name = 'data-explorer';
    /** The operations: the same functions the `data` server command calls. */
    readonly facade: DataExplorerFacade;

    constructor(
        private readonly registry: DataExplorerRegistry,
        executor: DataExplorerExecutor,
        /** Who makes a call (the source's permissions, rate limit and audit apply to it). */
        private readonly caller: (context: McpToolCallContext) => DataExplorerCaller | undefined = () => undefined,
        /** The saved queries the server keeps; without it the `data_saved_*` tools are not offered. */
        private readonly savedQueries?: DataExplorerMcpSavedQueries,
    ) {
        this.facade = new DataExplorerFacade({ registry: () => registry, executor: () => executor, savedQueries });
    }

    private callOf(context: McpToolCallContext): DataCall {
        return { caller: this.caller(context), signal: context.signal };
    }

    /**
     * The class of running `query` on `source`, from the statement (spec 5.1):
     * - `read` when the source itself only reads (it refuses a write whatever the text), or the data explorer's read-only guard says the text only reads;
     * - `change` for one statement that inserts, updates, deletes or changes the schema;
     * - `destructive` for anything that cannot be told apart from the worst: no source or text, an unknown source, several statements (a script),
     *   a text the policy cannot read, a routine call (`exec`, `call`) and every other write (a Mongo or Redis command that is no insert or update).
     * It never answers `read` for a statement it could not check.
     */
    classifyStatement(source: unknown, query: unknown): QdToolClass {
        if (typeof source !== 'string' || typeof query !== 'string' || query.trim() === '') return 'destructive';
        const entry = this.registry.get(source);
        if (!entry) return 'destructive';
        const options = entry.options;
        if (isReadOnly(options)) return 'read';
        const language = options.language;
        const refusal = entry.provider.readOnlyQueries ? outsideAccessError(language, query, options.dialect) : readOnlyError(language, query, options.dialect);
        if (!refusal && !queryParseError(language, query)) return 'read';
        // A script: one of its statements may be a write whatever the others are
        if (language === DataExplorerLanguage.Sql && splitSqlStatements(query, options.dialect).length !== 1) return 'destructive';
        switch (statementKind(language, query, options.dialect)) {
            case 'insert':
            case 'update':
            case 'delete':
            case 'ddl':
                // What cannot be undone is destructive: drop, truncate, alter ... drop, and delete or update with no condition
                return language === DataExplorerLanguage.Sql && cannotBeUndone(query) ? 'destructive' : 'change';
            case 'read':
                // A read the guard refuses (it reaches outside the database): not a read
                return 'change';
            default:
                return 'destructive';
        }
    }

    // ── The tools ───────────────────────────────────────────────────

    getTools(): McpTool[] {
        const { facade } = this;
        const callOf = (context: McpToolCallContext) => this.callOf(context);

        const tools: McpTool[] = [
            {
                name: 'data_sources',
                description:
                    'List the data sources you may use: name, language, kind (relational, document, keyvalue, search), the terms the source uses (table, row, ...), what it can do (capabilities: browse, count, explain, export, relations, access, savedQueries, cancel), its row cap, whether it is read-only and whether you may export from it. Start here.',
                inputSchema: mcpObjectSchema(),
                requiredPermissions: [P.DataQuery],
                annotations: { ...READ_ONLY },
                call: async (_args, context) => json(await facade.sources(callOf(context)), (data) => (data.sources as { name: string; language: string; description?: string }[]).map((s) => `${s.name} (${s.language})${s.description ? ` - ${s.description}` : ''}`).join('\n')),
            },
            {
                name: 'data_schema',
                description: 'Schema (tables or collections and their columns) of a data source, as far as the source allows it.',
                inputSchema: mcpObjectSchema({ source: sourceProp }, ['source']),
                requiredPermissions: [P.DataQuery],
                annotations: { ...READ_ONLY },
                call: async (args, context) => json(await facade.schema(args, callOf(context))),
            },
            {
                name: 'data_query',
                description: 'Run a query or a script against a data source and return its rows (several result sets for a script).' + QUERY_TOOL_NOTE,
                inputSchema: mcpObjectSchema(
                    {
                        source: sourceProp,
                        query: { type: 'string', description: "The query in the source's language (SQL, a MongoDB JSON command, a Redis command, an Elasticsearch request)." },
                        parameters: parametersProp,
                        parameterTypes: parameterTypesProp,
                        statement: statementProp,
                        requestId: requestIdProp,
                        confirmationToken: confirmationTokenProp,
                        confirmed: confirmedProp,
                    },
                    ['source', 'query'],
                ),
                requiredPermissions: [P.DataQuery],
                annotations: { ...DESTRUCTIVE },
                // The class follows the statement; the annotation stays the worst case for clients that read only that
                classify: (args) => this.classifyStatement(args.source, args.query),
                call: async (args, context) => queryResult(await facade.execute(args, callOf(context))),
            },
            {
                name: 'data_objects',
                description:
                    'List the objects of a data source: tables and views (SQL), collections (MongoDB), keys (Redis) or indices (Elasticsearch). ' +
                    'Filtered by the source\'s allowed objects. Use "page" and "size" (SQL, MongoDB) or "cursor" (Redis, Elasticsearch: pass the nextCursor of the previous answer).',
                inputSchema: mcpObjectSchema(
                    {
                        source: sourceProp,
                        namespace: { type: 'string', description: 'Only objects of this schema or database (SQL: the schema name).' },
                        q: { type: 'string', description: 'Only objects whose name contains this text (case-insensitive).' },
                        page: { type: 'integer', description: 'Page number, starting at 1 (sources that page by number; default 1).' },
                        size: { type: 'integer', description: 'Objects per page, from 1 to 100.' },
                        cursor: { type: 'string', description: 'Continue after this cursor: the nextCursor of the previous answer (sources that page by cursor).' },
                    },
                    ['source'],
                ),
                requiredPermissions: [P.DataQuery],
                annotations: { ...READ_ONLY },
                call: async (args, context) => json(await facade.objects(args, callOf(context))),
            },
            {
                name: 'data_describe',
                description:
                    'Describe one object of a data source: its fields (name, type, key, nullable, default), indexes, references, properties and a sample of rows. ' +
                    'Supported by sources that can list their objects (SQL, MongoDB, Redis, Elasticsearch); the object must be one data_objects lists.',
                inputSchema: mcpObjectSchema({ source: sourceProp, object: objectProp }, ['source', 'object']),
                requiredPermissions: [P.DataQuery],
                annotations: { ...READ_ONLY },
                call: async (args, context) => json(await facade.describe(args, callOf(context))),
            },
            {
                name: 'data_browse',
                description:
                    'Read a page of rows of an object without writing a query, optionally sorted by a field data_describe lists. ' +
                    'Supported by sources that can browse (SQL, MongoDB, Redis, Elasticsearch; see the "browse" capability of data_sources).',
                inputSchema: mcpObjectSchema(
                    {
                        source: sourceProp,
                        object: objectProp,
                        page: { type: 'integer', description: 'Page number, starting at 1 (sources that page by number; default 1).' },
                        size: { type: 'integer', description: 'Rows per page, from 1 to 200 (default 50).' },
                        cursor: { type: 'string', description: 'Continue after this cursor: the nextCursor of the previous answer (sources that page by cursor).' },
                        sort: {
                            type: 'object',
                            description: 'Sort by one field that data_describe lists; descending is false by default.',
                            properties: { field: { type: 'string' }, descending: { type: 'boolean' } },
                            required: ['field'],
                        },
                        requestId: requestIdProp,
                    },
                    ['source', 'object'],
                ),
                requiredPermissions: [P.DataQuery],
                annotations: { ...READ_ONLY },
                call: async (args, context) => json(await facade.browse(args, callOf(context))),
            },
            {
                name: 'data_count',
                description:
                    'Count the rows of an object (an exact count, or an estimate: the answer says which). Supported by sources that can count (SQL, MongoDB, Redis, Elasticsearch).',
                inputSchema: mcpObjectSchema({ source: sourceProp, object: objectProp }, ['source', 'object']),
                requiredPermissions: [P.DataQuery],
                annotations: { ...READ_ONLY },
                call: async (args, context) => json(await facade.count(args, callOf(context))),
            },
            {
                name: 'data_explain',
                description:
                    'Show the execution plan of one query without running it. Supported by SQL sources (PostgreSQL, MySQL, SQLite, SQL Server), MongoDB (find and aggregate) and Elasticsearch; ' +
                    'the query passes the same checks as data_query.',
                inputSchema: mcpObjectSchema(
                    {
                        source: sourceProp,
                        query: { type: 'string', description: 'One query in the source\'s language; it is explained, not run.' },
                        parameters: parametersProp,
                        parameterTypes: parameterTypesProp,
                        requestId: requestIdProp,
                    },
                    ['source', 'query'],
                ),
                requiredPermissions: [P.DataQuery],
                annotations: { ...READ_ONLY },
                call: async (args, context) => json(await facade.explain(args, callOf(context))),
            },
            {
                name: 'data_relations',
                description:
                    'The objects (tables and views) of a relational data source with their fields and the foreign keys among them, for a diagram of how the tables relate. ' +
                    'Filtered by the source\'s allowed objects and hidden columns. Supported by SQL sources (see the "relations" capability of data_sources).',
                inputSchema: mcpObjectSchema(
                    {
                        source: sourceProp,
                        namespace: { type: 'string', description: 'Only objects of this schema (the schema name).' },
                        q: { type: 'string', description: 'Only objects whose name contains this text (case-insensitive).' },
                        limit: { type: 'integer', description: 'Most objects to list, from 1 to 500 (default 200); the answer says when it was cut.' },
                    },
                    ['source'],
                ),
                requiredPermissions: [P.DataQuery],
                annotations: { ...READ_ONLY },
                call: async (args, context) => json(await facade.relations(args, callOf(context))),
            },
            {
                name: 'data_access',
                description:
                    'Who a data source connects as and what that database account may do: a summary (read, write, ddl, admin) and the privileges per object. ' +
                    'The grants and roles are included only for a caller with the data:manage permission. Cached for 60 seconds; pass refresh to read again.',
                inputSchema: mcpObjectSchema(
                    {
                        source: sourceProp,
                        q: { type: 'string', description: 'Only objects whose name contains this text (case-insensitive).' },
                        page: { type: 'integer', description: 'Page of the object list, starting at 1 (default 1).' },
                        size: { type: 'integer', description: 'Objects per page, from 1 to 100.' },
                        refresh: { type: 'boolean', description: 'Read the account again instead of the answer cached for 60 seconds.' },
                    },
                    ['source'],
                ),
                requiredPermissions: [P.DataQuery],
                annotations: { ...READ_ONLY },
                call: async (args, context) => json(await facade.access(args, callOf(context))),
            },
            {
                name: 'data_cancel',
                description:
                    'Stop a request that is still running, by the requestId you gave it (data_query, data_browse, data_explain or data_export). Answers an error when no running request of yours has that id.',
                inputSchema: mcpObjectSchema({ requestId: { type: 'string', description: 'The requestId of the running request.' } }, ['requestId']),
                requiredPermissions: [P.DataQuery],
                annotations: { readOnlyHint: false, destructiveHint: false },
                call: async (args, context) => json(await facade.cancel(args, callOf(context)), (data) => `Cancelled request ${String(data.requestId)}.`),
            },
            {
                name: 'data_export',
                description:
                    'Export the rows of one query that only reads, or of a whole object, as text in a format: csv (with a header row), json (one array) or ndjson (one object per line). ' +
                    "At most maxRows rows come back (the answer says when it was cut); the source's own export limit and its export permission apply. " +
                    'For more rows than fit, page with data_browse or narrow the query.',
                inputSchema: mcpObjectSchema(
                    {
                        source: sourceProp,
                        query: { type: 'string', description: 'A query that reads, to export its rows. Give this or object.' },
                        object: { type: 'string', description: 'An object to export all rows of, as data_objects lists it. Give this or query.' },
                        format: { type: 'string', enum: [...DATA_EXPLORER_EXPORT_FORMATS], description: 'csv (default), json or ndjson.' },
                        parameters: parametersProp,
                        parameterTypes: parameterTypesProp,
                        maxRows: { type: 'integer', description: `Most rows to return, 1 to ${MCP_EXPORT_MAX_ROWS} (default ${MCP_EXPORT_DEFAULT_ROWS}).` },
                        requestId: requestIdProp,
                    },
                    ['source'],
                ),
                requiredPermissions: [P.DataQuery],
                annotations: { ...READ_ONLY },
                call: async (args, context) => {
                    const answer = await facade.exportText(args, callOf(context));
                    return answer.ok ? { text: answer.data.content as string, structured: answer.data, isError: false } : failed(answer);
                },
            },
        ];

        if (this.savedQueries?.store()) tools.push(...this.savedTools());
        return tools;
    }

    /** The `data_saved_*` tools (offered only when the server keeps saved queries). */
    private savedTools(): McpTool[] {
        const { facade } = this;
        const callOf = (context: McpToolCallContext) => this.callOf(context);

        return [
            {
                name: 'data_saved_list',
                description: 'List the saved queries you may see: your own private ones and the shared ones for sources you may use. Answers { items, total }.',
                inputSchema: mcpObjectSchema({
                    scope: { type: 'string', enum: [...SAVED_SCOPES], description: 'mine (yours), shared, or all (default).' },
                    source: { type: 'string', description: 'Only queries of this source.' },
                    q: { type: 'string', description: 'Only queries whose name or text contains this.' },
                    page: { type: 'integer', description: 'Page number, from 1 (default 1).' },
                    size: { type: 'integer', description: 'Queries per page, 1 to 100 (default 20).' },
                }),
                requiredPermissions: [P.DataQuery],
                annotations: { ...READ_ONLY },
                call: async (args, context) =>
                    json(await facade.savedList(args, callOf(context)), (data) => (data.items as { id: string; name: string; source?: string; language: string; shared?: boolean }[]).map((x) => `${x.id}: ${x.name} (${x.source ?? x.language}${x.shared ? ', shared' : ''})`).join('\n') || '(no saved queries)'),
            },
            {
                name: 'data_saved_get',
                description: 'Read one saved query: its text, source, default parameters, owner and version.',
                inputSchema: mcpObjectSchema({ id: savedIdProp }, ['id']),
                requiredPermissions: [P.DataQuery],
                annotations: { ...READ_ONLY },
                call: async (args, context) => json(await facade.savedGet(args, callOf(context))),
            },
            {
                name: 'data_saved_create',
                description: 'Save a query under a name. It is private to you unless shared is true (which needs the data:manage permission).',
                inputSchema: mcpObjectSchema(savedFields, ['name', 'query']),
                requiredPermissions: [P.DataQuery],
                call: async (args, context) => json(await facade.savedCreate(args, callOf(context))),
            },
            {
                name: 'data_saved_update',
                description:
                    'Change a saved query. Send every field you want to keep (the update replaces the saved query) and its current version; when someone changed it meanwhile the answer is a version_conflict error that holds the current query. ' +
                    'A shared query can be changed only with the data:manage permission.',
                inputSchema: mcpObjectSchema({ id: savedIdProp, version: { type: 'integer', description: 'The version you read (data_saved_get), from 1.' }, ...savedFields }, ['id', 'version', 'name', 'query']),
                requiredPermissions: [P.DataQuery],
                annotations: { ...DESTRUCTIVE },
                call: async (args, context) => json(await facade.savedUpdate(args, callOf(context))),
            },
            {
                name: 'data_saved_delete',
                description: 'Delete a saved query for good. A shared query can be deleted only with the data:manage permission.',
                inputSchema: mcpObjectSchema({ id: savedIdProp }, ['id']),
                requiredPermissions: [P.DataQuery],
                annotations: { ...DESTRUCTIVE },
                call: async (args, context) => json(await facade.savedDelete(args, callOf(context)), (data) => `Deleted saved query ${String(data.id)}.`),
            },
            {
                name: 'data_saved_run',
                description: 'Run a saved query, by its id or its name, with values for its named parameters (they replace the defaults saved with it).' + QUERY_TOOL_NOTE,
                inputSchema: mcpObjectSchema({
                    id: savedIdProp,
                    name: { type: 'string', description: 'Name of the saved query, when you do not have its id (must match one query exactly).' },
                    source: { type: 'string', description: 'The source to run on, only for a saved query that is not tied to one.' },
                    parameters: parametersProp,
                        parameterTypes: parameterTypesProp,
                    statement: statementProp,
                    requestId: requestIdProp,
                    confirmationToken: confirmationTokenProp,
                    confirmed: confirmedProp,
                }),
                requiredPermissions: [P.DataQuery],
                annotations: { ...DESTRUCTIVE },
                // From the saved statement, found as the run finds it; a query that cannot be found or is not tied to a source is the worst case
                classify: async (args, context) => {
                    const saved = await facade.savedStatement(args, callOf(context));
                    return saved ? this.classifyStatement(saved.source, saved.query) : 'destructive';
                },
                call: async (args, context) => queryResult(await facade.savedRun(args, callOf(context))),
            },
        ];
    }
}
