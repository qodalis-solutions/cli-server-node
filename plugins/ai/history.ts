/**
 * The history a model call sends (spec 4.7). The conversation's messages go as they are; when the estimated size of the request passes 70% of the model's
 * context window, the oldest whole turns are replaced by one summary made with the small model, kept on the conversation (`summary`, `summaryUpTo`).
 * Messages are never deleted for this: the person still sees everything. A turn is a user message with everything up to the next one, so a tool call
 * never ends up in the summary while its result stays (or the other way round).
 */
import { MODEL_RESULT_LIMIT, modelText } from './results';
import type { AiMessage, AiPart, AiStoredMessage } from './model';
import { truncateMiddle } from './truncate';

/** The share of the context window that triggers a summary. */
export const SUMMARISE_AT = 0.7;
/** The share the history is cut down to, so that the next turn does not summarise again at once. */
export const SUMMARISE_TO = 0.5;

/** The tokens of a text, estimated (four characters a token). */
export const estimateTokens = (chars: number): number => Math.ceil(chars / 4);

/** The stored messages as the provider takes them: reasoning and provider data only go back to the provider that made them; results are cut to 20000 characters. */
export function toModelMessages(stored: AiStoredMessage[], providerType?: string): AiMessage[] {
    const out: AiMessage[] = [];
    for (const m of stored) {
        if (m.role === 'user') out.push({ role: 'user', parts: m.parts });
        else if (m.role === 'assistant') {
            const same = providerType !== undefined && m.providerData?.type === providerType;
            out.push({ role: 'assistant', parts: same ? m.parts : m.parts.filter((p) => p.kind !== 'reasoning'), ...(same && m.providerData ? { providerData: m.providerData } : {}) });
        } else if (m.result) out.push({ role: 'tool', callId: m.result.callId, text: truncateMiddle(modelText(m.result), MODEL_RESULT_LIMIT).text, isError: m.result.isError });
    }
    return out;
}

function sizeOf(part: AiPart): number {
    if (part.kind === 'tool-call') return part.name.length + JSON.stringify(part.args ?? {}).length;
    // An image or a file counts by what it is sent as; a flat figure keeps the estimate stable
    if (part.kind === 'image' || part.kind === 'file') return 4000;
    return part.text.length;
}

/** The characters of one stored message as the model call carries it. */
function charsOf(m: AiStoredMessage): number {
    if (m.role === 'tool') return Math.min(m.result ? modelText(m.result).length : 0, MODEL_RESULT_LIMIT) + 16;
    return m.parts.reduce((n, p) => n + sizeOf(p), 0) + 16;
}

/** The text of the messages the summary is made from. */
function transcript(messages: AiStoredMessage[], summary: string | undefined): string {
    const lines: string[] = [];
    if (summary) lines.push(`Summary so far:\n${summary}`);
    for (const m of messages) {
        if (m.role === 'tool') {
            lines.push(`Tool result (${m.result?.callId ?? '?'})${m.result?.isError ? ' [error]' : ''}: ${truncateMiddle(m.result?.text ?? '', 2000).text}`);
            continue;
        }
        const who = m.role === 'user' ? 'Person' : 'Assistant';
        const body = m.parts
            .map((p) => {
                if (p.kind === 'text') return p.text;
                if (p.kind === 'tool-call') return `[called ${p.name} ${truncateMiddle(JSON.stringify(p.args ?? {}), 500).text}]`;
                if (p.kind === 'image') return `[an image: ${p.mediaType}]`;
                if (p.kind === 'file') return `[a file: ${p.name}]`;
                return '';
            })
            .filter(Boolean)
            .join(' ');
        lines.push(`${who}: ${body}`);
    }
    return lines.join('\n');
}

/** The first message of a request that carries a summary: the summary in front of what the person wrote (a user message, so roles keep alternating). */
function withSummary(messages: AiMessage[], summary: string): AiMessage[] {
    const note: AiPart = { kind: 'text', text: `[Summary of the earlier part of this conversation]\n${summary}\n[End of the summary]` };
    const [first, ...rest] = messages;
    if (first && first.role === 'user') return [{ role: 'user', parts: [note, ...first.parts] }, ...rest];
    return [{ role: 'user', parts: [note] }, ...messages];
}

export interface FitHistoryInput {
    messages: AiStoredMessage[];
    summary?: string;
    /** The index of the last message the summary covers. */
    summaryUpTo?: number;
    contextWindow: number;
    summarise: (text: string) => Promise<string>;
    /** The provider the request goes to (reasoning and provider data go back only to it). */
    providerType?: string;
    /** Tokens the rest of the request takes (instructions, tool definitions). */
    overheadTokens?: number;
    /** Summarise whatever whole turns can be cut, however small the history is (the provider said the request was too long). */
    force?: boolean;
}

/** What goes to the model: the history after the summary, and the summary and the index it covers (changed or not). */
export interface FittedHistory {
    messages: AiMessage[];
    summary?: string;
    summaryUpTo?: number;
}

/** The messages for a model call, with the oldest turns summarised when the request is too big. */
export async function fitHistory(i: FitHistoryInput): Promise<FittedHistory> {
    const covered = i.summary !== undefined && i.summaryUpTo !== undefined ? i.summaryUpTo : -1;
    const live = i.messages.filter((m) => m.index > covered);
    const keepsSummary = (summary: string | undefined, rest: AiStoredMessage[]): FittedHistory => {
        const messages = toModelMessages(rest, i.providerType);
        const out = summary ? withSummary(messages, summary) : messages;
        return { messages: out, ...(summary !== undefined ? { summary } : {}), ...(summary !== undefined && covered >= 0 ? { summaryUpTo: covered } : {}) };
    };
    const summaryChars = i.summary?.length ?? 0;
    const total = (rest: AiStoredMessage[]) => estimateTokens(summaryChars + rest.reduce((n, m) => n + charsOf(m), 0)) + (i.overheadTokens ?? 0);
    const limit = i.contextWindow * SUMMARISE_AT;
    if (!i.force && total(live) <= limit) return keepsSummary(i.summary, live);
    // The turn boundaries: the positions in `live` where a user message starts
    const starts = live.map((m, at) => (m.role === 'user' ? at : -1)).filter((at) => at > 0);
    // Cut the oldest turns until what is left is small enough; the newest turn always stays
    // A forced cut (the provider said the request is too long) goes to at most half of what there is, even where it is under the usual target
    const target = i.force ? Math.min(i.contextWindow * SUMMARISE_TO, total(live) / 2) : i.contextWindow * SUMMARISE_TO;
    let cut = -1;
    for (const at of starts) {
        cut = at;
        if (total(live.slice(at)) <= target) break;
    }
    if (cut <= 0) return keepsSummary(i.summary, live);
    const gone = live.slice(0, cut);
    const kept = live.slice(cut);
    const summary = (await i.summarise(transcript(gone, i.summary))).trim();
    if (!summary) return keepsSummary(i.summary, live);
    const upTo = gone[gone.length - 1].index;
    return { messages: withSummary(toModelMessages(kept, i.providerType), summary), summary, summaryUpTo: upTo };
}
