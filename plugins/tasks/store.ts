import type { PageRequest } from '@qodalis/cli-server-abstractions';
import type {
    ActivityRecord,
    Anchor,
    CommentRecord,
    LabelRecord,
    MemberRecord,
    MentionRecord,
    MoveWindow,
    Priority,
    ProjectRecord,
    StatusCategory,
    StatusRecord,
    TaskRecord,
} from './model';

/** Whose projects a query may read: every one (`tasks:admin`, the system), or those a user can see (not private, or a member by id or group). */
/** `membersOnly`: public projects are not seen either, only the ones that list the subject (a flow, which sees a project only as a member). */
export type AccessScope = { all: true } | { userId: string; groups: string[]; membersOnly?: true };

export interface Page<T> {
    items: T[];
    total: number;
}

/** The result of a write guarded by a version. */
export type Updated<T> = { ok: true; value: T } | { ok: false; reason: 'not_found' } | { ok: false; reason: 'conflict'; current: T };

export type ProjectArchivedFilter = 'true' | 'false' | 'all';

export interface ProjectListQuery {
    scope: AccessScope;
    archived: ProjectArchivedFilter;
    q?: string;
    paging: PageRequest;
}

export interface ProjectRow extends ProjectRecord {
    /** Tasks that are not deleted, and those in a status that is not `done`. */
    taskCount: number;
    openCount: number;
}

export const TASK_SORT_FIELDS = ['created', 'updated', 'due', 'priority', 'title', 'number'] as const;
export type TaskSortField = (typeof TASK_SORT_FIELDS)[number];

export interface TaskQuery {
    scope: AccessScope;
    projectId?: string;
    /** A status id, or its name (case-insensitive, any project). */
    statusId?: string;
    statusName?: string;
    /** A category, or `open`: every status that is not `done`. */
    category?: StatusCategory | 'open';
    assigneeId?: string;
    reporterId?: string;
    /** A label id, or its name (case-insensitive, any project). */
    labelId?: string;
    labelName?: string;
    priority?: Priority;
    due?: 'overdue' | 'today' | 'week' | 'none';
    /** Due from this time (inclusive) and before that one (exclusive): the daily reminders' windows. */
    dueFrom?: string;
    dueTo?: string;
    /** The parent task's id, or `none`: top-level tasks. */
    parentId?: string | 'none';
    q?: string;
    /** `q` written as a ref (`RB-42`): matches that task too. */
    qRef?: { key: string; number: number };
    sort: { field: TaskSortField; desc: boolean };
    paging: PageRequest;
    /**
     * The boundaries of the due filters, as stored days (`YYYY-MM-DDT00:00:00.000Z`) of the tasks time zone (spec section 17): `overdue` is a day
     * before {@link startOfToday} (and not done), `today` is [startOfToday, endOfToday), `week` is [startOfToday, endOfWeek).
     */
    startOfToday: string;
    endOfToday: string;
    endOfWeek: string;
}

/** A task as a list or the board reads it: no description, with what a card shows that is not stored on the task row. */
export interface TaskRow extends Omit<TaskRecord, 'description'> {
    subtaskCount: number;
    /** The number of the parent task (it is in the same project, so the ref is the project's key and this). */
    parentNumber: number | null;
}

export interface BoardColumn {
    statusId: string;
    total: number;
    items: TaskRow[];
}

/** What one write of a task changes, all in one transaction. */
export interface TaskChange {
    /** The version the write expects; absent for a move (last move wins). */
    expectedVersion?: number;
    set: Partial<Pick<TaskRecord, 'title' | 'description' | 'statusId' | 'priority' | 'parentId' | 'dueAt' | 'startAt' | 'rank' | 'completedAt'>>;
    /** The full lists, when they change. */
    assignees?: string[];
    labels?: string[];
    activity: ActivityRecord[];
    watchers: string[];
    mentions: MentionRecord[];
    /** The column of the task's status is renumbered in the same transaction (a rank grew past 64 characters). */
    renumberColumn?: boolean;
    /**
     * Where the task goes in the column of `statusId`: between the neighbours `before` / `after` (task ids; a neighbour that is not in that
     * column does not count), at the end with none. The store locks the column's status, reads the neighbours and plans the rank inside
     * the write (renumbering on a tie, once), so the rank is never planned from a read that is older than the write. It sets `rank`.
     */
    place?: { statusId: string; before?: string; after?: string };
    /** The task's project, when the caller knows it: the store locks the status row first, before any plain read (without it the project is read first). */
    projectId?: string;
    now: string;
}

/** A created task; `existed` is set when a task with the same `source` and `sourceRef` was already there in the project and nothing was written. */
export type CreatedTask = TaskRecord & { existed?: true };

export interface NewTask extends Omit<TaskRecord, 'number' | 'version' | 'deletedAt' | 'updatedAt' | 'rank'> {
    /** Look the task up by `source` and `sourceRef` in the project first (after its row is locked) and answer it when it is there: only a step's own create (key `<runId>:<nodeId>:<visit>`) does; never a command or a tool of a run (their `sourceRef` is the run id). */
    dedupe?: boolean;
    /** Without one the task goes to the end of its column, planned inside the write transaction. */
    rank?: string;
    activity: ActivityRecord[];
    watchers: string[];
    mentions: MentionRecord[];
}

export type MyWorkKind = 'assigned' | 'due' | 'mentioned' | 'watching';
export const MY_WORK_KINDS: readonly MyWorkKind[] = ['assigned', 'due', 'mentioned', 'watching'];

export interface MyWorkRow {
    kind: MyWorkKind;
    task: TaskRow;
    /** For `mentioned`: when. */
    at: string | null;
}

export interface MyWorkQuery {
    userId: string;
    scope: AccessScope;
    /** At most this many rows of each kind asked for. */
    limit: number;
    /** `due`: tasks due on a day before this one (a stored day, `YYYY-MM-DDT00:00:00.000Z`): today plus 3 days at most, and every overdue one. */
    dueBefore: string;
}

export class KeyTakenError extends Error {
    constructor(readonly key: string) {
        super(`the project key ${key} is taken`);
        this.name = 'KeyTakenError';
    }
}

/** A task was written into a status that does not exist (any more) in its project: the write is refused and rolled back. */
export class StatusGoneError extends Error {
    constructor(readonly statusId: string) {
        super(`the status ${statusId} does not exist`);
        this.name = 'StatusGoneError';
    }
}

/** A task a status delete moved, as its event needs it (the version is the new one). */
export interface MovedTask {
    id: string;
    number: number;
    version: number;
}

/** The effect a status change has on the `completedAt` of the tasks it holds. */
export type CompletedEffect = 'set' | 'clear' | 'keep' | 'bump';

/**
 * Where projects, tasks and their people live. Both stores (memory, SQL) keep to one contract; the service decides, the store writes
 * (every write that touches several rows is one transaction in the SQL store). Times are ISO 8601 UTC text.
 */
export interface TasksStore {
    readonly kind: 'memory' | 'sql';
    ready(): Promise<void>;
    close(): Promise<void>;

    // ---- projects
    /** Inserts a project with its first statuses and members; throws {@link KeyTakenError} for a key in use. */
    createProject(project: ProjectRecord, statuses: StatusRecord[], members: MemberRecord[]): Promise<void>;
    getProject(by: { id: string } | { key: string }): Promise<ProjectRecord | undefined>;
    getProjects(ids: string[]): Promise<ProjectRecord[]>;
    listProjects(query: ProjectListQuery): Promise<Page<ProjectRow>>;
    updateProject(id: string, expectedVersion: number | undefined, patch: Partial<Pick<ProjectRecord, 'name' | 'description' | 'private' | 'archivedAt'>>, now: string): Promise<Updated<ProjectRecord>>;
    /** Deletes the project and everything in it. */
    deleteProject(id: string): Promise<void>;
    getMembers(projectId: string): Promise<MemberRecord[]>;
    getMembersOf(projectIds: string[]): Promise<MemberRecord[]>;
    replaceMembers(projectId: string, members: MemberRecord[], now: string): Promise<void>;
    /** Removes a subject (a deleted flow) from the members of every project; answers the ids of the projects that had it. */
    removeMembersOf(kind: MemberRecord['kind'], subjectId: string): Promise<string[]>;
    /** Every membership of a subject (the projects a flow is a member of, and its role there). */
    membershipsOf(kind: MemberRecord['kind'], subjectId: string): Promise<MemberRecord[]>;
    /** The distinct subject ids of the members of this kind, in every project. */
    memberSubjects(kind: MemberRecord['kind']): Promise<string[]>;

    // ---- workflow
    listStatuses(projectId: string): Promise<StatusRecord[]>;
    getStatuses(ids: string[]): Promise<StatusRecord[]>;
    insertStatus(status: StatusRecord, now: string): Promise<void>;
    /** Saves the name, category and color; `completed` says what the change does to the `completedAt` of its tasks (`set` or `clear`), or that the category changed without it (`bump`); in all three their versions go up by one. */
    updateStatus(status: StatusRecord, completed: CompletedEffect, now: string): Promise<void>;
    reorderStatuses(projectId: string, ids: string[], now: string): Promise<void>;
    /** Moves the tasks to `moveTo` (after its last task, in their order, with `completedAt` as `completed` says) and deletes the status. Every task moved gets a new version. Returns the tasks moved that are not deleted. */
    deleteStatus(projectId: string, id: string, moveTo: string, completed: CompletedEffect, now: string): Promise<MovedTask[]>;

    // ---- labels
    listLabels(projectId: string): Promise<LabelRecord[]>;
    getLabels(ids: string[]): Promise<LabelRecord[]>;
    insertLabel(label: LabelRecord, now: string): Promise<void>;
    updateLabel(label: LabelRecord, now: string): Promise<void>;
    deleteLabel(projectId: string, id: string): Promise<void>;

    // ---- tasks
    /** Inserts a task with the next number of its project, taken in the same transaction (a failed insert takes none), with its activity, watchers and mentions. Throws {@link StatusGoneError} when its status does not exist in the project at that moment. */
    createTask(task: NewTask, now: string): Promise<CreatedTask>;
    /**
     * How many tasks flows made: of one run (`runId`: `sourceRef` is the id or starts with `<runId>:`, so a run id that begins another's does not count its tasks; `sourceRef` is one exact key, `<runId>:<nodeId>:<visit>`), or by one flow actor (`reporterId`) since a time. Deleted tasks count: a
     * limit is about what a flow did, not what is left.
     */
    countFlowTasks(by: { sourceRef: string } | { runId: string } | { reporterId: string; since: string }): Promise<number>;
    getTask(by: { id: string } | { projectId: string; number: number }): Promise<TaskRecord | undefined>;
    listTasks(query: TaskQuery): Promise<Page<TaskRow>>;
    /** The first `perStatus` tasks of every status of the project, by rank, with each status's total. */
    board(projectId: string, perStatus: number): Promise<BoardColumn[]>;
    boardPage(projectId: string, statusId: string, paging: PageRequest): Promise<Page<TaskRow>>;
    /** Writes the change under the task's row lock. Throws {@link StatusGoneError} when `set.statusId` is not a status of the task's project at that moment (checked inside the transaction, with the status row locked). */
    updateTask(id: string, change: TaskChange): Promise<Updated<TaskRecord>>;
    countSubtasks(taskId: string): Promise<number>;
    /** Soft-deletes the task and its subtasks (`deletedAt`), with the activity row; guarded by the version when given. */
    softDeleteTask(id: string, expectedVersion: number | undefined, activity: ActivityRecord, now: string): Promise<Updated<TaskRecord>>;
    /** Removes for good the tasks deleted before `before`, with their comments, activity, watchers, mentions and links. Returns the tasks removed. */
    purgeDeleted(before: string): Promise<number>;

    // ---- the place of a task in a column
    /** What a move needs to know of the target status (without the moving task). */
    columnWindow(statusId: string, excludeId: string | undefined, before: string | undefined, after: string | undefined): Promise<MoveWindow>;
    /** Gives the tasks of the status new, evenly spread ranks in their order (one transaction). */
    renumberColumn(statusId: string, now: string): Promise<void>;
    lastRank(statusId: string): Promise<Anchor | null>;

    // ---- comments, activity, watchers, mentions
    /** Inserts the comment; when it has a `sourceRef` and the task already has a live comment with it, writes nothing and answers that comment. */
    insertComment(comment: CommentRecord, activity: ActivityRecord, mentions: MentionRecord[], watchers: string[]): Promise<CommentRecord | undefined>;
    getComment(id: string): Promise<CommentRecord | undefined>;
    updateComment(id: string, patch: { body?: string; editedAt?: string | null; deletedAt?: string | null }, activity: ActivityRecord, mentions: MentionRecord[], now: string): Promise<CommentRecord | undefined>;
    listComments(taskId: string, paging: PageRequest): Promise<Page<CommentRecord>>;
    listActivity(taskId: string, paging: PageRequest): Promise<Page<ActivityRecord>>;
    addWatchers(taskId: string, userIds: string[], now: string): Promise<void>;
    removeWatcher(taskId: string, userId: string): Promise<void>;
    listWatchers(taskId: string): Promise<string[]>;
    /**
     * Marks the user's unread mentions read and answers how many mention rows changed. With `taskIds`: on those tasks; without: on every task
     * `scope` sees (a deleted task is never counted). Only the user's own rows are touched.
     */
    markMentionsRead(userId: string, scope: AccessScope, now: string, taskIds?: string[]): Promise<number>;

    // ---- the daily reminders
    /** Records that the reminders of a day (`YYYY-MM-DD`) started; false when another run (another copy of the server) already did. */
    claimReminderRun(day: string, now: string): Promise<boolean>;
    /** Removes the runs that started before this time; answers how many. */
    pruneReminderRuns(before: string): Promise<number>;

    // ---- my work
    myWork(kind: MyWorkKind, query: MyWorkQuery): Promise<MyWorkRow[]>;
    myWorkCounts(query: MyWorkQuery): Promise<Record<MyWorkKind, number>>;
}

/** The order of the tasks list: the field, then the id. */
export function compareTaskRows(a: TaskRow & { title: string }, b: TaskRow & { title: string }, sort: { field: TaskSortField; desc: boolean }, key: (row: TaskRow) => string, weight: (p: Priority) => number): number {
    const dir = sort.desc ? -1 : 1;
    const cmp = (x: string | number, y: string | number) => (x < y ? -1 : x > y ? 1 : 0);
    let r = 0;
    switch (sort.field) {
        case 'created':
            r = cmp(a.createdAt, b.createdAt);
            break;
        case 'updated':
            r = cmp(a.updatedAt, b.updatedAt);
            break;
        case 'due': {
            // No due time sorts last in both directions
            if (a.dueAt === null || b.dueAt === null) return a.dueAt === b.dueAt ? cmp(a.id, b.id) : a.dueAt === null ? 1 : -1;
            r = cmp(a.dueAt, b.dueAt);
            break;
        }
        case 'priority':
            r = cmp(weight(a.priority), weight(b.priority));
            break;
        case 'title':
            r = cmp(a.title.toLowerCase(), b.title.toLowerCase());
            break;
        case 'number':
            r = cmp(key(a), key(b)) || cmp(a.number, b.number);
            break;
    }
    return r * dir || cmp(a.id, b.id);
}
