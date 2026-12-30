import type { CliOutputBlock } from '@qodalis/server-abstractions';
import { isFlowCaller, markFlowCaller, runAsQdCaller, runWithQdToolOrigin, type QdCaller, type QdToolOrigin } from '@qodalis/server-abstractions';
import type { Request } from 'express';
import { authHasPermission, type IQdServerAuth, type QdServerAuthContext } from '../auth/qd-server-auth';
import { collectMcpToolEntries } from '../mcp/mcp-controller';
import { validateMcpArguments } from '../mcp/mcp-schema';
import type { McpInputSchema, McpTool, McpToolAnnotations, McpToolCallContext, McpToolProvider, McpToolResult, QdToolClass } from '../mcp/mcp-types';

export type { QdToolClass, QdToolOrigin };

/** The plugin service name of the tool service. */
export const QD_TOOLS_SERVICE = 'tools';

/** A tool as a caller may see it. */
export interface QdToolInfo {
    name: string;
    description: string;
    inputSchema: McpInputSchema;
    requiredPermissions: string[];
    annotations?: McpToolAnnotations;
    /** The name of the provider that supplies the tool. */
    provider: string;
    hasPreview: boolean;
}

/** The tools a caller may use, in process: what the MCP endpoint and the assistant list and call. */
export interface QdTools {
    /** The tools the caller may use (permission-filtered), in provider order. */
    list(caller: QdCaller, options?: { readOnly?: boolean }): Promise<QdToolInfo[]>;
    get(caller: QdCaller, name: string): Promise<QdToolInfo | undefined>;
    classify(caller: QdCaller, name: string, args: Record<string, unknown>): Promise<QdToolClass>;
    /** Why the arguments do not fit the tool's schema (the same check `call` makes), or undefined when they do. */
    validate(caller: QdCaller, name: string, args: Record<string, unknown>): Promise<string | undefined>;
    /** A dry run as output blocks; undefined when the tool has no preview. It never calls the tool. */
    preview(caller: QdCaller, name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<{ blocks: CliOutputBlock[] } | undefined>;
    /** Runs the tool as the caller; a bad argument or an exception is an `isError` result. */
    call(caller: QdCaller, name: string, args: Record<string, unknown>, options?: { signal?: AbortSignal; origin?: QdToolOrigin }): Promise<McpToolResult>;
}

/** A tool the caller may not use (or that does not exist). */
export class QdToolNotFoundError extends Error {
    constructor(readonly toolName: string) {
        super(`Unknown tool: ${toolName}`);
        this.name = 'QdToolNotFoundError';
    }
}

/**
 * The service as the MCP endpoint uses it: the caller is undefined on a server without an auth provider (no identity, no permission
 * check), and a call carries the HTTP request.
 */
export interface QdToolsEndpoint {
    list(caller: QdCaller | undefined, options?: { readOnly?: boolean }): Promise<QdToolInfo[]>;
    get(caller: QdCaller | undefined, name: string): Promise<QdToolInfo | undefined>;
    classify(caller: QdCaller | undefined, name: string, args: Record<string, unknown>): Promise<QdToolClass>;
    validate(caller: QdCaller | undefined, name: string, args: Record<string, unknown>): Promise<string | undefined>;
    preview(caller: QdCaller | undefined, name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<{ blocks: CliOutputBlock[] } | undefined>;
    call(caller: QdCaller | undefined, name: string, args: Record<string, unknown>, options?: { signal?: AbortSignal; origin?: QdToolOrigin; request?: Request }): Promise<McpToolResult>;
}

export interface QdToolsDeps {
    /** Tool providers in priority order (read on every call). */
    providers: () => readonly McpToolProvider[];
    /** The current auth provider (may be installed after creation). */
    getAuth: () => IQdServerAuth | undefined;
}

/** The class of a call: the tool's own `classify`, else its annotations. */
function classOf(tool: McpTool, args: Record<string, unknown>, context: McpToolCallContext): QdToolClass | Promise<QdToolClass> {
    if (tool.classify) return tool.classify(args, context);
    if (tool.annotations?.destructiveHint === true) return 'destructive';
    if (tool.annotations?.readOnlyHint === true) return 'read';
    return 'change';
}

export function createQdTools(deps: QdToolsDeps): QdToolsEndpoint {
    const visible = async (caller: QdCaller | undefined): Promise<Array<{ tool: McpTool; provider: string }>> => {
        const auth = deps.getAuth();
        const entries = await collectMcpToolEntries(deps.providers());
        return entries.filter(({ tool }) => {
            if (!auth?.protectServer) return true;
            if (!caller) return false;
            return (tool.requiredPermissions ?? []).every((p) => authHasPermission(auth, caller as unknown as QdServerAuthContext, p));
        });
    };

    const find = async (caller: QdCaller | undefined, name: string): Promise<{ tool: McpTool; provider: string }> => {
        const entry = (await visible(caller)).find((e) => e.tool.name === name);
        if (!entry) throw new QdToolNotFoundError(name);
        return entry;
    };

    const infoOf = ({ tool, provider }: { tool: McpTool; provider: string }): QdToolInfo => ({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
        requiredPermissions: tool.requiredPermissions ?? [],
        ...(tool.annotations ? { annotations: tool.annotations } : {}),
        provider,
        hasPreview: typeof tool.preview === 'function',
    });

    // The context a tool sees: the caller only when an auth provider protects the server (as the endpoint always did)
    const contextOf = (caller: QdCaller | undefined, signal: AbortSignal | undefined, request?: Request): McpToolCallContext => ({
        auth: deps.getAuth()?.protectServer ? (caller as unknown as QdServerAuthContext | undefined) : undefined,
        signal: signal ?? new AbortController().signal,
        ...(request ? { request } : {}),
    });

    // The tool runs as the caller; with an origin, as a copy of it that carries the origin (keeping the flow mark)
    const runAs = <R>(caller: QdCaller | undefined, origin: QdToolOrigin | undefined, fn: () => R): R => {
        // Nobody signed in (an open server): no caller, as on the MCP endpoint; the origin still reaches the audit entries
        if (!caller) return origin ? runWithQdToolOrigin(origin, fn) : fn();
        let as = caller;
        if (origin) {
            as = { ...caller, origin };
            if (isFlowCaller(caller)) markFlowCaller(as);
        }
        return runAsQdCaller(as, fn);
    };

    return {
        async list(caller, options) {
            const entries = await visible(caller);
            return entries.filter((e) => !options?.readOnly || e.tool.annotations?.readOnlyHint === true).map(infoOf);
        },
        async get(caller, name) {
            const entry = (await visible(caller)).find((e) => e.tool.name === name);
            return entry ? infoOf(entry) : undefined;
        },
        async classify(caller, name, args) {
            const { tool } = await find(caller, name);
            return runAs(caller, undefined, () => classOf(tool, args, contextOf(caller, undefined)));
        },
        async validate(caller, name, args) {
            const { tool } = await find(caller, name);
            return validateMcpArguments(tool.inputSchema, args);
        },
        async preview(caller, name, args, signal) {
            const { tool } = await find(caller, name);
            if (!tool.preview) return undefined;
            const preview = tool.preview.bind(tool);
            return runAs(caller, undefined, () => preview(args, contextOf(caller, signal)));
        },
        async call(caller, name, args, options) {
            const { tool } = await find(caller, name);
            const invalid = validateMcpArguments(tool.inputSchema, args);
            if (invalid) return { text: `Invalid arguments for tool ${name}: ${invalid}`, isError: true };
            try {
                return await runAs(caller, options?.origin, () => tool.call(args, contextOf(caller, options?.signal, options?.request)));
            } catch (err) {
                return { text: `Error executing tool: ${(err as Error)?.message ?? err}`, isError: true };
            }
        },
    };
}
