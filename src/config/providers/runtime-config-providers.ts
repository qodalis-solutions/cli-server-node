import { QdStoredConfigProvider, type QdConfigValue } from '@qodalis/server-abstractions';
import type { QdMcpOptions } from '../../mcp/mcp-controller';
import {
    DEFAULT_MAX_TEXT_BYTES,
    DEFAULT_MAX_UPLOAD_FILES,
    DEFAULT_MAX_UPLOAD_TOTAL_BYTES,
    DEFAULT_MAX_VISITED,
    DEFAULT_MAX_ZIP_BYTES,
    DEFAULT_MAX_ZIP_ENTRIES,
    DEFAULT_SEARCH_TIMEOUT_MS,
    type FileSystemApiOptions,
} from '../../filesystem/filesystem-options';

/** An origin: `http(s)://host[:port]` or `http(s)://host:*` (any port), no path. */
const ORIGIN = /^https?:\/\/[^\s/:?#]+(:(\d{1,5}|\*))?$/i;

/** The first invalid origin of a list, as an error message. */
export function invalidOrigin(value: QdConfigValue): string | undefined {
    const valid = (origin: string) => {
        const match = ORIGIN.exec(origin.trim().replace(/\/+$/, ''));
        const port = match?.[2];
        return !!match && (port === undefined || port === '*' || Number(port) <= 65535);
    };
    const bad = (value as string[]).find((o) => !valid(o));
    return bad !== undefined ? `'${bad}' is not an origin (http(s)://host[:port], or :* for any port)` : undefined;
}

/** How CORS headers are decided (`createQdServer`'s `cors` option). */
export type QdCorsMode = 'origins' | 'permissive' | 'custom' | 'disabled';

/**
 * `cors`: the allowed origins, changeable at runtime. `origins` is the server's live list (CORS
 * in `origins` mode, WebSocket upgrades, the MCP endpoint, the users plugin's CSRF check):
 * changes replace its items in place.
 */
export function createCorsConfigProvider(origins: string[], mode: QdCorsMode): QdStoredConfigProvider {
    const initial = [...origins];
    return new QdStoredConfigProvider({
        id: 'cors',
        title: 'CORS',
        description: 'Origins allowed to call the server from a browser and to open its WebSockets',
        order: 30,
        sections: [
            {
                id: 'cors',
                title: 'CORS',
                settings: [
                    {
                        key: 'mode',
                        label: 'Mode',
                        description:
                            'origins: CORS headers for the allowed origins (and same-origin); permissive: any origin; custom: the host\'s cors options; disabled: none',
                        type: 'enum',
                        mutable: false,
                        default: mode,
                        validation: { options: ['origins', 'permissive', 'custom', 'disabled'] },
                    },
                    {
                        key: 'allowedOrigins',
                        label: 'Allowed origins',
                        description:
                            'Exact origins (http://host:port; http://host:* for any port). Used for CORS in origins mode, WebSocket upgrades, the MCP endpoint and CSRF checks',
                        type: 'string[]',
                        default: initial,
                        editor: 'origins',
                        validate: invalidOrigin,
                        apply: (value) => {
                            const next = (Array.isArray(value) ? (value as string[]) : initial).map((o) => o.trim());
                            origins.splice(0, origins.length, ...next);
                        },
                    },
                ],
            },
        ],
    });
}

/**
 * `mcp`: the MCP endpoint's tool lists, instructions and read-only mode, changeable at runtime
 * (`options` is the endpoint's live options object). Read-only when MCP is off.
 */
export function createMcpConfigProvider(options: QdMcpOptions | undefined, path: string): QdStoredConfigProvider {
    const enabled = !!options;
    const live = options ?? {};
    const initial = { tools: live.tools ? [...live.tools] : [], exclude: live.exclude ? [...live.exclude] : [], instructions: live.instructions ?? '', readOnly: live.readOnly === true };
    const list = (value: QdConfigValue): string[] | undefined => {
        const items = (value as string[] | null) ?? [];
        return items.length > 0 ? [...items] : undefined;
    };
    return new QdStoredConfigProvider({
        id: 'mcp',
        title: 'MCP',
        description: 'The MCP endpoint: which tools AI clients see',
        order: 40,
        sections: [
            {
                id: 'mcp',
                title: 'MCP endpoint',
                settings: [
                    { key: 'enabled', label: 'Enabled', description: 'The MCP endpoint is served (createQdServer({ mcp }))', type: 'boolean', mutable: false, requiresRestart: true, default: enabled },
                    { key: 'path', label: 'Path', description: 'Where the endpoint is served', type: 'string', mutable: false, default: path },
                    {
                        key: 'tools',
                        label: 'Allowed tools',
                        description: 'Allow-list of tool names (a trailing * matches a prefix); empty: every tool',
                        type: 'string[]',
                        default: initial.tools,
                        editor: 'tags',
                        choices: { provider: 'mcp-tools', allowCustom: true },
                        mutable: enabled,
                        validation: { pattern: '^[a-z0-9_*-]{1,64}$' },
                        apply: (value) => {
                            live.tools = list(value);
                        },
                    },
                    {
                        key: 'exclude',
                        label: 'Excluded tools',
                        description: 'Deny-list of tool names, applied after the allow-list',
                        type: 'string[]',
                        default: initial.exclude,
                        editor: 'tags',
                        choices: { provider: 'mcp-tools', allowCustom: true },
                        mutable: enabled,
                        validation: { pattern: '^[a-z0-9_*-]{1,64}$' },
                        apply: (value) => {
                            live.exclude = list(value);
                        },
                    },
                    {
                        key: 'instructions',
                        label: 'Instructions',
                        description: 'Returned to clients by initialize',
                        type: 'string',
                        default: initial.instructions,
                        editor: 'textarea',
                        mutable: enabled,
                        validation: { max: 4000 },
                        apply: (value) => {
                            live.instructions = typeof value === 'string' && value ? value : undefined;
                        },
                    },
                    {
                        key: 'readOnly',
                        label: 'Read-only',
                        description: 'Only tools annotated read-only (readOnlyHint) are listed and callable',
                        type: 'boolean',
                        default: initial.readOnly,
                        mutable: enabled,
                        apply: (value) => {
                            live.readOnly = value === true;
                        },
                    },
                ],
            },
        ],
    });
}

/**
 * `filesystem`: the filesystem API. The upload limit changes at runtime (`api` is the API's
 * live options object); the storage and the allowed roots are read-only on purpose: widening
 * what the server may read is a deployment decision, not a form field.
 */
export function createFilesystemConfigProvider(storage: string, api: FileSystemApiOptions, roots: string[] | undefined): QdStoredConfigProvider {
    const initialLimit = api.maxUploadBytes ?? 100 * 1024 * 1024;
    return new QdStoredConfigProvider({
        id: 'filesystem',
        title: 'Filesystem',
        description: 'The filesystem API (/api/qd/fs)',
        order: 50,
        sections: [
            {
                id: 'filesystem',
                title: 'Filesystem',
                settings: [
                    { key: 'storage', label: 'Storage', description: 'The storage provider', type: 'string', mutable: false, default: storage },
                    {
                        key: 'allowedPaths',
                        label: 'Allowed roots',
                        description: 'Directories the API may access (OS storage); set in code',
                        type: 'string[]',
                        mutable: false,
                        requiresRestart: true,
                        default: roots ? [...roots] : [],
                    },
                    {
                        key: 'maxUploadBytes',
                        label: 'Upload limit',
                        description: 'Largest file accepted by POST /upload, in bytes',
                        type: 'number',
                        default: initialLimit,
                        validation: { min: 1, max: 10 * 1024 * 1024 * 1024 },
                        validate: (value) => (Number.isInteger(value) ? undefined : 'must be a whole number of bytes'),
                        apply: (value) => {
                            api.maxUploadBytes = typeof value === 'number' ? value : initialLimit;
                        },
                    },
                    {
                        key: 'maxTextBytes',
                        label: 'Text file limit',
                        description: 'Largest text file GET /cat answers (and the Console editor opens), in bytes',
                        type: 'number',
                        default: api.maxTextBytes ?? DEFAULT_MAX_TEXT_BYTES,
                        validation: { min: 1, max: 1024 * 1024 * 1024 },
                        validate: (value) => (Number.isInteger(value) ? undefined : 'must be a whole number'),
                        apply: (value) => {
                            api.maxTextBytes = typeof value === 'number' ? value : undefined;
                        },
                    },
                    {
                        key: 'maxUploadFiles',
                        label: 'Files per upload',
                        description: 'Most files in one POST /upload',
                        type: 'number',
                        default: api.maxUploadFiles ?? DEFAULT_MAX_UPLOAD_FILES,
                        validation: { min: 1, max: 1000 },
                        validate: (value) => (Number.isInteger(value) ? undefined : 'must be a whole number'),
                        apply: (value) => {
                            api.maxUploadFiles = typeof value === 'number' ? value : undefined;
                        },
                    },
                    {
                        key: 'maxUploadTotalBytes',
                        label: 'Upload total limit',
                        description: 'Largest POST /upload request, all its files together, in bytes (counted while the bytes stream)',
                        type: 'number',
                        default: api.maxUploadTotalBytes ?? DEFAULT_MAX_UPLOAD_TOTAL_BYTES,
                        validation: { min: 1, max: 100 * 1024 * 1024 * 1024 },
                        validate: (value) => (Number.isInteger(value) ? undefined : 'must be a whole number'),
                        apply: (value) => {
                            api.maxUploadTotalBytes = typeof value === 'number' ? value : undefined;
                        },
                    },
                    {
                        key: 'maxZipEntries',
                        label: 'Zip entries limit',
                        description: 'Most files and folders in one zip',
                        type: 'number',
                        default: api.maxZipEntries ?? DEFAULT_MAX_ZIP_ENTRIES,
                        validation: { min: 1, max: 1000000 },
                        validate: (value) => (Number.isInteger(value) ? undefined : 'must be a whole number'),
                        apply: (value) => {
                            api.maxZipEntries = typeof value === 'number' ? value : undefined;
                        },
                    },
                    {
                        key: 'maxZipBytes',
                        label: 'Zip size limit',
                        description: 'Most bytes of the files in one zip',
                        type: 'number',
                        default: api.maxZipBytes ?? DEFAULT_MAX_ZIP_BYTES,
                        validation: { min: 1, max: 100 * 1024 * 1024 * 1024 },
                        validate: (value) => (Number.isInteger(value) ? undefined : 'must be a whole number'),
                        apply: (value) => {
                            api.maxZipBytes = typeof value === 'number' ? value : undefined;
                        },
                    },
                    {
                        key: 'maxVisited',
                        label: 'Search entries limit',
                        description: 'Most entries one search looks at before it stops (truncated)',
                        type: 'number',
                        default: api.maxVisited ?? DEFAULT_MAX_VISITED,
                        validation: { min: 1, max: 10000000 },
                        validate: (value) => (Number.isInteger(value) ? undefined : 'must be a whole number'),
                        apply: (value) => {
                            api.maxVisited = typeof value === 'number' ? value : undefined;
                        },
                    },
                    {
                        key: 'searchTimeoutMs',
                        label: 'Search time limit',
                        description: 'Longest one search runs, in milliseconds',
                        type: 'number',
                        default: api.searchTimeoutMs ?? DEFAULT_SEARCH_TIMEOUT_MS,
                        validation: { min: 100, max: 600000 },
                        validate: (value) => (Number.isInteger(value) ? undefined : 'must be a whole number'),
                        apply: (value) => {
                            api.searchTimeoutMs = typeof value === 'number' ? value : undefined;
                        },
                    },
                ],
            },
        ],
    });
}
