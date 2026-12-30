import type { FlowSignalResult, PageRequest } from '@qodalis/server-abstractions';
import type { ActionDefinition } from './actions/model';
import type { FlowActors } from '@qodalis/server-abstractions';
import type { FlowTaskRecord, FlowTaskStatus } from './tasks/model';
import type { FlowDefinition, FlowScope } from './model';

// ---------------------------------------------------------------------------------------------------------------------
// Records

export type FlowOrigin = 'ui' | 'code';

/** The trigger of a flow as kept in columns (of the published version, else of the draft), so lists and the trigger index read no document. */
export interface FlowTrigger {
    type: string;
    event?: string;
    /** The event trigger's filter expression. */
    filter?: string;
    cron?: string;
    timeZone?: string;
}

/** The limits of the published version (else of the draft), kept as columns so the worker and the trigger index read no document. */
export interface FlowLimitColumns {
    maxConcurrentRuns: number;
    overlap: 'queue' | 'skip';
    maxQueued: number;
}

export interface FlowLastRun {
    id: string;
    status: string;
    /** When the run started (its creation time while it has not). */
    startedAt: string;
}

/** What a plugin trigger last failed or refused for a flow (kept with the flow, not an edit of it). */
export interface FlowTriggerError {
    message: string;
    /** ISO time of the write. */
    at: string;
    code?: string;
}

/** What a plugin made a flow from: the recipe's id and values, and the hash of the draft as the plugin made it. */
export interface FlowRecipe {
    recipe: string;
    params: Record<string, unknown>;
    hash: string;
}

/** A flow without its draft document: what `GET /flows` lists. */
export interface FlowListRow {
    id: string;
    name: string;
    title: string;
    description: string;
    enabled: boolean;
    /** The published version, null while nothing is published. */
    publishedVersion: number | null;
    /** The canonical draft differs from the published definition (or nothing is published). */
    hasDraftChanges: boolean;
    trigger: FlowTrigger;
    limits: FlowLimitColumns;
    /** Who may start the flow by hand (the published version's, else the draft's); null: anyone with `flows:run`. */
    runners: FlowActors | null;
    /** What the flow belongs to (the draft's `scope`); null: nothing. */
    scope: FlowScope | null;
    origin: FlowOrigin;
    originSource: string | null;
    originDetail: string | null;
    /** Set by a plugin that made the flow from a recipe (`{ recipe, params }`): kept while the draft is what it was made as (`hash`), cleared by the first change made another way. */
    recipe?: FlowRecipe | null;
    /** SHA-256 of the canonical definition with title, description and enabled (definition sources). */
    contentHash: string | null;
    /** A flow of a source that no longer has it. */
    missing: boolean;
    /** A file sets `enabled`, which then decides (409 `code_flow` on enable/disable). */
    enabledBySource: boolean;
    lastRun: FlowLastRun | null;
    /** The last trigger error (null or absent: none). Written by `recordTriggerError` and `clearTriggerError` only; saving a flow never touches it. */
    lastTriggerError?: FlowTriggerError | null;
    createdAt: string;
    createdBy: string | null;
    updatedAt: string;
    updatedBy: string | null;
}

export interface FlowRecord extends FlowListRow {
    draft: FlowDefinition;
    /** Starts at 1; every save of the draft adds one. */
    draftRevision: number;
}

/** What the trigger index needs of a published, enabled flow. */
export interface FlowTriggerRow {
    id: string;
    name: string;
    publishedVersion: number;
    trigger: FlowTrigger;
    limits: FlowLimitColumns;
    /** The flow has a stored trigger error (the trigger clears it when it starts a run). */
    hasTriggerError?: boolean;
}

export interface FlowVersionListRow {
    flowId: string;
    version: number;
    note: string | null;
    publishedAt: string;
    publishedBy: string | null;
}

export interface FlowVersionRecord extends FlowVersionListRow {
    definition: FlowDefinition;
}

/** Runs waiting for an event type, counted per flow (`GET /events/subscribers`). */
export interface FlowEventWaitCount {
    flowId: string;
    flowName: string;
    type: string;
    count: number;
}

/** A run waiting for an event (`control.waitForEvent`); the match, filter and deadline are in `matchJson`. */
export interface FlowEventWaitRow {
    id: string;
    runId: string;
    stepId: string;
    tokenId: string;
    /** An exact event type or `ns:*`. */
    type: string;
    matchJson: string;
    createdAt: string;
}

export type FlowRunStatus = 'queued' | 'running' | 'waiting' | 'completed' | 'failed' | 'cancelled' | 'timed_out';
export const ACTIVE_RUN_STATUSES: readonly FlowRunStatus[] = ['queued', 'running', 'waiting'];
export const FINISHED_RUN_STATUSES: readonly FlowRunStatus[] = ['completed', 'failed', 'cancelled', 'timed_out'];
/** The statuses a run counts against `maxConcurrentRuns` while it holds a slot. */
export const SLOT_RUN_STATUSES: readonly FlowRunStatus[] = ['running', 'waiting'];

export interface FlowRunToken {
    id: string;
    nodeId: string;
    /** The visit of the node the token is on (the node's `visits` count once entered). */
    visit: number;
    attempt: number;
    /** The step answered a wait: when the run resumes the step completes instead of running again. */
    wait?: true;
    /** The wait is for a signal (`{ wait: { signal: true } }`): resuming by time is the port `timeout`. */
    signal?: true;
    /** What `signalRun` delivered: the node completes with it when the run resumes. */
    result?: FlowSignalResult;
    /** A debug run paused before this node (it has not run); the signal is the debugger's answer. */
    pause?: true;
    /** The node the token came from and the port it left by (a loop tells its own body from the outside by them). */
    from?: string;
    via?: string;
}

export interface FlowRunState {
    /** The time the run has been active so far (ms), across claims: waits do not count, a crash does not give a new budget (`maxRunSeconds`). */
    activeMs?: number;
    tokens: FlowRunToken[];
    vars: Record<string, unknown>;
    steps: Record<string, { output?: unknown; error?: { code: string; message: string } }>;
    visits: Record<string, number>;
    stepCount: number;
    /** Debug runs only: the pause rules, breakpoints and mocks. */
    debug?: FlowDebugState;
    /** The last failure that was routed on (an error branch or `continue`): `run.error` in the context. */
    lastError?: { step: string; code: string; message: string };
}

/** What a run that is `queued` or `waiting` waits for (contract 23.1); `queue` and `worker` are worked out when the answer is built, the others are columns. */
export type FlowWaitKind = 'task' | 'event' | 'timer' | 'retry' | 'subflow' | 'debugger' | 'queue' | 'worker';
export const STORED_WAIT_KINDS: readonly FlowWaitKind[] = ['task', 'event', 'timer', 'retry', 'subflow', 'debugger'];

/** What a debug run was started with, and what the debugger changed since (kept in the run's state). */
export interface FlowDebugState {
    pause?: 'first' | 'each';
    breakpoints: string[];
    mocks: Record<string, { port: string; output?: unknown }>;
    /** After `step`: pause before the next step too. */
    stepping?: boolean;
    /** The step visit the debugger just released (`<node>:<visit>`): it does not pause there again. */
    released?: string;
}

/** What the engine recorded for a step of a debug run (contract 23.2). */
export interface FlowStepTrace {
    evaluations: Array<{ path: string; source: string; value: unknown }>;
    vars?: Record<string, unknown>;
    decision?: { expression: string; value: unknown; port: string };
    mocked: boolean;
    events: Array<{ at: string; what: string; detail?: string }>;
    truncated?: boolean;
}

export interface FlowRunError {
    code: string;
    message: string;
    nodeId?: string;
}

/** A run without its documents: what `GET /flows/runs` lists (no state, trigger, input or output). */
export interface FlowRunListRow {
    id: string;
    flowId: string;
    flowName: string;
    /** 0 for a run of the draft. */
    flowVersion: number;
    status: FlowRunStatus;
    error: FlowRunError | null;
    correlationId: string;
    hops: number;
    cancelRequested: boolean;
    startedBy: { userId: string; userName: string } | null;
    createdAt: string;
    startedAt: string | null;
    completedAt: string | null;
    /** A debug run records a trace per step and can be paused (contract 23). */
    debug?: boolean;
    /** When a waiting run is due. */
    wakeAt?: string | null;
    /** What the run waits for since when: the columns written when it parks and cleared when it resumes (`queue` and `worker` are never stored). */
    waitKind?: FlowWaitKind | null;
    waitNodeId?: string | null;
    waitSince?: string | null;
    /** What it waits for, written at the park so a list needs no lookup: the task id, the event type, the child run id; and the line that says it (at most 200 characters). */
    waitRef?: string | null;
    waitDetail?: string | null;
    /** The facts of the wait as fields (`WaitDataJson`, at most 2 KB): task title and actors, event type and match, the attempt and its error, the child flow, the step. */
    waitData?: Record<string, unknown> | null;
}

export interface FlowRunRecord extends FlowRunListRow {
    trigger: unknown;
    input: unknown;
    state: FlowRunState;
    output: unknown;
    /** A run of the draft keeps a copy of it. */
    draftDefinition: FlowDefinition | null;
    /** Unique among runs; null when the run has none. */
    dedupKey: string | null;
    wakeAt: string | null;
    claimToken: string | null;
    leaseUntil: string | null;
}

export type FlowRunStepStatus = 'running' | 'waiting' | 'completed' | 'failed' | 'skipped' | 'cancelled' | 'timed_out';

export interface FlowRunStepRecord {
    runId: string;
    seq: number;
    nodeId: string;
    type: string;
    status: FlowRunStepStatus;
    visit: number;
    attempt: number;
    port: string | null;
    input: unknown;
    output: unknown;
    error: { code: string; message: string } | null;
    startedAt: string;
    completedAt: string | null;
    /** Only a debug run has one. */
    trace?: FlowStepTrace | null;
}

// ---------------------------------------------------------------------------------------------------------------------
// Queries

export interface FlowListQuery {
    /** Text in the name or the title (case-insensitive). */
    q?: string;
    enabled?: boolean;
    /** `ui`, `code` or a source id. */
    origin?: string;
    /** Only the flows whose scope is this one. */
    scope?: FlowScope;
    paging: PageRequest;
}

export interface FlowRunQuery {
    /** A flow id. */
    flowId?: string;
    status?: FlowRunStatus | FlowRunStatus[];
    /** ISO times on `createdAt` (`from` inclusive, `to` exclusive). */
    from?: string;
    to?: string;
    /** Only runs that wait for one of these kinds; `queue` (queued, the flow is at its `maxConcurrentRuns`) and `worker` (queued over `workerBefore`, the flow has room) are read from the queued runs. */
    waitingFor?: FlowWaitKind[];
    /** The time before which a queued run counts as waiting for a worker. */
    workerBefore?: string;
    /** Only runs waiting since this time or before (ISO). */
    waitingBefore?: string;
    debug?: boolean;
    /** `waiting`: the longest-waiting first. */
    sort?: 'waiting';
    paging: PageRequest;
}

/** The duration sample of `GET /flows/stats` holds at most this many finished runs (the most recently completed). */
export const FLOW_STATS_SAMPLE_LIMIT = 5000;

export interface FlowStatsQuery {
    /** ISO times on `createdAt` (`from` inclusive, `to` exclusive). */
    from: string;
    to: string;
    /** 60 or 3600: the width of the buckets runs are counted in by `createdAt`. */
    bucketSeconds: 60 | 3600;
    sampleLimit: number;
}

/** What the store groups for the stats answer; the service assembles the answer from it. */
export interface FlowStatsRows {
    flows: { total: number; enabled: number };
    /** The runs in each active status at this moment (not limited by the range) and the oldest `waitSince` of the waiting ones. */
    now: { queued: number; running: number; waiting: number; waitingSince: string | null };
    /** Runs created in the range by flow id, the name stored on the run and status: how many, the latest `createdAt`, and the latest `completedAt ?? createdAt`. */
    byFlow: Array<{ flowId: string; flowName: string; status: FlowRunStatus; runs: number; lastCreatedAt: string; lastDoneAt: string }>;
    /** Runs created in the range by bucket start (an ISO time at a bucket boundary) and status; empty buckets are absent. */
    byBucket: Array<{ at: string; status: FlowRunStatus; runs: number }>;
    /** Finished runs created in the range with `startedAt` and `completedAt`, the most recently completed `sampleLimit` of them, newest first (ties: the larger run id first). */
    sample: Array<{ flowId: string; startedAt: string; completedAt: string }>;
}

export interface FlowTaskActorKey {
    kind: 'user' | 'group' | 'permission';
    value: string;
}

/** Whose tasks: the user and the actor keys that user matches (lower-cased names and groups, the permissions held by an actor row). */
export interface FlowTaskMine {
    userId: string;
    keys: FlowTaskActorKey[];
}

export interface FlowTaskQuery {
    status?: FlowTaskStatus | FlowTaskStatus[];
    /** A flow id or name. */
    flow?: string;
    /** A run id: only the tasks of that run. */
    run?: string;
    /** The time reads are made at: an `open` task whose due time passed counts as `expired` (reads never write; the sweep and the actions do the transition). */
    now?: string;
    /** Undefined: every task. */
    mine?: FlowTaskMine;
    paging: PageRequest;
}

/** What `setFlowState` may change: everything but the draft and its revision. */
export interface FlowStatePatch {
    enabled?: boolean;
    missing?: boolean;
    enabledBySource?: boolean;
    publishedVersion?: number | null;
    draftChanged?: boolean;
    trigger?: FlowTrigger;
    limits?: FlowLimitColumns;
    runners?: FlowActors | null;
    scope?: FlowScope | null;
    contentHash?: string | null;
    origin?: FlowOrigin;
    originSource?: string | null;
    originDetail?: string | null;
    recipe?: FlowRecipe | null;
}

export interface FlowPage<T> {
    items: T[];
    total: number;
}

/** A custom action (contract section 7a) as stored: the definition plus what the list and the revision guard need. */
export interface FlowActionRecord {
    id: string;
    name: string;
    title: string;
    group: string;
    definition: ActionDefinition;
    revision: number;
    createdAt: string;
    createdBy: string | null;
    updatedAt: string;
    updatedBy: string | null;
}

/** A flow name is taken (the `Name` unique index). */
export class FlowNameTakenError extends Error {
    readonly code = 'name_taken';
    constructor(readonly flowName: string) {
        super(`the flow name ${flowName} is taken`);
        this.name = 'FlowNameTakenError';
    }
}

/** The most unfinished runs of a flow a candidate scan of one claim tick looks past (see `claimRuns`). */
export const CLAIM_CANDIDATE_FACTOR = 10;
export const MEMORY_FINISHED_RUN_CAP = 1000;
export const PRUNE_BATCH_SIZE = 500;

/**
 * Where flows, versions, runs and step rows live. The memory store and the SQL store pass one test suite.
 * Reads of lists never load documents: `FlowListRow` has no draft, `FlowRunListRow` no state, trigger, input or output.
 */
export interface FlowsStore {
    readonly kind: 'memory' | 'sql';
    ready(): Promise<void>;
    close(): Promise<void>;

    // Flows
    listFlows(query: FlowListQuery): Promise<FlowPage<FlowListRow>>;
    /** Enabled flows with a published version, trigger columns only (the trigger index). */
    listTriggerFlows(): Promise<FlowTriggerRow[]>;
    getFlow(idOrName: string): Promise<FlowRecord | undefined>;
    /** Throws {@link FlowNameTakenError} when the name is taken. */
    insertFlow(flow: FlowRecord): Promise<void>;
    /**
     * Writes the flow's fields (everything but its id, creation and last run) when its draft revision is still
     * `expectedRevision`, and sets the revision to `expectedRevision + 1`. False (nothing written) when it moved.
     */
    updateFlow(flow: FlowRecord, expectedRevision: number): Promise<boolean>;
    /** Changes state columns without touching the draft or its revision; `updatedAt` moves the change stamp. False when there is no such flow. */
    /**
     * Stores the flow's last trigger error unless one is stored that is younger than `minIntervalMs` (judged by the stored `at` against `error.at`, so several
     * copies write no more often than one); answers whether it wrote. Not an edit: `updatedAt`, `updatedBy`, the draft revision and the published version stay.
     */
    recordTriggerError(flowId: string, error: FlowTriggerError, minIntervalMs: number): Promise<boolean>;
    /** Clears the stored trigger error of these flows; answers how many had one. */
    clearTriggerError(flowIds: string[]): Promise<number>;
    setFlowState(id: string, patch: FlowStatePatch, stamp: { updatedAt: string; updatedBy?: string | null }): Promise<boolean>;
    /** Deletes the flow, its versions, runs and step rows. */
    deleteFlow(id: string): Promise<void>;
    /** One query: how many flows there are and the latest `updatedAt`; another instance's change moves it. */
    changeStamp(): Promise<{ count: number; latest: string | null }>;

    // Versions
    insertVersion(version: FlowVersionRecord): Promise<void>;
    getVersion(flowId: string, version: number): Promise<FlowVersionRecord | undefined>;
    /** Newest first. */
    listVersions(flowId: string, paging: PageRequest): Promise<FlowPage<FlowVersionListRow>>;

    // Runs
    /** False when the run's `dedupKey` exists. */
    insertRun(run: FlowRunRecord): Promise<boolean>;
    /** The id of the run that holds this `dedupKey`, when there is one. */
    runIdOfDedupKey(key: string): Promise<string | undefined>;
    /** One transaction; skips runs whose `dedupKey` exists (or repeats within the batch); answers how many were new. */
    insertRuns(runs: FlowRunRecord[]): Promise<number>;
    /**
     * Claims up to `limit` runs, oldest first: `queued` ones that have a slot, `waiting` ones with `wakeAt <= now` and
     * `running` ones whose lease expired (or was released). Claimed runs become `running` with `claim.token` and
     * `claim.leaseUntil`; the full records are answered. `maxConcurrent(flowId)` is the flow's `maxConcurrentRuns`;
     * a queued run is claimed only while the flow's `running` + `waiting` runs (counted by one grouped query for all
     * the flows that have a queued candidate, plus those this call claims) stay below it. With nothing due this is
     * one statement. Scans at most `limit * 10` (at least 100) candidates, so a flow at its limit cannot starve the others.
     */
    claimRuns(now: string, limit: number, claim: { token: string; leaseUntil: string }, maxConcurrent: (flowId: string) => number): Promise<FlowRunRecord[]>;
    /** Runs holding a slot (`running` + `waiting`) per flow, one grouped query; all flows when `flowIds` is omitted. */
    activeRunCounts(flowIds?: string[]): Promise<Map<string, number>>;
    /** `queued` runs of a flow (`limits.maxQueued`). */
    /** Queued and held (running + waiting) runs of the given flows, in one grouped query (the trigger counters). */
    runCounts(flowIds: string[]): Promise<Map<string, { queued: number; active: number }>>;
    queuedRunCount(flowId: string): Promise<number>;
    /** `queued`, `running` and `waiting` runs of a flow (deleting it). */
    unfinishedRunCount(flowId: string): Promise<number>;
    /**
     * A checkpoint, as ONE transaction: writes the run (when `claimToken` is still its claim), inserts `steps.insert`
     * (a row that exists is replaced) and updates `steps.update`, and moves the flow's last-run columns. False, with
     * nothing written, when the claim was lost.
     */
    saveRun(run: FlowRunRecord, claimToken: string, steps?: { insert?: FlowRunStepRecord[]; update?: FlowRunStepRecord[] }): Promise<boolean>;
    renewLease(runId: string, claimToken: string, leaseUntil: string): Promise<boolean>;
    /** Gives the claim up (a drain): the run is claimable at once. */
    releaseClaim(runId: string, claimToken: string): Promise<boolean>;
    getRun(id: string): Promise<FlowRunRecord | undefined>;
    /** Newest first. */
    listRuns(query: FlowRunQuery): Promise<FlowPage<FlowRunListRow>>;
    /** The grouped counts and the duration sample behind `GET /flows/stats`: counts are grouped in the store, only the sample reads rows. */
    runStats(query: FlowStatsQuery): Promise<FlowStatsRows>;
    /** The error code of the most recent failed or timed-out run (by `completedAt ?? createdAt`, then the larger id) of each flow among the runs created in `[from, to)`; null when that run has no error code. A flow without such a run is absent. */
    lastFailureCodes(flowIds: string[], from: string, to: string): Promise<Map<string, string | null>>;
    /** Sets `cancelRequested` on a `queued`, `running` or `waiting` run; false for a finished or unknown run. */
    requestCancel(runId: string): Promise<boolean>;
    /** The flag `requestCancel` set (one narrow read: `saveRun` never writes it, so a cancel made during a checkpoint is not lost). */
    isCancelRequested(runId: string): Promise<boolean>;
    /**
     * Puts a `failed` or `timed_out` run back to `queued` in one conditional update: `state` replaces its state, and its
     * output, error, completion, wake time, claim and cancel request are cleared. Answers the run, or undefined when it
     * is not in one of those statuses (or is gone).
     */
    retryRun(runId: string, state: FlowRunState): Promise<FlowRunRecord | undefined>;
    /**
     * Delivers a result to a run for the step at `nodeId` and `visit`. A run parked there on a signal: the result goes into its
     * token and the run is due at `wakeAt` (now), `delivered`. A run whose token is on that step but not parked yet (the step
     * made something answerable and is still executing): the signal is KEPT with the run (`recorded`), and `saveRun` hands it to
     * the step when it parks, in the same transaction. `not_waiting` when the run is gone, finished, or its token is not on that
     * visit of that node (or it got a result already). Kept signals are dropped with the run.
     */
    signalRun(runId: string, nodeId: string, visit: number, result: FlowSignalResult, wakeAt: string): Promise<'delivered' | 'recorded' | 'not_waiting'>;
    // Tasks for people (contract section 7c)
    /** False when a task of that run, node and visit exists already (a step runs once per visit). */
    insertTask(task: FlowTaskRecord): Promise<boolean>;
    getTask(id: string): Promise<FlowTaskRecord | undefined>;
    getTaskByVisit(runId: string, nodeId: string, visit: number): Promise<FlowTaskRecord | undefined>;
    /** Newest first. With `mine`: tasks whose actors hold one of the keys, plus those the user claimed (one indexed query). */
    listTasks(query: FlowTaskQuery): Promise<FlowPage<FlowTaskRecord>>;
    countTasks(mine: FlowTaskMine, now?: string): Promise<{ open: number; claimedByMe: number; claimedByOthers: number }>;
    /** The distinct permissions named by the actors of open tasks (a holder of a wildcard cannot be found by an index). */
    openTaskPermissions(): Promise<string[]>;
    /** Takes an open task nobody else claimed. */
    claimTask(id: string, by: { id: string; name: string }, at: string): Promise<boolean>;
    /** Gives a claim up: only `byId`'s, or any claim when `byId` is null (an administrator). */
    releaseTask(id: string, byId: string | null): Promise<boolean>;
    /** Completes an open task that is unclaimed or claimed by `by`; false when it is not (or is closed already). */
    completeTask(id: string, by: { id: string; name: string }, done: { outcome: string; values: Record<string, unknown> | null; comment: string | null }, at: string): Promise<boolean>;
    /** Closes an open task as cancelled or expired. */
    closeTask(id: string, status: Extract<FlowTaskStatus, 'cancelled' | 'expired'>, at: string): Promise<boolean>;
    /** Cancels the open tasks of a run and answers them. */
    closeTasksOfRun(runId: string, at: string): Promise<FlowTaskRecord[]>;
    /** Replaces the actors of an open task and drops its claim. */
    reassignTask(id: string, actors: FlowActors): Promise<boolean>;
    /** Open tasks whose due time has passed. */
    dueTasks(now: string, limit: number): Promise<FlowTaskRecord[]>;
    /** Open tasks whose reminder is due; `clearRemind` marks one as reminded. */
    remindableTasks(now: string, limit: number): Promise<FlowTaskRecord[]>;
    clearRemind(id: string): Promise<void>;
    // Custom actions
    /** Ordered by name; `q` matches the name and the title. */
    listActions(query: { q?: string; paging: PageRequest }): Promise<FlowPage<FlowActionRecord>>;
    /** Every action (the registry loads them at start and when the stamp moved). */
    allActions(): Promise<FlowActionRecord[]>;
    getAction(idOrName: string): Promise<FlowActionRecord | undefined>;

    // ------------------------------------------------------------------ webhook tokens (one per flow)

    /** The flow a webhook token belongs to. */
    flowOfHook(token: string): Promise<string | undefined>;
    /** The token of a flow, if it has one. */
    hookOfFlow(flowId: string): Promise<string | undefined>;
    /** Gives the flow this token (replacing its old one). False when the token is taken by another flow. */
    setHook(flowId: string, token: string, at: string): Promise<boolean>;
    /** Throws {@link FlowNameTakenError} when the name is taken. */
    insertAction(action: FlowActionRecord): Promise<void>;
    /** Writes the action when its revision is still `expectedRevision`, and sets it to `expectedRevision + 1`. False when it moved or is gone. */
    updateAction(action: FlowActionRecord, expectedRevision: number): Promise<boolean>;
    deleteAction(id: string): Promise<void>;
    /** One query: how many actions there are and the latest `updatedAt` (another instance's change moves it). */
    actionStamp(): Promise<{ count: number; latest: string | null }>;

    /** Ordered by `seq`. */
    listSteps(runId: string, paging: PageRequest): Promise<FlowPage<FlowRunStepRecord>>;
    /** Every step row of the run in one of these statuses, ordered by `seq` (a run with a loop has thousands of rows: nothing reads "the first page" to find a waiting one). */
    stepsWithStatus(runId: string, statuses: readonly FlowRunStepRecord['status'][]): Promise<FlowRunStepRecord[]>;
    /** Records a run waiting for an event (`FlowEventWaits`); a second row of the same run, step and token replaces the first. */
    insertEventWait(row: FlowEventWaitRow): Promise<void>;
    /** The waits whose `type` is one of `types` (an exact type or a `ns:*` pattern), in one query. */
    eventWaitsOfTypes(types: readonly string[]): Promise<FlowEventWaitRow[]>;
    /** The waits there are, per flow and awaited type, at most `limit` (by flow name, then type). */
    eventWaitCounts(limit: number): Promise<FlowEventWaitCount[]>;
    /** Deletes waits by id, of a run, or created before a time; how many. */
    deleteEventWaits(by: { ids?: readonly string[]; runId?: string; stepId?: string; tokenId?: string; createdBefore?: string }): Promise<number>;
    /** Records the waits of one visit of a step (all rows share the run, step and token): the rows of that visit written before are replaced by these. An empty list writes nothing. */
    insertEventWaits(rows: readonly FlowEventWaitRow[]): Promise<void>;
    /** Deletes finished runs completed before `before`, and their steps, `batchSize` runs per transaction; how many runs. */
    pruneRuns(before: string, batchSize?: number): Promise<number>;
}
