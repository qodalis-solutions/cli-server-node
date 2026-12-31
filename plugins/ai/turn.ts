/**
 * The conversation turn of the AI assistant (spec sections 4.3 and 5): calls the model provider, runs the server's tools in process through the tool
 * service, asks the person before a change, and writes one ordered event stream per conversation.
 *
 * A turn runs as the identity the conversation stores (`identity.ts`), asked again before every model call and tool call; it is owned by one copy of the
 * server through a lease (`lease.ts`); a graceful shutdown leaves it `restarting` and a crash leaves it `running` with a dead lease, for another copy to
 * take over.
 *
 * What is not here: the title, the summary of a long history and the HTTP API (later tasks).
 */
import { randomUUID } from 'crypto';
import { redactSecretValues, type CliOutputBlock, type QdCaller, type QdToolOrigin } from '@qodalis/server-abstractions';
import { approvalView, argsHash, canonicalJson, canGrantApproval, decideApproval } from './approvals';
import { utcDayRange, utcMonthRange } from './budget';
import { BUILTIN_NAMES, BUILTIN_TOOLS, BUNDLED_GUIDE, mergeLoaded, mergePreloaded, preloadNames, runBuiltin, type GuideTopic } from './builtin-tools';
import { OWN_SETTINGS_MESSAGE, targetsOwnSettings } from './guard';
import { AiIdentity, type QdServerAuthContext } from './identity';
import { AI_DECIDED_EVENT, AI_STOP_EVENT, type AiLease } from './lease';
import {
    AiProviderError,
    billableTokens,
    type AiApproval,
    type AiCapabilities,
    type AiChatEvent,
    type AiChatRequest,
    type AiConversation,
    type AiMessage,
    type AiModelInfo,
    type AiPart,
    type AiStoredMessage,
    type AiToolClass,
    type AiToolResult,
    type AiUsage,
    type IQdAiProvider,
} from './model';
import type { AiProviders } from './providers';
import type { AiStore } from './store';
import { MAX_LISTED_TOOLS, filterVisible, selectTools, type AiToolInfo } from './tool-list';
import { truncateMiddle } from './truncate';
import type { QdResolvedConnection } from '@qodalis/server-abstractions';
import { SENTENCES } from './sentences';
import { AiError } from './errors';
import { buildInstructions, type AiPageContext, type InstructionsInput, type ServerInfo } from './instructions';
import type { AiCompletion } from './completion';
import { budgetProblem } from './budget';
import * as titles from './title';
import { EVENT_BLOCKS_LIMIT, EVENT_RESULT_LIMIT, MODEL_RESULT_LIMIT, STORED_RESULT_LIMIT, cutToBytes, isPlainObject, redactDeep, restoreMasked } from './results';
import type { CallOutcome, PendingCall, RawResult, ResolvedModel, Run, RunnerCtx } from './runner-context';
import * as modelStep from './model-step';
import * as ownership from './ownership';
import * as results from './results';

export { EVENT_RESULT_LIMIT, MODEL_RESULT_LIMIT, STORED_RESULT_LIMIT } from './results';

/** A function that moved out of the runner, as the runner calls it: without its first parameter, the context. */
type Bound<F> = F extends (c: never, ...a: infer R) => infer T ? (...a: R) => T : never;

export { AiError };

/** The settings of the plugin the turn reads (every call reads them again, so a change applies to the next call). */
export interface AiSettings {
    /** The assistant model; empty: not configured. */
    model: string;
    /** The model for titles, summaries and short completions; empty: the assistant model. */
    smallModel?: string;
    effort?: 'off' | 'low' | 'medium' | 'high';
    /** The manual models of the settings (they win over the provider's list). */
    models: AiModelInfo[];
    /** Text the administrator adds to the instructions. */
    instructions: string;
    tools: string[];
    exclude: string[];
    alwaysAsk: string[];
    shell: boolean;
    maxSteps: number;
    /** 0: no limit. */
    dailyTokensPerUser: number;
    /** 0: no limit. */
    monthlyTokens: number;
}

export type { AiPageContext, InstructionsInput, ServerInfo };

/** The tool service as the turn uses it (the plugin service `tools`, `QdTools` of the server). */
export interface AiToolService {
    list(caller: QdCaller): Promise<AiToolInfo[]>;
    classify(caller: QdCaller, name: string, args: Record<string, unknown>): Promise<AiToolClass>;
    validate(caller: QdCaller, name: string, args: Record<string, unknown>): Promise<string | undefined>;
    preview(caller: QdCaller, name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<{ blocks: CliOutputBlock[] } | undefined>;
    call(
        caller: QdCaller,
        name: string,
        args: Record<string, unknown>,
        options?: { signal?: AbortSignal; origin?: QdToolOrigin },
    ): Promise<{ text: string; structured?: Record<string, unknown>; blocks?: CliOutputBlock[]; isError: boolean }>;
}

/** What the plugin audits itself: `ai.approval.approved` and `ai.approval.denied` (the action is audited by its feature, marked by the origin). */
export interface AiAuditEvent {
    action: 'ai.approval.approved' | 'ai.approval.denied';
    conversationId: string;
    tool: string;
    argsHash: string;
    /** The class of the arguments that were approved. */
    class: AiToolClass;
    userId: string;
    userName: string;
}

export interface AiTurnDeps {
    store: AiStore;
    tools: AiToolService;
    providers: AiProviders;
    settings: () => AiSettings;
    connection: () => QdResolvedConnection | undefined;
    now?: () => Date;
    /** How long a model call may stay silent before the turn gives up (default 2 minutes). */
    idleTimeoutMs?: number;
    /** The wait before try `attempt + 1` of a model call (default: what the provider says, else 1 s, 2 s, 4 s...). */
    retryDelayMs?: (attempt: number, error: AiProviderError) => number;
    /** The operator guide the tools `guide_search` and `guide_read` read (default: the one bundled with the plugin). */
    guide?: readonly GuideTopic[];
    /** The system text of a model call (default: {@link buildInstructions}). */
    instructions?: (input: InstructionsInput) => string;
    /** What the instructions say of the server (name, version, installed plugins); default: nothing known. */
    serverInfo?: (caller: QdCaller) => ServerInfo | Promise<ServerInfo>;
    /** The model calls without tools the turn makes itself: the title and the summary of a long history. Without it there is neither. */
    completion?: AiCompletion;
    /** Called after every event written to a conversation (the stream wakes its readers, the Console is told the list changed). */
    onEvent?: (conversationId: string, type: string) => void;
    audit?: (event: AiAuditEvent) => void;
    /** Where unexpected failures are logged (conversation id and the error, never message content, arguments or results). */
    logger?: { error(message: string): void; debug(message: string): void };
    /** Who a turn runs as (default: a server without an auth provider, everything is the stored context of the request). */
    identity?: AiIdentity;
    /** The ownership of running conversations; without it the runner owns nothing (tests, a single process). */
    lease?: AiLease;
    /** The server's event bus: a `stop` on a copy that does not run the turn reaches the copy that does. */
    bus?: AiEventBus;
    /** The shell runner: a turn whose identity ended stops the background commands its conversation started. */
    shell?: { stopStartedBy(origin: QdToolOrigin): Promise<number> };
    /** How long tool calls may finish after a graceful shutdown began (default 10 s). */
    shutdownGraceMs?: number;
}

/** The part of the server's event bus the runner uses. */
export interface AiEventBus {
    publish(type: string, data?: Record<string, unknown>): Promise<void>;
    subscribe(pattern: string, handler: (event: { data: Record<string, unknown> }) => unknown): () => void;
}

/** The most turns one person may have running at once. */
export const MAX_TURNS_PER_USER = 2;
const MAX_CONTEXT_BYTES = 2048;
const DEFAULT_IDLE_TIMEOUT_MS = 120_000;

/** The identity of the turn ended (the session, the token or the access): the turn stops with `identity_ended`. */
class IdentityEnded extends Error {
    constructor() {
        super('identity_ended');
        this.name = 'IdentityEnded';
    }
}

type EndStatus = 'completed' | 'stopped' | 'limit' | 'error';
const jsonSafe = <T>(value: T): T => (value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T));
const ordinal = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** The description of a tool as one short line. */
function titleOf(description: string): string {
    const line = description.split('\n').map((l) => l.trim()).find(Boolean) ?? '';
    return line.length > 120 ? `${line.slice(0, 119)}…` : line;
}

/** The key of a call in the failures of a turn: the tool name and the canonical JSON of its arguments. */
const callKey = (name: string, args: unknown): string => `${name} ${canonicalJson(args)}`;

/** A call that ended in an error (its own, or a refusal of it: arguments, unknown tool) is remembered for the rest of the turn (the first 500 characters of the error). */
function rememberFailure(run: Run, name: string, args: unknown, raw: RawResult): void {
    // A stop or a cancel is not the failure of the call
    if (!raw.isError || run.controller.signal.aborted) return;
    (run.failed ??= new Map()).set(callKey(name, args), raw.text.length > 500 ? raw.text.slice(0, 500) : raw.text);
}

/** A call that ran and succeeded and is not a read changed something: what failed earlier in the turn may work now, so the turn forgets its failures. */
function forgetFailuresAfterChange(run: Run, cls: AiToolClass, raw: RawResult): void {
    if (!raw.isError && cls !== 'read') run.failed?.clear();
}

/** The turn runner: one per plugin; every method works on the conversations of the store. */
export class AiTurnRunner {
    private readonly runs = new Map<string, Run>();
    private readonly locks = new Map<string, Promise<unknown>>();
    private readonly now: () => Date;
    private readonly idleTimeoutMs: number;
    private readonly guide: readonly GuideTopic[];
    private readonly identity: AiIdentity;
    private readonly unsubscribe: Array<() => void> = [];
    /** A graceful shutdown began on this runner: no run starts. */
    private halting = false;
    /** The work after a turn that nobody waits for (the title): `idle` and `dispose` wait for it. */
    private readonly background = new Set<Promise<void>>();
    private readonly backgroundAbort = new AbortController();

    private track(work: Promise<void>): void {
        const tracked = work.catch(() => undefined).finally(() => this.background.delete(tracked));
        this.background.add(tracked);
    }

    private shuttingDown(): boolean {
        return this.halting || this.deps.lease?.closing === true;
    }


    private readonly modelCall: Bound<typeof modelStep.modelCall> = (...a) => (modelStep.modelCall as (c: RunnerCtx, ...a: unknown[]) => never)(this.ctx, ...a) as never;
    private readonly afterCall: Bound<typeof modelStep.afterCall> = (...a) => (modelStep.afterCall as (c: RunnerCtx, ...a: unknown[]) => never)(this.ctx, ...a) as never;
    private readonly storeAssistant: Bound<typeof modelStep.storeAssistant> = (...a) => (modelStep.storeAssistant as (c: RunnerCtx, ...a: unknown[]) => never)(this.ctx, ...a) as never;
    private readonly stream: Bound<typeof modelStep.stream> = (...a) => (modelStep.stream as (c: RunnerCtx, ...a: unknown[]) => never)(this.ctx, ...a) as never;
    private readonly nextWithin: Bound<typeof modelStep.nextWithin> = (...a) => (modelStep.nextWithin as (c: RunnerCtx, ...a: unknown[]) => never)(this.ctx, ...a) as never;
    private readonly take: Bound<typeof modelStep.take> = (...a) => (modelStep.take as (c: RunnerCtx, ...a: unknown[]) => never)(this.ctx, ...a) as never;
    private readonly recordUsage: Bound<typeof modelStep.recordUsage> = (...a) => (modelStep.recordUsage as (c: RunnerCtx, ...a: unknown[]) => never)(this.ctx, ...a) as never;
    private readonly sleep: Bound<typeof modelStep.sleep> = (...a) => (modelStep.sleep as (c: RunnerCtx, ...a: unknown[]) => never)(this.ctx, ...a) as never;
    private readonly buildRequest: Bound<typeof modelStep.buildRequest> = (...a) => (modelStep.buildRequest as (c: RunnerCtx, ...a: unknown[]) => never)(this.ctx, ...a) as never;
    private readonly toModelMessages: Bound<typeof modelStep.toModelMessages> = (...a) => (modelStep.toModelMessages as (c: RunnerCtx, ...a: unknown[]) => never)(this.ctx, ...a) as never;
    private readonly notOurs: Bound<typeof ownership.notOurs> = (...a) => (ownership.notOurs as (c: RunnerCtx, ...a: unknown[]) => never)(this.ctx, ...a) as never;
    private readonly lose: Bound<typeof ownership.lose> = (...a) => (ownership.lose as (c: RunnerCtx, ...a: unknown[]) => never)(this.ctx, ...a) as never;
    private readonly suspend: Bound<typeof ownership.suspend> = (...a) => (ownership.suspend as (c: RunnerCtx, ...a: unknown[]) => never)(this.ctx, ...a) as never;
    private readonly halt: Bound<typeof ownership.halt> = (...a) => (ownership.halt as (c: RunnerCtx, ...a: unknown[]) => never)(this.ctx, ...a) as never;
    private readonly takenInterrupted: Bound<typeof ownership.takenInterrupted> = (...a) => (ownership.takenInterrupted as (c: RunnerCtx, ...a: unknown[]) => never)(this.ctx, ...a) as never;
    private readonly takenRestarted: Bound<typeof ownership.takenRestarted> = (...a) => (ownership.takenRestarted as (c: RunnerCtx, ...a: unknown[]) => never)(this.ctx, ...a) as never;
    private readonly endIdentity: Bound<typeof ownership.endIdentity> = (...a) => (ownership.endIdentity as (c: RunnerCtx, ...a: unknown[]) => never)(this.ctx, ...a) as never;
    private readonly storeResult: Bound<typeof results.storeResult> = (...a) => (results.storeResult as (c: RunnerCtx, ...a: unknown[]) => never)(this.ctx, ...a) as never;
    private readonly closeOpenCalls: Bound<typeof results.closeOpenCalls> = (...a) => (results.closeOpenCalls as (c: RunnerCtx, ...a: unknown[]) => never)(this.ctx, ...a) as never;
    private readonly ctx: RunnerCtx;

    constructor(private readonly deps: AiTurnDeps) {
        this.now = deps.now ?? (() => new Date());
        this.idleTimeoutMs = deps.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
        this.guide = deps.guide ?? BUNDLED_GUIDE;
        this.identity =
            deps.identity ?? new AiIdentity({ anonymous: () => ({ userId: 'anonymous', userName: 'Anonymous', permissions: ['*'] }), now: this.now });
        // The parts of the runner that live in their own files get what they need through this object (runner-context.ts)
        const self = this;
        this.ctx = {
            deps,
            runs: this.runs,
            identity: this.identity,
            idleTimeoutMs: this.idleTimeoutMs,
            background: this.backgroundAbort.signal,
            get halting() {
                return self.halting;
            },
            set halting(value: boolean) {
                self.halting = value;
            },
            stamp: () => this.stamp(),
            emit: (id, type, data) => this.emit(id, type, data),
            locked: (id, fn) => this.locked(id, fn),
            halted: (run) => this.halted(run),
            callerOf: (run) => this.callerOf(run),
            owner: () => this.owner(),
            letGo: () => this.letGo(),
            release: (run) => this.release(run),
            claim: (id, caller, limit) => this.claim(id, caller, limit),
            launch: (run, resume) => this.launch(run, resume),
            resolveModel: (settings) => this.resolveModel(settings),
            visibleTools: (run) => this.visibleTools(run),
            guide: this.guide,
            afterCall: this.afterCall,
            buildRequest: this.buildRequest,
            modelCall: this.modelCall,
            nextWithin: this.nextWithin,
            recordUsage: this.recordUsage,
            sleep: this.sleep,
            storeAssistant: this.storeAssistant,
            stream: this.stream,
            take: this.take,
            toModelMessages: this.toModelMessages,
            endIdentity: this.endIdentity,
            halt: this.halt,
            lose: this.lose,
            notOurs: this.notOurs,
            suspend: this.suspend,
            takenInterrupted: this.takenInterrupted,
            takenRestarted: this.takenRestarted,
            closeOpenCalls: this.closeOpenCalls,
            storeResult: this.storeResult,
        };
        deps.lease?.bind({
            running: () => [...this.runs.keys()],
            lost: (id) => this.lose(id),
            interrupted: (conversation) => this.takenInterrupted(conversation),
            restarted: (conversation) => this.takenRestarted(conversation),
            halt: () => this.halt(),
        });
        if (deps.bus) {
            this.unsubscribe.push(
                deps.bus.subscribe(AI_STOP_EVENT, (event) => {
                    const id = event.data?.conversationId;
                    // Only the copy that runs the turn answers
                    if (typeof id === 'string' && this.runs.has(id)) void this.stop(id).catch(() => undefined);
                }),
                // A decision made anywhere: if the conversation waited for it alone and nobody runs it, one copy (the first to write) resumes it
                deps.bus.subscribe(AI_DECIDED_EVENT, (event) => {
                    const id = event.data?.conversationId;
                    const userId = event.data?.userId;
                    if (typeof id !== 'string' || typeof userId !== 'string' || this.runs.has(id)) return;
                    void this.resumeIfSettled(id, { userId, userName: '', permissions: [] }).catch(() => undefined);
                }),
            );
        }
    }

    // ---- the entry points -------------------------------------------------------------------------------------------------------------------------

    /** Step 1: checks, stores the person's message and starts the turn, which goes on without the request. `seq` is the number of the `turn` event. */
    async send(conversationId: string, caller: QdCaller, message: { text: string; attachments?: AiPart[]; context?: AiPageContext; language?: string }): Promise<{ turnId: string; seq: number }> {
        const conversation = await this.ownedConversation(conversationId, caller);
        const settings = this.deps.settings();
        const model = await this.resolveModel(settings);
        const attachments = message.attachments ?? [];
        if (!message.text.trim() && attachments.length === 0) throw new AiError('bad_request', 'The message is empty.', 400);
        if (message.context !== undefined && Buffer.byteLength(JSON.stringify(message.context), 'utf8') > MAX_CONTEXT_BYTES) throw new AiError('bad_request', 'The page context is over 2 KiB.', 400);
        // From here to the registration nothing awaits, so two sends cannot both pass the checks
        // A restarting turn belongs to the copy that takes it over: a message now would leave its call without a result
        if (conversation.status === 'running' || conversation.status === 'restarting') throw new AiError('turn_running', 'The conversation is already running a turn.', 409);
        const run = this.claim(conversationId, caller);
        try {
            const blocked = await this.budgetProblem(caller.userId);
            if (blocked) throw new AiError(blocked.code, blocked.message, 429);
            await this.locked(conversationId, async () => {
                const current = (await this.deps.store.conversations.get(conversationId))!;
                if (current.status === 'restarting') throw new AiError('turn_running', 'The conversation is already running a turn.', 409);
                const started = await this.deps.store.conversations.update(
                    conversationId,
                    { status: 'running', providerType: model.provider.type, model: settings.model, auth: this.storedAuth(caller), ...this.deps.lease?.fields(), updatedAt: this.stamp() },
                    { status: current.status },
                );
                if (!started) throw new AiError('turn_running', 'The conversation is already running a turn.', 409);
                if (current.status === 'waiting_approval' || current.status === 'interrupted') {
                    // A call decided but not run yet gets its own sentence and its approval a truthful end: it never ran
                    await this.closeOpenCalls(conversationId, (a) => this.supersededText(a), { expireApproved: true });
                    await this.deps.store.approvals.expire(conversationId);
                }
                await this.deps.store.messages.append({
                    id: randomUUID(),
                    conversationId,
                    role: 'user',
                    parts: [{ kind: 'text', text: message.text }, ...attachments],
                    ...(message.context !== undefined || message.language ? { context: { ...message.context, ...(message.language ? { language: message.language } : {}) } } : {}),
                    createdAt: this.stamp(),
                });
            });
        } catch (error) {
            this.release(run);
            // A decision that arrived while this send held the run slot could not resume the turn: a conversation never stays waiting with nothing pending
            await this.resumeIfSettled(conversationId, caller).catch(() => undefined);
            throw error;
        }
        const seq = await this.emit(conversationId, 'turn', { turnId: run.turnId });
        this.launch(run, false);
        return { turnId: run.turnId, seq };
    }

    /**
     * Goes on with an interrupted conversation (the person's next request brings a fresh identity): decided approvals run, approvals still pending make it
     * wait again, and the model is called again. The conversation is then `running` and owned by this copy.
     */
    async continue(conversationId: string, caller: QdCaller): Promise<{ turnId: string; seq: number }> {
        const conversation = await this.ownedConversation(conversationId, caller);
        if (conversation.status === 'running' || conversation.status === 'restarting') throw new AiError('turn_running', 'The conversation is already running a turn.', 409);
        if (conversation.status !== 'interrupted') throw new AiError('bad_request', 'The conversation has nothing to continue.', 400);
        const settings = this.deps.settings();
        const model = await this.resolveModel(settings);
        const run = this.claim(conversationId, caller);
        try {
            const blocked = await this.budgetProblem(caller.userId);
            if (blocked) throw new AiError(blocked.code, blocked.message, 429);
            const started = await this.deps.store.conversations.update(
                conversationId,
                { status: 'running', providerType: model.provider.type, model: settings.model, auth: this.storedAuth(caller), ...this.deps.lease?.fields(), updatedAt: this.stamp() },
                { status: 'interrupted' },
            );
            if (!started) throw new AiError('turn_running', 'The conversation is already running a turn.', 409);
        } catch (error) {
            this.release(run);
            throw error;
        }
        const seq = await this.emit(conversationId, 'turn', { turnId: run.turnId });
        this.launch(run, true);
        return { turnId: run.turnId, seq };
    }

    /** The auth context of a request as the conversation stores it. */
    private storedAuth(caller: QdCaller): Record<string, unknown> {
        return this.identity.capture(caller as unknown as QdServerAuthContext) as unknown as Record<string, unknown>;
    }

    /** What a call that was waiting for a decision when the person wrote again is told, by what became of its approval. */
    private supersededText(approval: AiApproval | undefined): string {
        if (approval?.status === 'approved') return SENTENCES.supersededDecided;
        if (approval?.status === 'denied') return approval.reason ? `${SENTENCES.declined} Reason: ${approval.reason}` : SENTENCES.declined;
        return SENTENCES.superseded;
    }

    /** A `waiting_approval` conversation whose approvals are all decided and that has no run (a send took the slot and failed): resumes it. */
    private resumeIfSettled(conversationId: string, caller: QdCaller): Promise<void> {
        return this.locked(conversationId, async () => {
            const conversation = await this.deps.store.conversations.get(conversationId);
            if (conversation?.status !== 'waiting_approval' || (await this.deps.store.approvals.pending(conversationId)).length > 0) return;
            let run: Run;
            try {
                run = this.claim(conversationId, caller, false);
            } catch {
                return;
            }
            const resumed = await this.deps.store.conversations.update(conversationId, { status: 'running', ...this.deps.lease?.fields(), updatedAt: this.stamp() }, { status: 'waiting_approval' });
            if (!resumed) return this.release(run);
            this.launch(run, true);
        });
    }

    /** Decides a pending approval. When it was the last one of the batch the turn goes on (the work continues without the request). */
    async decide(
        conversationId: string,
        approvalId: string,
        caller: QdCaller,
        d: { decision: 'approve' | 'deny'; scope?: 'once' | 'conversation'; args?: Record<string, unknown>; reason?: string },
    ): Promise<void> {
        await this.ownedConversation(conversationId, caller);
        // Nothing is recorded that this copy could not go on with: the approval stays pending and the person decides again on the next copy
        if (this.shuttingDown()) throw new AiError('shutting_down', 'The server is restarting. Try again in a moment.', 503);
        const approval = await this.deps.store.approvals.get(approvalId);
        if (!approval || approval.conversationId !== conversationId) throw new AiError('not_found', 'Approval not found.', 404);
        if (approval.status !== 'pending') throw new AiError('approval_stale', 'The approval was already decided.', 409);
        const settings = this.deps.settings();
        const approving = d.decision === 'approve';
        let edited: { args: Record<string, unknown>; argsHash: string; class: AiToolClass } | undefined;
        if (approving && d.args !== undefined) {
            if (!isPlainObject(d.args)) throw new AiError('bad_request', SENTENCES.notAnObject, 400);
            // The view showed the arguments redacted: a value sent back as it was shown is the original again
            const args = restoreMasked(d.args, approval.args) as Record<string, unknown>;
            if (targetsOwnSettings(approval.tool, args)) throw new AiError('bad_request', OWN_SETTINGS_MESSAGE, 400);
            const invalid = BUILTIN_NAMES.includes(approval.tool) ? undefined : await this.deps.tools.validate(caller, approval.tool, args).catch(() => SENTENCES.unknownTool);
            if (invalid) throw new AiError('bad_request', `Invalid arguments for tool ${approval.tool}: ${invalid}`, 400);
            // The class of the arguments that will run, not of the ones the model sent
            const cls: AiToolClass = BUILTIN_NAMES.includes(approval.tool) ? 'read' : await this.deps.tools.classify(caller, approval.tool, args).catch(() => 'destructive' as const);
            edited = { args, argsHash: argsHash(args), class: cls };
        }
        const approvedClass = edited?.class ?? approval.class;
        if (approving && d.scope === 'conversation' && !canGrantApproval(approval.tool, approvedClass, settings.alwaysAsk)) {
            throw new AiError('bad_request', 'This call cannot be approved for the whole conversation.', 400);
        }
        await this.locked(conversationId, async () => {
            // Take the conversation's run slot first (nothing awaits between the check and the claim), so a send cannot start a second run in the
            // gaps below; a run that is already there picks the decision up at the end of its batch
            let reserved: Run | undefined;
            try {
                reserved = this.claim(conversationId, caller, false);
            } catch {
                reserved = undefined;
            }
            let resuming: Run | undefined;
            try {
                if (reserved && (await this.deps.store.approvals.pending(conversationId)).every((a) => a.id === approvalId) && this.activeTurnsOf(caller.userId) - 1 >= MAX_TURNS_PER_USER) {
                    throw new AiError('too_many_turns', 'You already have two turns running.', 429);
                }
                resuming = await this.record(conversationId, approvalId, approval, caller, d, edited, reserved);
            } finally {
                if (reserved && reserved !== resuming) this.release(reserved);
            }
            if (resuming) this.launch(resuming, true);
        });
    }

    /** Records the decision under the lock; the run to start when it was the last one of the batch (and a slot was reserved). */
    private async record(
        conversationId: string,
        approvalId: string,
        approval: AiApproval,
        caller: QdCaller,
        d: { decision: 'approve' | 'deny'; scope?: 'once' | 'conversation'; reason?: string },
        edited: { args: Record<string, unknown>; argsHash: string; class: AiToolClass } | undefined,
        reserved: Run | undefined,
    ): Promise<Run | undefined> {
        const approving = d.decision === 'approve';
        const decided = await this.deps.store.approvals.decide(approvalId, {
            status: approving ? 'approved' : 'denied',
            ...(approving ? { scope: d.scope ?? 'once' } : {}),
            ...(d.reason ? { reason: d.reason } : {}),
            decidedBy: caller.userId,
            decidedAt: this.stamp(),
            ...(edited ?? {}),
        });
        if (!decided) throw new AiError('approval_stale', 'The approval was already decided.', 409);
        if (approving && d.scope === 'conversation') {
            const current = (await this.deps.store.conversations.get(conversationId))!;
            if (!current.grants.includes(approval.tool)) await this.deps.store.conversations.update(conversationId, { grants: [...current.grants, approval.tool] });
        }
        this.deps.audit?.({
            action: approving ? 'ai.approval.approved' : 'ai.approval.denied',
            conversationId,
            tool: approval.tool,
            argsHash: edited?.argsHash ?? approval.argsHash,
            class: edited?.class ?? approval.class,
            userId: caller.userId,
            userName: caller.userName,
        });
        await this.emit(conversationId, 'approval-decided', { approvalId, status: approving ? 'approved' : 'denied' });
        // The identity of the turn is the one of the person's last request on it (the decision is one)
        await this.deps.store.conversations.update(conversationId, { auth: this.storedAuth(caller) });
        // Announced so that a copy that owns the turn, or one that can resume it, hears of it
        void this.deps.bus?.publish(AI_DECIDED_EVENT, { conversationId, userId: caller.userId }).catch(() => undefined);
        // A run that is still busy with the batch picks the decision up when the batch ends; otherwise the last decision resumes the turn
        if (!reserved || (await this.deps.store.approvals.pending(conversationId)).length > 0) return undefined;
        const resumed = await this.deps.store.conversations.update(conversationId, { status: 'running', ...this.deps.lease?.fields(), updatedAt: this.stamp() }, { status: 'waiting_approval' });
        return resumed ? reserved : undefined;
    }

    /** Stops the running turn (the provider call and the tools see their signal abort) and waits until it has ended; a conversation that waits for approvals is closed. */
    async stop(conversationId: string): Promise<void> {
        const run = this.runs.get(conversationId);
        if (run) {
            run.controller.abort();
            await run.promise;
            // A decision that holds the slot starts its run only now: that run sees the abort, and nothing approved runs
            await this.locks.get(conversationId);
            if (this.runs.get(conversationId) === run) await run.promise;
            return;
        }
        await this.locked(conversationId, async () => {
            const conversation = await this.deps.store.conversations.get(conversationId);
            if (conversation?.status === 'running' && this.deps.bus) {
                // The turn runs on another copy: it stops it
                await this.deps.bus.publish(AI_STOP_EVENT, { conversationId }).catch(() => undefined);
                return;
            }
            if (conversation?.status !== 'waiting_approval') return;
            await this.closeOpenCalls(conversationId, SENTENCES.stopped, { expireApproved: true });
            await this.deps.store.approvals.expire(conversationId);
            await this.deps.store.conversations.update(conversationId, { status: 'idle', updatedAt: this.stamp() });
            await this.emit(conversationId, 'done', { status: 'stopped' });
        });
    }

    /** Resolves when no turn of the conversation is running (the tests wait on it). */
    async idle(conversationId: string): Promise<void> {
        for (let run = this.runs.get(conversationId); run; run = this.runs.get(conversationId)) await run.promise;
        await this.locks.get(conversationId);
        while (this.background.size > 0) await Promise.all([...this.background]);
    }

    /** Aborts every running turn and waits for them: nothing keeps running (timers, provider calls) after it. */
    async dispose(): Promise<void> {
        for (const off of this.unsubscribe.splice(0)) off();
        const runs = [...this.runs.values()];
        for (const run of runs) run.controller.abort();
        this.backgroundAbort.abort();
        await Promise.all([...runs.map((r) => r.promise), ...this.background]);
        for (const run of runs) run.release?.();
    }

    // ---- runs --------------------------------------------------------------------------------------------------------------------------------------

    private stamp(): string {
        return this.now().toISOString();
    }

    /** The identity a turn runs as: the one place that reads it (`refresh` keeps it the person as they are now). */
    private callerOf(run: Run): QdCaller {
        return run.caller;
    }

    /**
     * Asks the identity stored on the conversation who the person is now (permissions as they are, no request). Nothing back: the identity ended and the
     * turn stops with `identity_ended`. Called before every model call and every tool call.
     */
    private async refresh(run: Run): Promise<void> {
        const stored = (await this.deps.store.conversations.get(run.conversationId))?.auth;
        // A conversation with no stored identity (made outside `send`) keeps the identity the run started with
        if (!AiIdentity.isStored(stored)) return;
        const caller = await this.identity.current(stored);
        if (!caller) throw new IdentityEnded();
        run.caller = caller;
    }

    private activeTurnsOf(userId: string): number {
        return [...this.runs.values()].filter((r) => r.userId === userId).length;
    }

    /**
     * The one place a run is registered: it refuses (nothing awaits between the check and the registration) when the conversation has a run or the person has
     * two running turns. `limit: false` skips the second check (decide checks it itself before it records a decision).
     */
    private claim(conversationId: string, caller: QdCaller, limit = true): Run {
        if (this.shuttingDown()) throw new AiError('shutting_down', 'The server is restarting. Try again in a moment.', 503);
        if (this.runs.has(conversationId)) throw new AiError('turn_running', 'The conversation is already running a turn.', 409);
        if (limit && this.activeTurnsOf(caller.userId) >= MAX_TURNS_PER_USER) throw new AiError('too_many_turns', 'You already have two turns running.', 429);
        const run: Run = {
            conversationId,
            userId: caller.userId,
            turnId: randomUUID(),
            caller,
            controller: new AbortController(),
            promise: Promise.resolve(),
            steps: 0,
            halt: new AbortController(),
            abandoned: false,
            lost: false,
        };
        this.runs.set(conversationId, run);
        run.release = this.deps.lease?.hold(conversationId);
        return run;
    }

    /** The run leaves the map and its lease is no longer renewed. */
    private release(run: Run): void {
        if (this.runs.get(run.conversationId) === run) this.runs.delete(run.conversationId);
        run.release?.();
    }

    /** The turn is not stopped or halted by anything else than itself: no new provider call or tool call may start. */
    private halted(run: Run): boolean {
        return run.halt.signal.aborted;
    }

    /** Starts the work of a registered run in the background; the run leaves the map when it ends. */
    private launch(run: Run, resume: boolean): void {
        run.promise = (async () => {
            try {
                if (resume) {
                    await this.settleDecided(run);
                    // Approvals still pending make the conversation wait; a call nobody will answer is closed so that the next request is valid
                    if (!this.halted(run) && !run.controller.signal.aborted) {
                        if (await this.endBatch(run)) return;
                        await this.closeOpenCalls(run.conversationId, SENTENCES.interrupted);
                    }
                }
                await this.loop(run, !resume);
            } catch (error) {
                if (error instanceof IdentityEnded) await this.endIdentity(run).catch((e) => this.crash(run, e));
                else await this.crash(run, error);
            } finally {
                this.release(run);
            }
        })();
    }

    /** An unexpected failure (a store that fails): end the turn as an error if it can still be written. */
    private async crash(run: Run, error: unknown): Promise<void> {
        this.deps.logger?.error(`ai: the turn of conversation ${run.conversationId} failed: ${(error as Error)?.message ?? error}`);
        try {
            await this.finish(run, 'error', 'internal_error', SENTENCES.internal);
        } catch {
            // the store is gone: the conversation stays as it is for the takeover of task A6
        }
    }

    /** Runs `fn` after the earlier work on the conversation: the end of a batch and a decision on its approvals never interleave. */
    private locked<T>(conversationId: string, fn: () => Promise<T>): Promise<T> {
        const previous = this.locks.get(conversationId) ?? Promise.resolve();
        const next = previous.then(fn, fn);
        const tail = next.then(
            () => undefined,
            () => undefined,
        );
        this.locks.set(conversationId, tail);
        void tail.then(() => {
            if (this.locks.get(conversationId) === tail) this.locks.delete(conversationId);
        });
        return next;
    }

    private async ownedConversation(conversationId: string, caller: QdCaller): Promise<AiConversation> {
        const conversation = await this.deps.store.conversations.get(conversationId);
        if (!conversation || conversation.userId !== caller.userId) throw new AiError('not_found', 'Conversation not found.', 404);
        return conversation;
    }

    /** The provider, the connection and the capabilities of the model of the settings; a model without tools cannot be the assistant. */
    private async resolveModel(settings: AiSettings): Promise<ResolvedModel> {
        const connection = this.deps.connection();
        const provider = connection ? this.deps.providers.forConnection(connection) : undefined;
        if (!connection || !provider || !settings.model.trim()) throw new AiError('not_configured', SENTENCES.notConfigured, 503);
        const models = await this.deps.providers.models(connection, settings.models).catch((error) => {
            this.deps.logger?.debug(`ai: the models of the connection could not be listed: ${(error as Error)?.message ?? error}`);
            return settings.models;
        });
        const capabilities = models.find((m) => m.id === settings.model)?.capabilities;
        if (capabilities && capabilities.tools === false) throw new AiError('capability_missing', 'The model of the assistant has no tools capability.', 400, { capability: 'tools' });
        return { provider, connection, capabilities };
    }

    // ---- events ------------------------------------------------------------------------------------------------------------------------------------

    private async emit(conversationId: string, type: string, data: unknown): Promise<number> {
        const seq = await this.deps.store.events.append(conversationId, type, jsonSafe(data));
        try {
            this.deps.onEvent?.(conversationId, type);
        } catch (error) {
            this.deps.logger?.debug(`ai: an event listener failed: ${(error as Error)?.message ?? error}`);
        }
        return seq;
    }

    // ---- the loop: steps 2 to 6 --------------------------------------------------------------------------------------------------------------------

    /** `preload`: a person's message started this turn (a turn that goes on after an approval, a `continue` or a takeover does not preload again). */
    private async loop(run: Run, preload: boolean): Promise<void> {
        for (;;) {
            if (this.halted(run)) return this.suspend(run);
            if (run.controller.signal.aborted) return this.finish(run, 'stopped');
            if (run.steps >= this.deps.settings().maxSteps) return this.finish(run, 'limit');
            await this.refresh(run);
            const used = await this.usedToday(run.userId);
            const blocked = await this.budgetProblem(run.userId, used);
            if (blocked) return this.finish(run, 'error', blocked.code, blocked.message);
            if (preload && run.steps === 0) await this.preloadTools(run);
            run.steps++;
            const outcome = await this.modelCall(run, used);
            run.nudging = false;
            if (outcome.kind === 'halted' || this.halted(run)) return this.suspend(run);
            if (outcome.kind === 'stopped') return this.finish(run, 'stopped');
            if (outcome.kind === 'error') return this.finish(run, 'error', outcome.code, outcome.message);
            if (outcome.kind === 'answer') return this.finish(run, 'completed');
            if (outcome.kind === 'empty') {
                run.nudged = true;
                run.nudging = true;
                continue;
            }
            await this.runCalls(run, outcome.calls);
            if (this.halted(run)) return this.suspend(run);
            if (run.controller.signal.aborted) return this.finish(run, 'stopped');
            if (await this.endBatch(run)) return;
            await this.settleDecided(run);
            if (this.halted(run)) return this.suspend(run);
        }
    }

    /** Ends the turn: the conversation is `idle` (written before the `done` event, so a client that reads on `done` sees it), then the event. */
    private async finish(run: Run, status: EndStatus, code?: string, message?: string): Promise<void> {
        await this.locked(run.conversationId, async () => {
            if (await this.notOurs(run)) return;
            if (status === 'stopped' || status === 'error') {
                await this.closeOpenCalls(run.conversationId, SENTENCES.stopped, { expireApproved: true });
                await this.deps.store.approvals.expire(run.conversationId);
            }
            if (!(await this.deps.store.conversations.update(run.conversationId, { status: 'idle', ...this.letGo(), updatedAt: this.stamp() }, this.owner()))) return this.lose(run.conversationId);
            await this.emit(run.conversationId, 'done', { status, ...(code ? { code } : {}), ...(message ? { message } : {}) });
            this.release(run);
        });
        // After the first completed turn the conversation gets its title (the turn is over for the person; this goes on in the background of the run)
        if (status === 'completed') this.track(titles.makeTitle(this.ctx, run));
    }

    /** What a write of this copy to a conversation it runs must find (its lease), and what it writes when it lets the conversation go. */
    private owner(): { ownerId: string } | undefined {
        return this.deps.lease?.expect();
    }

    private letGo(): { ownerId: null; leaseUntil: null } | Record<string, never> {
        return this.deps.lease ? { ownerId: null, leaseUntil: null } : {};
    }

    /**
     * Waits when an approval of the batch is pending. A decision another copy made between the read of the pending approvals and the write of
     * `waiting_approval` found the status `running` and could not resume: look again once the status is written, and go on when nothing is pending.
     */
    private async endBatch(run: Run): Promise<boolean> {
        if (!(await this.endBatchOnce(run))) return false;
        if (!run.lost) await this.resumeIfSettled(run.conversationId, run.caller).catch(() => undefined);
        return true;
    }

    /** True when the turn must wait: an approval of the batch is still pending (the run ends as `waiting_approval`). */
    private endBatchOnce(run: Run): Promise<boolean> {
        return this.locked(run.conversationId, async () => {
            if (await this.notOurs(run)) return true;
            if ((await this.deps.store.approvals.pending(run.conversationId)).length === 0) return false;
            if (!(await this.deps.store.conversations.update(run.conversationId, { status: 'waiting_approval', ...this.letGo(), updatedAt: this.stamp() }, this.owner()))) {
                this.lose(run.conversationId);
                return true;
            }
            await this.emit(run.conversationId, 'done', { status: 'waiting_approval' });
            this.release(run);
            return true;
        });
    }

    // ---- ownership: what the lease asks of the turn -----------------------------------------------------------------------------------------------

    // ---- budgets -----------------------------------------------------------------------------------------------------------------------------------

    private async usedToday(userId: string): Promise<number> {
        const day = utcDayRange(this.now());
        return this.deps.store.usage.sumBillable(userId, day.from.toISOString(), day.to.toISOString());
    }

    /** The budget that is used up: the person's day first, then the server's month. */
    private budgetProblem(userId: string, usedToday?: number): Promise<{ code: string; message: string } | undefined> {
        return budgetProblem({ store: this.deps.store, settings: this.deps.settings, now: this.now }, userId, usedToday);
    }

    // ---- steps 2 and 3: the request and the model call ---------------------------------------------------------------------------------------------

    private async visibleTools(run: Run): Promise<AiToolInfo[]> {
        const settings = this.deps.settings();
        return filterVisible(await this.deps.tools.list(this.callerOf(run)), settings);
    }

    // ---- step 4: the calls -------------------------------------------------------------------------------------------------------------------------

    private async runCalls(run: Run, calls: PendingCall[]): Promise<void> {
        for (const call of calls) {
            if (run.controller.signal.aborted || this.halted(run)) return;
            // The person as they are now, and the tools they may still use: a permission lost between two calls is lost for the next
            await this.refresh(run);
            await this.handleCall(run, call, await this.visibleTools(run));
        }
    }

    /** One call: refuse it, run it or ask for it, in the order of section 4.3 and 5.1. */
    private async handleCall(run: Run, call: PendingCall, visible: AiToolInfo[]): Promise<void> {
        if (await this.notOurs(run)) return;
        const settings = this.deps.settings();
        const builtin = BUILTIN_NAMES.includes(call.name);
        const info = builtin ? BUILTIN_TOOLS.find((t) => t.name === call.name) : visible.find((t) => t.name === call.name);
        // `own`: the refusal is the call's own failure (the same call fails the same way again), so the turn remembers it
        const refuse = async (text: string, args: unknown, own = true): Promise<void> => {
            if (own) rememberFailure(run, call.name, args, { text, isError: true });
            await this.emit(run.conversationId, 'tool-call', { callId: call.callId, name: call.name, title: info ? titleOf(info.description) : '', args: redactDeep(args), class: 'read' });
            await this.storeResult(run, call.callId, { text, isError: true });
        };
        if (call.duplicate) return refuse(SENTENCES.duplicate, call.args, false);
        // The same call that failed earlier in this turn, whatever made it fail, is not run again (nor asked about)
        const earlier = run.failed?.get(callKey(call.name, call.args));
        if (earlier !== undefined) return refuse(SENTENCES.repeatedCall.replace('{error}', () => earlier), call.args, false);
        if (!info) return refuse(SENTENCES.unknownTool, call.args);
        // A visible tool the model was not given in this step (the provider passed the call through): load it and have the model call it again
        if (!builtin && run.listed && !run.listed.has(call.name)) {
            if (!(await this.notOurs(run))) await this.loadTools(run.conversationId, [call.name]);
            return refuse(SENTENCES.toolLoaded.replace('{name}', () => call.name), call.args, false);
        }
        if (!isPlainObject(call.args)) return refuse(SENTENCES.notAnObject, call.args);
        const args = call.args;
        if (targetsOwnSettings(call.name, args)) return refuse(OWN_SETTINGS_MESSAGE, args);

        const caller = this.callerOf(run);
        if (!builtin) {
            const invalid = await this.deps.tools.validate(caller, call.name, args).catch((error) => (error as Error).message);
            if (invalid) return refuse(`Invalid arguments for tool ${call.name}: ${invalid}`, args);
        }
        const cls: AiToolClass = builtin ? 'read' : await this.deps.tools.classify(caller, call.name, args).catch(() => 'destructive' as const);
        const conversation = (await this.deps.store.conversations.get(run.conversationId))!;
        const decision = decideApproval({ tool: call.name, cls, alwaysAsk: settings.alwaysAsk, grants: conversation.grants });
        await this.emit(run.conversationId, 'tool-call', { callId: call.callId, name: call.name, title: titleOf(info.description), args: redactDeep(args), class: cls });
        if (decision.action === 'run') {
            const raw = await this.execute(run, call.name, args, visible);
            if (run.abandoned) return;
            rememberFailure(run, call.name, args, raw);
            forgetFailuresAfterChange(run, cls, raw);
            await this.storeResult(run, call.callId, raw);
            return;
        }
        await this.askApproval(run, call, args, cls, decision.canGrant, builtin);
    }

    /** Creates the approval with its preview (a failing preview is shown as its error and does not block it) and announces it. */
    private async askApproval(run: Run, call: PendingCall, args: Record<string, unknown>, cls: AiToolClass, canGrant: boolean, builtin: boolean): Promise<void> {
        let preview: unknown[] | undefined;
        if (!builtin) {
            try {
                preview = (await this.deps.tools.preview(this.callerOf(run), call.name, args, run.controller.signal))?.blocks;
            } catch (error) {
                preview = [{ type: 'callout', tone: 'danger', value: `The preview failed: ${(error as Error)?.message ?? error}` }];
            }
        }
        if (await this.notOurs(run)) return;
        const approval: AiApproval = {
            id: randomUUID(),
            conversationId: run.conversationId,
            callId: call.callId,
            tool: call.name,
            args,
            argsHash: argsHash(args),
            class: cls,
            ...(preview ? { preview: redactDeep(jsonSafe(preview)) } : {}),
            status: 'pending',
        };
        await this.deps.store.approvals.create(approval);
        await this.emit(run.conversationId, 'approval', approvalView(approval, canGrant));
    }

    /** Runs a tool: a built-in in process, a server tool through the tool service as the person, marked with the origin of the assistant. */
    private async execute(run: Run, name: string, args: Record<string, unknown>, visible: AiToolInfo[]): Promise<RawResult> {
        if (BUILTIN_NAMES.includes(name)) {
            const result = runBuiltin(name, args, { visible, guide: this.guide });
            if (result.loaded?.length && !(await this.notOurs(run))) await this.loadTools(run.conversationId, result.loaded);
            return { text: result.text, isError: result.isError };
        }
        if (!visible.some((t) => t.name === name)) return { text: SENTENCES.unknownTool, isError: true };
        try {
            return await this.deps.tools.call(this.callerOf(run), name, args, { signal: run.controller.signal, origin: { kind: 'ai', id: run.conversationId } });
        } catch (error) {
            // A tool the person may no longer use is not a tool for them
            return { text: (error as Error)?.name === 'QdToolNotFoundError' ? SENTENCES.unknownTool : `Error executing tool: ${(error as Error)?.message ?? error}`, isError: true };
        }
    }

    /**
     * Before the first model step of a turn, on a server with more tools than are listed: the tools the request needs (the ones the guide topic names, the feature tools of an area
     * the message names, the best ranked matches: `preloadNames`) are loaded as a `tools_search` would. Nothing is shown and no event is written.
     */
    private async preloadTools(run: Run): Promise<void> {
        try {
            const visible = await this.visibleTools(run);
            if (visible.length <= MAX_LISTED_TOOLS) return;
            const last = [...(await this.deps.store.messages.all(run.conversationId))].reverse().find((m) => m.role === 'user');
            const text = last?.parts.map((p) => (p.kind === 'text' ? p.text : '')).join(' ').trim();
            if (!text) return;
            const found = preloadNames(text, visible, this.guide);
            if (found.length > 0 && !(await this.notOurs(run))) await this.loadTools(run.conversationId, found, mergePreloaded);
        } catch (error) {
            this.deps.logger?.debug(`ai: the tools for the request of conversation ${run.conversationId} were not loaded: ${(error as Error)?.message ?? error}`);
        }
    }

    private async loadTools(conversationId: string, found: string[], merge: (loaded: readonly string[], found: readonly string[]) => string[] = mergeLoaded): Promise<void> {
        const conversation = (await this.deps.store.conversations.get(conversationId))!;
        await this.deps.store.conversations.update(conversationId, { loadedTools: merge(conversation.loadedTools, found) });
    }

    // ---- approvals that were decided --------------------------------------------------------------------------------------------------------------

    /**
     * Gives every call whose approval was decided its result, in the order of the calls: an approved one runs with the arguments the person approved (the
     * edited ones, with a note for the model), a denied one gets the person's refusal.
     */
    private async settleDecided(run: Run): Promise<void> {
        const stored = await this.deps.store.messages.all(run.conversationId);
        const answered = new Set(stored.filter((m) => m.role === 'tool' && m.result).map((m) => m.result!.callId));
        const approvals = await this.deps.store.approvals.list(run.conversationId);
        for (const message of stored) {
            if (message.role !== 'assistant') continue;
            for (const part of message.parts) {
                // After a stop or a shutdown no approved call runs (the turn that follows closes the open ones)
                if (run.controller.signal.aborted || this.halted(run)) return;
                if (part.kind !== 'tool-call' || answered.has(part.callId)) continue;
                const approval = approvals.find((a) => a.callId === part.callId && (a.status === 'approved' || a.status === 'denied'));
                if (!approval) continue;
                if (approval.status === 'denied') {
                    await this.storeResult(run, part.callId, { text: approval.reason ? `${SENTENCES.declined} Reason: ${approval.reason}` : SENTENCES.declined, isError: true });
                    continue;
                }
                const raw = await this.runApproved(run, approval);
                if (run.abandoned) return;
                rememberFailure(run, approval.tool, approval.args, raw);
                forgetFailuresAfterChange(run, approval.class, raw);
                const changed = approval.argsHash !== argsHash(isPlainObject(part.args) ? part.args : {});
                await this.storeResult(run, part.callId, changed ? { ...raw, text: `[The person changed the arguments before approving. The call ran with: ${JSON.stringify(approval.args)}]\n${raw.text}` } : raw);
            }
        }
    }

    /**
     * Runs an approved call as the person is now: a tool that is gone or no longer theirs is `Unknown tool`, arguments the tool's schema no longer takes
     * are an error naming the problem, and in both cases nothing runs and the turn goes on.
     */
    private async runApproved(run: Run, approval: AiApproval): Promise<RawResult> {
        await this.refresh(run);
        if (targetsOwnSettings(approval.tool, approval.args)) return { text: OWN_SETTINGS_MESSAGE, isError: true };
        const visible = await this.visibleTools(run);
        if (!BUILTIN_NAMES.includes(approval.tool)) {
            if (!visible.some((t) => t.name === approval.tool)) return { text: SENTENCES.unknownTool, isError: true };
            const invalid = await this.deps.tools.validate(this.callerOf(run), approval.tool, approval.args).catch((error) => (error as Error)?.message ?? String(error));
            if (invalid) return { text: `Invalid arguments for tool ${approval.tool}: ${invalid}`, isError: true };
        }
        return this.execute(run, approval.tool, approval.args, visible);
    }

}
