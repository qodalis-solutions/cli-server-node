import express, { NextFunction, Request, RequestHandler, Response, Router } from 'express';
import { createHash, timingSafeEqual } from 'crypto';
import { authHasPermission, QdServerAuthContext, IQdServerAuth, isOriginAllowed, isSameOrigin } from '../auth/qd-server-auth';
import { createLogger } from '../utils/logger';
import { version as PACKAGE_VERSION } from '../../package.json';
import { McpTool, McpToolProvider, MCP_TOOL_NAME_RE } from './mcp-types';
import { validateMcpArguments } from './mcp-schema';
import type { QdToolInfo, QdToolsEndpoint } from '../tools/qd-tools';
import type { QdCaller } from '@qodalis/server-abstractions';

const logger = createLogger('Mcp');

/** Supported MCP protocol versions, newest first. */
export const MCP_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26'] as const;
export const MCP_SERVER_NAME = 'qodalis-server';
export const MCP_SERVER_VERSION: string = PACKAGE_VERSION;

/** MCP endpoint options (`mcp` option of `createQdServer`). */
export interface QdMcpOptions {
    /** Default true when the object is given. */
    enabled?: boolean;
    /** Allow-list of tool names; a trailing `*` matches a prefix (`weather_*`). */
    tools?: string[];
    /** Deny-list (same syntax), applied after `tools`. */
    exclude?: string[];
    /** Only without an auth provider: required static bearer token. */
    token?: string;
    /** Returned by `initialize`. */
    instructions?: string;
    /**
     * Only tools annotated `readOnlyHint: true` are listed and callable (e.g. `config_get`, not
     * `config_set`), the server-side counterpart of the MCP client's `QD_READ_ONLY`. Default false.
     */
    readOnly?: boolean;
    /**
     * List and serve the `shell_*` tools (one command without a terminal, permission `shell:execute`) on this endpoint. Default false:
     * they are in the tool service (the assistant) whenever the shell allows them, but a request to the endpoint without this option
     * answers as it does for a tool that does not exist.
     */
    shell?: boolean;
}

/** The provider whose tools the endpoint hides unless `mcp.shell` is set. */
const SHELL_PROVIDER = 'shell';

/** Resolves the `mcp` server option: undefined when MCP is disabled. */
export function resolveMcpOptions(option: boolean | QdMcpOptions | undefined): QdMcpOptions | undefined {
    if (!option) return undefined;
    if (option === true) return {};
    // A copy: the `mcp` config provider changes the lists at runtime, never the host's object
    return option.enabled === false
        ? undefined
        : { ...option, ...(option.tools ? { tools: [...option.tools] } : {}), ...(option.exclude ? { exclude: [...option.exclude] } : {}) };
}

/** True when `name` matches a pattern (exact, or prefix with a trailing `*`); case-insensitive. */
export function mcpToolPatternMatches(name: string, pattern: string): boolean {
    const p = pattern.trim().toLowerCase();
    const n = name.toLowerCase();
    return p.endsWith('*') ? n.startsWith(p.slice(0, -1)) : n === p;
}

/** Applies the allow-list (`tools`) then the deny-list (`exclude`). */
export function isMcpToolAllowed(name: string, tools?: readonly string[], exclude?: readonly string[]): boolean {
    if (tools && !tools.some((p) => mcpToolPatternMatches(name, p))) return false;
    if (exclude && exclude.some((p) => mcpToolPatternMatches(name, p))) return false;
    return true;
}

const warned = new Set<string>();
function warnOnce(key: string, message: string, ...args: unknown[]): void {
    if (warned.has(key)) return;
    warned.add(key);
    logger.warn(message, ...args);
}

/**
 * Collects the tools of every provider, in priority order (first wins on a
 * name collision, with a warning). Invalid tool names are skipped.
 */
export async function collectMcpTools(providers: readonly McpToolProvider[]): Promise<McpTool[]> {
    return (await collectMcpToolEntries(providers)).map((e) => e.tool);
}

/** Like {@link collectMcpTools}, with the name of the provider that supplies each tool. */
export async function collectMcpToolEntries(providers: readonly McpToolProvider[]): Promise<Array<{ tool: McpTool; provider: string }>> {
    const tools: Array<{ tool: McpTool; provider: string }> = [];
    const owners = new Map<string, string>();
    for (const provider of providers) {
        let provided: McpTool[];
        try {
            provided = await provider.getTools();
        } catch (err) {
            logger.error("MCP tool provider '%s' failed: %s", provider.name, (err as Error)?.message ?? err);
            continue;
        }
        for (const tool of provided ?? []) {
            if (!tool || typeof tool.name !== 'string' || !MCP_TOOL_NAME_RE.test(tool.name)) {
                warnOnce(`invalid|${provider.name}|${tool?.name}`, "MCP tool '%s' of provider '%s' has an invalid name and is skipped", tool?.name, provider.name);
                continue;
            }
            const owner = owners.get(tool.name);
            if (owner !== undefined) {
                warnOnce(`dup|${tool.name}|${provider.name}`, "MCP tool name collision: '%s' from provider '%s' is skipped ('%s' wins)", tool.name, provider.name, owner);
                continue;
            }
            owners.set(tool.name, provider.name);
            tools.push({ tool, provider: provider.name });
        }
    }
    return tools;
}

export interface McpControllerOptions {
    /** Tool providers in priority order (read on every request); only used to tell a read-only refusal from an unknown tool. */
    providers: () => readonly McpToolProvider[];
    /** The tool service: lists and calls tools for the caller. */
    tools: QdToolsEndpoint;
    mcp: QdMcpOptions;
    /** The current auth provider (may be installed after creation). */
    getAuth: () => IQdServerAuth | undefined;
    allowedOrigins?: string[];
    trustProxy?: boolean | number;
}

// JSON-RPC error codes
const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;
const INTERNAL_ERROR = -32603;

class JsonRpcError extends Error {
    constructor(readonly code: number, message: string) {
        super(message);
    }
}

type JsonRpcId = string | number | null;

function sha256(value: string): Buffer {
    return createHash('sha256').update(value, 'utf8').digest();
}

/** Constant-time comparison of a presented bearer token with the configured one. */
function tokenMatches(presented: string | undefined, expected: string): boolean {
    if (presented === undefined) return false;
    return timingSafeEqual(sha256(presented), sha256(expected));
}

function bearerToken(req: Request): string | undefined {
    const header = req.headers['authorization'];
    if (typeof header !== 'string' || !header.startsWith('Bearer ')) return undefined;
    const token = header.slice(7).trim();
    return token || undefined;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Checks done before the server auth gate: the `Origin` (DNS-rebinding
 * protection: allowed or same-origin, else 403) and the method (`POST` only,
 * else 405 with `Allow: POST`).
 */
export function createMcpPreGate(options: Pick<McpControllerOptions, 'allowedOrigins' | 'trustProxy'> & { hostPolicy?: { knows(hostname: string): boolean } }): RequestHandler {
    return (req: Request, res: Response, next: NextFunction) => {
        if (req.path !== '/' && req.path !== '') {
            next();
            return;
        }
        const origin = req.headers.origin;
        if (origin !== undefined && !isOriginAllowed(origin, options.allowedOrigins) && !isSameOrigin(origin, req, options.trustProxy, options.hostPolicy)) {
            res.status(403).json({ error: 'forbidden: origin not allowed' });
            return;
        }
        const method = req.method.toUpperCase();
        if (method === 'OPTIONS' || method === 'POST') {
            next();
            return;
        }
        res.setHeader('Allow', 'POST');
        res.status(405).json({ error: 'method not allowed' });
    };
}

/**
 * MCP "Streamable HTTP" endpoint, stateless and JSON-only: `POST` a JSON-RPC
 * 2.0 message, get a JSON response (`202` for notifications). Tools are the
 * registry's commands, built on every request and filtered by the caller's
 * permissions; calls run through the same executor as `/execute`.
 */
export function createMcpController(options: McpControllerOptions): Router {
    const { mcp, getAuth } = options;
    const router = Router();

    router.post('/', express.text({ type: () => true, limit: '1mb' }), async (req: Request, res: Response) => {
        const auth = getAuth();
        const protectedServer = !!auth?.protectServer;
        let ctx: QdServerAuthContext | undefined;
        if (protectedServer) {
            // Authenticated (and `commands:execute` checked) by the server auth gate
            ctx = req.qdServerAuth;
            if (!ctx) {
                res.status(401).json({ error: 'unauthorized' });
                return;
            }
        } else if (mcp.token && !tokenMatches(bearerToken(req), mcp.token)) {
            res.status(401).json({ error: 'unauthorized' });
            return;
        }

        const raw = typeof req.body === 'string' ? req.body : '';
        let message: unknown;
        try {
            message = JSON.parse(raw);
        } catch {
            sendRpc(res, null, undefined, new JsonRpcError(PARSE_ERROR, 'Parse error'));
            return;
        }

        if (!isPlainObject(message)) {
            sendRpc(res, null, undefined, new JsonRpcError(INVALID_REQUEST, 'Invalid Request'));
            return;
        }
        const hasId = Object.prototype.hasOwnProperty.call(message, 'id');
        const rawId = message.id;
        const validId = typeof rawId === 'string' || (typeof rawId === 'number' && Number.isFinite(rawId));
        const id: JsonRpcId = validId ? (rawId as string | number) : null;

        if (message.jsonrpc !== '2.0') {
            sendRpc(res, id, undefined, new JsonRpcError(INVALID_REQUEST, 'Invalid Request'));
            return;
        }
        if (message.method === undefined && hasId && ('result' in message || 'error' in message)) {
            // A JSON-RPC response from the client: nothing to answer
            res.status(202).end();
            return;
        }
        if (typeof message.method !== 'string' || (hasId && !validId)) {
            sendRpc(res, id, undefined, new JsonRpcError(INVALID_REQUEST, 'Invalid Request'));
            return;
        }
        if (!hasId) {
            // Notification (e.g. notifications/initialized): accepted, no body
            res.status(202).end();
            return;
        }
        const params = message.params;
        if (params !== undefined && !isPlainObject(params)) {
            sendRpc(res, id, undefined, new JsonRpcError(INVALID_PARAMS, 'Invalid params: params must be an object'));
            return;
        }

        const abortController = new AbortController();
        res.on('close', () => {
            if (!res.writableEnded) abortController.abort();
        });

        try {
            const result = await dispatch(message.method, (params ?? {}) as Record<string, unknown>, ctx, abortController.signal, req);
            sendRpc(res, id, result);
        } catch (err) {
            if (err instanceof JsonRpcError) {
                sendRpc(res, id, undefined, err);
            } else {
                logger.error('MCP request failed: %s', (err as Error)?.message ?? err);
                sendRpc(res, id, undefined, new JsonRpcError(INTERNAL_ERROR, 'Internal error'));
            }
        }
    });

    // Body too large / unreadable: plain HTTP errors
    router.use((err: any, _req: Request, res: Response, next: NextFunction) => {
        if (err && (err.type === 'entity.too.large' || typeof err.status === 'number')) {
            const status = err.type === 'entity.too.large' ? 413 : err.status;
            res.status(status).json({ error: status === 413 ? 'request body too large' : 'bad request' });
            return;
        }
        next(err);
    });

    /** Tools visible to the caller: the tool service's (the caller's permissions, when protected), then the endpoint's allow/deny lists. */
    const visibleTools = async (ctx: QdServerAuthContext | undefined): Promise<QdToolInfo[]> => {
        const tools = await options.tools.list(ctx as QdCaller | undefined);
        return tools.filter(
            (tool) =>
                (mcp.shell === true || tool.provider !== SHELL_PROVIDER) &&
                isMcpToolAllowed(tool.name, mcp.tools, mcp.exclude) &&
                (!mcp.readOnly || tool.annotations?.readOnlyHint === true),
        );
    };

    const dispatch = async (
        method: string,
        params: Record<string, unknown>,
        ctx: QdServerAuthContext | undefined,
        signal: AbortSignal,
        req: Request,
    ): Promise<unknown> => {
        switch (method) {
            case 'initialize': {
                const requested = params.protocolVersion;
                if (typeof requested !== 'string') {
                    throw new JsonRpcError(INVALID_PARAMS, 'Invalid params: protocolVersion is required');
                }
                const protocolVersion = (MCP_PROTOCOL_VERSIONS as readonly string[]).includes(requested)
                    ? requested
                    : MCP_PROTOCOL_VERSIONS[0];
                return {
                    protocolVersion,
                    capabilities: { tools: { listChanged: false } },
                    serverInfo: { name: MCP_SERVER_NAME, version: MCP_SERVER_VERSION },
                    ...(mcp.instructions ? { instructions: mcp.instructions } : {}),
                };
            }
            case 'ping':
                return {};
            case 'tools/list':
                return {
                    tools: (await visibleTools(ctx)).map((t) => ({
                        name: t.name,
                        description: t.description,
                        inputSchema: t.inputSchema,
                        ...(t.annotations ? { annotations: t.annotations } : {}),
                    })),
                };
            case 'tools/call':
                return callTool(params, ctx, signal, req);
            default:
                throw new JsonRpcError(METHOD_NOT_FOUND, `Method not found: ${method}`);
        }
    };

    const callTool = async (
        params: Record<string, unknown>,
        ctx: QdServerAuthContext | undefined,
        signal: AbortSignal,
        req: Request,
    ): Promise<unknown> => {
        const name = params.name;
        if (typeof name !== 'string' || !name) {
            throw new JsonRpcError(INVALID_PARAMS, 'Invalid params: name is required');
        }
        const args = params.arguments ?? {};
        if (!isPlainObject(args)) {
            throw new JsonRpcError(INVALID_PARAMS, 'Invalid params: arguments must be an object');
        }
        const tool = (await visibleTools(ctx)).find((t) => t.name === name);
        if (!tool) {
            const known = await collectMcpToolEntries(options.providers());
            // A hidden shell tool answers as an unknown one, also on a read-only endpoint
            if (mcp.readOnly && known.some((e) => e.tool.name === name && e.tool.annotations?.readOnlyHint !== true && (mcp.shell === true || e.provider !== SHELL_PROVIDER))) {
                throw new JsonRpcError(INVALID_PARAMS, `Tool ${name} is not available: the MCP endpoint is read-only`);
            }
            throw new JsonRpcError(INVALID_PARAMS, `Unknown tool: ${name}`);
        }
        const invalid = validateMcpArguments(tool.inputSchema, args);
        if (invalid) {
            throw new JsonRpcError(INVALID_PARAMS, `Invalid arguments for tool ${name}: ${invalid}`);
        }
        logger.debug('MCP tool call: %s (user=%s)', tool.name, ctx?.userName ?? '-');
        const result = await options.tools.call(ctx as QdCaller | undefined, name, args, { signal, request: req });
        return {
            content: [{ type: 'text', text: result?.text ?? '' }],
            isError: !!result?.isError,
            ...(result?.structured && typeof result.structured === 'object' && !Array.isArray(result.structured)
                ? { structuredContent: result.structured }
                : {}),
        };
    };

    return router;
}

function sendRpc(res: Response, id: JsonRpcId, result?: unknown, error?: JsonRpcError): void {
    res.status(200).type('application/json');
    if (error) {
        res.send(JSON.stringify({ jsonrpc: '2.0', id, error: { code: error.code, message: error.message } }));
    } else {
        res.send(JSON.stringify({ jsonrpc: '2.0', id, result }));
    }
}
