/**
 * What the parts of the turn runner that live in their own files (`model-step.ts`, `ownership.ts`, `results.ts`) need of the runner: its dependencies and a
 * few of its methods, handed over as one object so that the runner keeps its private state private.
 */
import type { CliOutputBlock, QdCaller, QdResolvedConnection } from '@qodalis/server-abstractions';
import type { AiIdentity } from './identity';
import type { AiCapabilities, AiConversation, IQdAiProvider } from './model';
import type { GuideTopic } from './builtin-tools';
import type { AiToolInfo } from './tool-list';
import type { afterCall, buildRequest, modelCall, nextWithin, recordUsage, sleep, storeAssistant, stream, take, toModelMessages } from './model-step';
import type { endIdentity, halt, lose, notOurs, suspend, takenInterrupted, takenRestarted } from './ownership';
import type { closeOpenCalls, storeResult } from './results';
import type { AiSettings, AiTurnDeps } from './turn';

export interface Run {
    conversationId: string;
    userId: string;
    turnId: string;
    /** The person's identity for this turn: the stored one, read again before every call (`refresh`), read only through `callerOf`. */
    caller: QdCaller;
    controller: AbortController;
    promise: Promise<void>;
    /** Model calls made by this run. */
    steps: number;
    /** An empty answer was met once in this turn: the next one is not asked again (G3). */
    nudged?: boolean;
    /** The next model call is the one after an empty answer: its request ends with the note that asks for the answer. */
    nudging?: boolean;
    /** The names of the tools the last model call was given (built-ins included): a call of any other tool is answered with `toolLoaded`. */
    listed?: Set<string>;
    /** The calls of this turn that returned an error (tool name and canonical JSON of the arguments) with the first 500 characters of the error. */
    failed?: Map<string, string>;
    /** A graceful shutdown began: no new provider call or tool call starts, the turn is left `restarting`. Tool calls keep their own signal. */
    halt: AbortController;
    /** The shutdown grace ran out on a tool call: its outcome is not stored (the next copy says it is unknown). */
    abandoned: boolean;
    /** Another copy owns the conversation now: nothing is written. */
    lost: boolean;
    /** Stops the renewal of the lease. */
    release?: () => void;
}


export type CallOutcome = { kind: 'answer' } | { kind: 'empty' } | { kind: 'calls'; calls: PendingCall[] } | { kind: 'stopped' } | { kind: 'halted' } | { kind: 'error'; code: string; message: string };
export interface PendingCall {
    callId: string;
    name: string;
    args: unknown;
    duplicate: boolean;
}
export interface ResolvedModel {
    provider: IQdAiProvider;
    connection: QdResolvedConnection;
    capabilities: AiCapabilities | undefined;
}


export type RawResult = { text: string; structured?: Record<string, unknown>; blocks?: CliOutputBlock[]; isError: boolean };

/** A moved function as the runner calls it: without its first parameter, the context. */
type Bound<F> = F extends (c: never, ...a: infer R) => infer T ? (...a: R) => T : never;

export interface RunnerCtx {
    readonly deps: AiTurnDeps;
    readonly runs: Map<string, Run>;
    readonly identity: AiIdentity;
    readonly idleTimeoutMs: number;
    /** Aborted when the runner is disposed: work after a turn (the title) stops with it. */
    readonly background: AbortSignal;
    halting: boolean;
    stamp(): string;
    emit(conversationId: string, type: string, data: unknown): Promise<number>;
    locked<T>(conversationId: string, fn: () => Promise<T>): Promise<T>;
    halted(run: Run): boolean;
    callerOf(run: Run): QdCaller;
    owner(): { ownerId: string } | undefined;
    letGo(): { ownerId: null; leaseUntil: null } | Record<string, never>;
    release(run: Run): void;
    claim(conversationId: string, caller: QdCaller, limit?: boolean): Run;
    launch(run: Run, resume: boolean): void;
    resolveModel(settings: AiSettings): Promise<ResolvedModel>;
    visibleTools(run: Run): Promise<AiToolInfo[]>;
    /** The operator guide (`guide_search`, and the topic put into the instructions). */
    readonly guide: readonly GuideTopic[];
    afterCall: Bound<typeof afterCall>;
    buildRequest: Bound<typeof buildRequest>;
    modelCall: Bound<typeof modelCall>;
    nextWithin: Bound<typeof nextWithin>;
    recordUsage: Bound<typeof recordUsage>;
    sleep: Bound<typeof sleep>;
    storeAssistant: Bound<typeof storeAssistant>;
    stream: Bound<typeof stream>;
    take: Bound<typeof take>;
    toModelMessages: Bound<typeof toModelMessages>;
    endIdentity: Bound<typeof endIdentity>;
    halt: Bound<typeof halt>;
    lose: Bound<typeof lose>;
    notOurs: Bound<typeof notOurs>;
    suspend: Bound<typeof suspend>;
    takenInterrupted: Bound<typeof takenInterrupted>;
    takenRestarted: Bound<typeof takenRestarted>;
    closeOpenCalls: Bound<typeof closeOpenCalls>;
    storeResult: Bound<typeof storeResult>;
}
