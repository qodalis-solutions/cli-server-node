/** Tool results and the closing of calls: what is stored for a call, what the person and the model get of it (spec 4.3). */
import { randomUUID } from 'crypto';
import { redactSecretValues } from '@qodalis/server-abstractions';
import type { AiApproval, AiToolResult } from './model';
import type { RawResult, Run, RunnerCtx } from './runner-context';
import { truncateMiddle } from './truncate';

/** The characters of a tool result the model gets, the characters kept in the stored message, and the characters in a `tool-result` event. */
export const MODEL_RESULT_LIMIT = 20_000;
export const STORED_RESULT_LIMIT = 1024 * 1024;
export const EVENT_RESULT_LIMIT = 4000;
/** The most the blocks of a result may weigh (JSON text) in an event. */
export const EVENT_BLOCKS_LIMIT = 16 * 1024;

/**
 * The text of a stored result as the model gets it, before the cut: JSON the renderers printed with indentation goes compact (the stored text and
 * what the Console shows stay as they are). Structured data whose pretty-printed form is the text, or a text that parses as JSON and starts with
 * `{` or `[` and a line break, is written with `JSON.stringify` and no spaces, but only when that changes nothing but white space (a number such as
 * `12345678901234567890` or `1.0` that would not survive is sent as it is); any other text is unchanged.
 */
export function modelText(result: Pick<AiToolResult, 'text' | 'structured'>): string {
    const { text, structured } = result;
    if (structured !== undefined && structured !== null) {
        try {
            if (JSON.stringify(structured, null, 2) === text) return JSON.stringify(structured);
        } catch {
            return text;
        }
        return text;
    }
    if (/^[{[]\r?\n/.test(text)) {
        try {
            const compact = JSON.stringify(JSON.parse(text));
            // Only when nothing but white space changes: a number that does not survive (an integer over 2^53, `1.0`, `1e3`) or an escape that is printed differently is sent as it is
            return withoutJsonWhitespace(text) === compact ? compact : text;
        } catch {
            return text;
        }
    }
    return text;
}

/** The JSON text without the white space outside its strings. */
function withoutJsonWhitespace(text: string): string {
    let out = '';
    let inString = false;
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (inString) {
            out += ch;
            if (ch === '\\') out += text[++i] ?? '';
            else if (ch === '"') inString = false;
        } else if (ch === '"') {
            inString = true;
            out += ch;
        } else if (ch !== ' ' && ch !== '\t' && ch !== '\n' && ch !== '\r') {
            out += ch;
        }
    }
    return out;
}

export const isPlainObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
/** The text cut in the middle to at most `limit` bytes of UTF-8. */
export function cutToBytes(text: string, limit: number): { text: string; truncated: boolean } {
    if (Buffer.byteLength(text, 'utf8') <= limit) return { text, truncated: false };
    let chars = limit;
    let cut = truncateMiddle(text, chars);
    // Multi-byte characters weigh more than one unit: shrink the room until the bytes fit
    for (let i = 0; i < 20 && Buffer.byteLength(cut.text, 'utf8') > limit; i++) {
        chars = Math.max(1, Math.floor((chars * limit) / Buffer.byteLength(cut.text, 'utf8')) - 8);
        cut = truncateMiddle(text, chars);
    }
    return { text: cut.text, truncated: true };
}
/** The value with every registered secret masked in its strings (deep). */
export function redactDeep<T>(value: T): T {
    if (typeof value === 'string') return redactSecretValues(value) as unknown as T;
    if (Array.isArray(value)) return value.map(redactDeep) as unknown as T;
    if (isPlainObject(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactDeep(v)])) as unknown as T;
    return value;
}


/**
 * The arguments the person sent back, with every value that is exactly the redacted form of the original value at the same path put back to the
 * original (the approval view showed the mask, and posting it back must not run the tool with the mask). What the person really changed stays.
 */
export function restoreMasked(edited: unknown, original: unknown): unknown {
    if (JSON.stringify(redactDeep(original)) === JSON.stringify(edited)) return original;
    if (Array.isArray(edited) && Array.isArray(original)) return edited.map((v, i) => (i < original.length ? restoreMasked(v, original[i]) : v));
    if (isPlainObject(edited) && isPlainObject(original)) return Object.fromEntries(Object.entries(edited).map(([k, v]) => [k, k in original ? restoreMasked(v, original[k]) : v]));
    return edited;
}

/** Masks the secrets of a result, applies the limits, stores it as a `tool` message and announces it. */
export async function storeResult(c: RunnerCtx, run: Run, callId: string, raw: RawResult): Promise<void> {
    // Another copy owns the conversation now: a turn that lost it writes nothing
    if (await c.notOurs(run)) return;
    let truncated = false;
    let blocksText = raw.blocks ? JSON.stringify(redactDeep(raw.blocks)) : undefined;
    let structuredText = raw.structured ? JSON.stringify(redactDeep(raw.structured)) : undefined;
    const redacted = redactSecretValues(raw.text);
    // The stored result as a whole (text, blocks, structured) is at most 1 MiB of UTF-8: structured and blocks go first, then the text is cut
    const size = () => Buffer.byteLength(redacted, 'utf8') + Buffer.byteLength(blocksText ?? '', 'utf8') + Buffer.byteLength(structuredText ?? '', 'utf8');
    if (size() > STORED_RESULT_LIMIT && structuredText !== undefined) (structuredText = undefined), (truncated = true);
    if (size() > STORED_RESULT_LIMIT && blocksText !== undefined) (blocksText = undefined), (truncated = true);
    const keepBlocks = blocksText !== undefined;
    const keepStructured = structuredText !== undefined;
    const text = cutToBytes(redacted, STORED_RESULT_LIMIT);
    truncated = truncated || text.truncated;
    const result: AiToolResult = {
        callId,
        text: text.text,
        ...(keepBlocks ? { blocks: JSON.parse(blocksText!) as unknown[] } : {}),
        ...(keepStructured ? { structured: JSON.parse(structuredText!) } : {}),
        isError: raw.isError,
        truncated,
    };
    await c.deps.store.messages.append({ id: randomUUID(), conversationId: run.conversationId, role: 'tool', parts: [], result, createdAt: c.stamp() });
    const short = truncateMiddle(result.text, EVENT_RESULT_LIMIT);
    const eventBlocks = keepBlocks && blocksText!.length <= EVENT_BLOCKS_LIMIT;
    await c.emit(run.conversationId, 'tool-result', {
        callId,
        isError: raw.isError,
        text: short.text,
        ...(eventBlocks ? { blocks: result.blocks } : {}),
        truncated: truncated || short.truncated || (blocksText !== undefined && !eventBlocks),
    });
}

/**
 * Gives every call that has no result an error result (a turn that ends leaves none open: the next request would be invalid). `text` may depend on
 * the approval of the call; `keep` leaves the calls it is true for open (pending approvals wait for the person); `expireApproved` ends the approvals
 * of the calls it closed that were approved (the call never ran, so the decision no longer stands).
 */
export async function closeOpenCalls(c: RunnerCtx,
    conversationId: string,
    text: string | ((approval: AiApproval | undefined) => string),
    options: { keep?: (approval: AiApproval | undefined) => boolean; expireApproved?: boolean } = {},
): Promise<void> {
    const stored = await c.deps.store.messages.all(conversationId);
    const answered = new Set(stored.filter((m) => m.role === 'tool' && m.result).map((m) => m.result!.callId));
    const approvals = await c.deps.store.approvals.list(conversationId);
    const approved: string[] = [];
    for (const message of stored) {
        if (message.role !== 'assistant') continue;
        for (const part of message.parts) {
            if (part.kind !== 'tool-call' || answered.has(part.callId)) continue;
            const approval = approvals.find((a) => a.callId === part.callId);
            if (options.keep?.(approval)) continue;
            answered.add(part.callId);
            const said = typeof text === 'function' ? text(approval) : text;
            const result: AiToolResult = { callId: part.callId, text: said, isError: true, truncated: false };
            await c.deps.store.messages.append({ id: randomUUID(), conversationId, role: 'tool', parts: [], result, createdAt: c.stamp() });
            await c.emit(conversationId, 'tool-result', { callId: part.callId, isError: true, text: said, truncated: false });
            if (approval?.status === 'approved') approved.push(part.callId);
        }
    }
    if (options.expireApproved && approved.length > 0) {
        await c.deps.store.approvals.expireApproved(conversationId, approved);
        for (const a of approvals.filter((x) => approved.includes(x.callId))) await c.emit(conversationId, 'approval-decided', { approvalId: a.id, status: 'expired' });
    }
}
