/**
 * The contract of a model provider (`IQdAiProvider`, spec section 2) and the records of the ai plugin (section 4.2). A provider only translates:
 * it keeps no state, stores nothing and never calls a tool.
 */
import type { QdResolvedConnection } from '@qodalis/server-abstractions';

/** The HTTP prefix of the plugin's API. */
export const AI_PREFIX = '/api/v1/qd/ai';
/** The name of the plugin service the provider plugins get (`context.services.get('ai')`) and call `registerProvider` on. */
export const AI_SERVICE = 'ai';

export interface IQdAiProvider {
    /** `anthropic`, `openai`, `ollama` or a third party's id. */
    readonly type: string;
    readonly title: string;
    /** The connection type this provider reads. */
    readonly connectionType: string;
    models(connection: QdResolvedConnection): Promise<AiModelInfo[]>;
    chat(request: AiChatRequest, connection: QdResolvedConnection, signal: AbortSignal): AsyncIterable<AiChatEvent>;
}

export interface AiModelInfo {
    id: string;
    title?: string;
    capabilities: AiCapabilities;
    listed: 'api' | 'table' | 'manual';
}

export interface AiCapabilities {
    tools: boolean;
    parallelTools: boolean;
    streaming: boolean;
    images: boolean;
    files: boolean;
    /** Shows thinking and takes an effort level. */
    reasoning: boolean;
    /** Answers in a given JSON schema. */
    structuredOutput: boolean;
    promptCaching: boolean;
    contextWindow: number;
    maxOutput: number;
    /** Per million tokens. */
    prices?: { input: number; output: number; cacheRead?: number; cacheWrite?: number; currency: 'USD' };
    /** Newer capabilities; unknown names are ignored by the core. */
    [name: string]: unknown;
}

export interface AiChatRequest {
    model: string;
    system: string;
    messages: AiMessage[];
    tools: AiToolDefinition[];
    maxOutputTokens: number;
    effort?: 'off' | 'low' | 'medium' | 'high';
    responseSchema?: object;
    /** Message indexes after which the prefix is stable (ignored without `promptCaching`). */
    cacheBreakpoints?: number[];
}

export interface AiToolDefinition {
    name: string;
    description: string;
    inputSchema: object;
}

export type AiMessage =
    | { role: 'user'; parts: AiPart[] }
    | { role: 'assistant'; parts: AiPart[]; providerData?: { type: string; data: unknown } }
    | { role: 'tool'; callId: string; text: string; isError: boolean };

export type AiPart =
    | { kind: 'text'; text: string }
    | { kind: 'reasoning'; text: string }
    | { kind: 'tool-call'; callId: string; name: string; args: Record<string, unknown> }
    | { kind: 'image'; mediaType: string; data: string /* base64 */ }
    | { kind: 'file'; name: string; mediaType: string; data: string };

export type AiChatEvent =
    | { type: 'text'; delta: string }
    | { type: 'reasoning'; delta: string }
    /** The whole call, never partial. */
    | { type: 'tool-call'; callId: string; name: string; args: Record<string, unknown> }
    | { type: 'usage'; input: number; output: number; cacheRead?: number; cacheWrite?: number }
    | { type: 'end'; reason: 'stop' | 'tool-calls' | 'length' | 'refused' | 'error'; message?: string; providerData?: unknown };

export type AiProviderErrorCode = 'auth' | 'rate_limited' | 'overloaded' | 'context_too_long' | 'bad_request' | 'unavailable';

/** What a provider throws: the core retries `rate_limited`, `overloaded` and `unavailable` and shows the rest. */
export class AiProviderError extends Error {
    constructor(
        readonly code: AiProviderErrorCode,
        message: string,
        readonly retryAfterMs?: number,
    ) {
        super(message);
        this.name = 'AiProviderError';
    }
}

/** A request needs a capability the model does not have (`capability` names it: `tools`, `images`, ...). */
export class AiCapabilityError extends Error {
    constructor(
        readonly capability: string,
        message?: string,
    ) {
        super(message ?? `the model has no ${capability} capability`);
        this.name = 'AiCapabilityError';
    }
}

/** Tokens of a call or a total. `input` excludes cached tokens. */
export interface AiUsage {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
}

/** Billable tokens of one call: `input + output + cacheWrite + ceil(cacheRead / 10)`. */
export function billableTokens(u: AiUsage): number {
    return u.input + u.output + u.cacheWrite + Math.ceil(u.cacheRead / 10);
}

export type AiConversationStatus = 'idle' | 'running' | 'waiting_approval' | 'restarting' | 'interrupted';
export type AiToolClass = 'read' | 'change' | 'destructive';

/** A conversation; it belongs to one account. Times are ISO 8601 UTC text. */
export interface AiConversation {
    id: string;
    userId: string;
    userName: string;
    title: string;
    status: AiConversationStatus;
    /** The stored context of the person (section 4.3), as JSON. */
    auth: Record<string, unknown>;
    ownerId?: string;
    leaseUntil?: string;
    providerType: string;
    model: string;
    /** Tool names approved for this conversation. */
    grants: string[];
    /** The tools the model loaded with `tools_search` (section 4.5). */
    loadedTools: string[];
    summary?: string;
    /** The index of the last message the summary covers. */
    summaryUpTo?: number;
    lastSeq: number;
    /** Token totals of the conversation. */
    tokens: AiUsage;
    createdAt: string;
    updatedAt: string;
}

/** The result a `tool` message carries besides its `parts` (empty for it). */
export interface AiToolResult {
    callId: string;
    text: string;
    blocks?: unknown[];
    structured?: unknown;
    isError: boolean;
    truncated: boolean;
}

export interface AiStoredMessage {
    id: string;
    conversationId: string;
    /** Position in the conversation, from 0. */
    index: number;
    role: 'user' | 'assistant' | 'tool';
    parts: AiPart[];
    /** For a `tool` message: the full result. */
    result?: AiToolResult;
    providerData?: { type: string; data: unknown };
    /** The page context sent with a user message. */
    context?: unknown;
    createdAt: string;
}

export type AiApprovalStatus = 'pending' | 'approved' | 'denied' | 'expired';

export interface AiApproval {
    id: string;
    conversationId: string;
    callId: string;
    tool: string;
    args: Record<string, unknown>;
    argsHash: string;
    class: AiToolClass;
    /** Blocks that show what the call would do. */
    preview?: unknown[];
    status: AiApprovalStatus;
    scope?: 'once' | 'conversation';
    reason?: string;
    decidedBy?: string;
    decidedAt?: string;
}

/** One event of the stream of a turn, stored so a client can reconnect. */
export interface AiEvent {
    conversationId: string;
    seq: number;
    type: string;
    data: unknown;
    at: string;
}

/** One row per model call. */
export interface AiUsageRow extends AiUsage {
    userId: string;
    conversationId?: string;
    /** `assistant`, `title`, `summary` or a caller's. */
    purpose: string;
    providerType: string;
    model: string;
    cost?: number;
    at: string;
}
