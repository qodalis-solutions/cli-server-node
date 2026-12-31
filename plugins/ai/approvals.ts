/** When a tool call asks the person first (spec section 5.1) and what an approval is bound to (5.2). Pure; the vectors file holds the cases. */
import { createHash } from 'crypto';
import type { AiApproval, AiToolClass } from './model';
import { redactDeep } from './results';
import { matchesList } from './tool-list';

/** The shell tools that always ask and can never be granted for a conversation (`shell_read` only reads). */
export const SHELL_ASK_TOOLS = ['shell_run', 'shell_start', 'shell_stop'];

export interface ApprovalDecision {
    action: 'run' | 'ask';
    /** The person may approve it for the rest of the conversation: only in rule 6 (a grant never applies to a tool in `alwaysAsk`, rule 3 comes first). */
    canGrant: boolean;
}

/** The six rules, in order: the shell tools ask; destructive asks; `alwaysAsk` asks; read runs; a granted change runs; otherwise ask. */
export function decideApproval(i: { tool: string; cls: AiToolClass; alwaysAsk: readonly string[]; grants: readonly string[] }): ApprovalDecision {
    if (SHELL_ASK_TOOLS.includes(i.tool)) return { action: 'ask', canGrant: false };
    if (i.cls === 'destructive') return { action: 'ask', canGrant: false };
    if (matchesList(i.tool, i.alwaysAsk)) return { action: 'ask', canGrant: false };
    if (i.cls === 'read') return { action: 'run', canGrant: false };
    if (i.cls === 'change' && i.grants.includes(i.tool)) return { action: 'run', canGrant: false };
    return { action: 'ask', canGrant: true };
}

/** Whether the person may approve this tool for the rest of the conversation: the one expression the decision, the `approval` event and the conversation view all use. */
export function canGrantApproval(tool: string, cls: AiToolClass, alwaysAsk: readonly string[]): boolean {
    return decideApproval({ tool, cls, alwaysAsk, grants: [] }).canGrant;
}

/** An approval as a client sees it, in the stream's `approval` event and in the conversation view: the arguments redacted, never the hash or the owner. */
export function approvalView(approval: AiApproval, canGrant: boolean) {
    return {
        id: approval.id,
        callId: approval.callId,
        tool: approval.tool,
        args: redactDeep(approval.args),
        class: approval.class,
        ...(approval.preview ? { preview: approval.preview } : {}),
        canGrant,
        status: approval.status,
    };
}

/** The canonical JSON of a value: object keys sorted (by code unit) at every depth, arrays in order, no whitespace; a key with an undefined value is left out. */
export function canonicalJson(value: unknown): string {
    if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v === undefined ? null : v)).join(',')}]`;
    if (value !== null && typeof value === 'object') {
        const object = value as Record<string, unknown>;
        const keys = Object.keys(object).filter((k) => object[k] !== undefined && typeof object[k] !== 'function').sort();
        return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(object[k])}`).join(',')}}`;
    }
    return JSON.stringify(value) ?? 'null';
}

/** SHA-256 (lowercase hex) of the canonical JSON of the arguments: what an approval is bound to. */
export function argsHash(args: Record<string, unknown>): string {
    return createHash('sha256').update(canonicalJson(args), 'utf8').digest('hex');
}
