/**
 * The model of the tasks plugin and its pure rules (keys and refs, limits, statuses and categories, who sees what, mentions,
 * the place a moved task takes). Nothing here touches a store, a clock or the network, so the shared vectors
 * (`2026-12-26-tasks-vectors.json`) judge the Node, Python and .NET ports by the same cases.
 */
import { isRank, MAX_RANK_LENGTH, rankAfter, rankBetween } from './ranks';

// ---------------------------------------------------------------------------------------------------------------- names

export const TASKS_PLUGIN_ID = 'tasks';
export const TASKS_PERMISSIONS = { use: 'tasks:use', admin: 'tasks:admin' } as const;
export const TASKS_PREFIX = '/api/v1/qcli/tasks';

export type Role = 'viewer' | 'member' | 'admin';
export type StatusCategory = 'todo' | 'active' | 'done';
export type Priority = 'none' | 'low' | 'medium' | 'high' | 'urgent';
export type MemberKind = 'user' | 'group' | 'flow';

export const ROLES: readonly Role[] = ['viewer', 'member', 'admin'];
export const CATEGORIES: readonly StatusCategory[] = ['todo', 'active', 'done'];
export const PRIORITIES: readonly Priority[] = ['none', 'low', 'medium', 'high', 'urgent'];
export const MEMBER_KINDS: readonly MemberKind[] = ['user', 'group', 'flow'];
/** The id a flow has as a reporter, a comment author and an actor of the history: `flow:<flowId>` (the name is read from the flows plugin). */
export const FLOW_ACTOR_PREFIX = 'flow:';
export const flowActorId = (flowId: string): string => `${FLOW_ACTOR_PREFIX}${flowId}`;
export const isFlowActorId = (id: string): boolean => id.startsWith(FLOW_ACTOR_PREFIX);
/** The weight of a priority in the order of My work (urgent first). */
export const PRIORITY_WEIGHT: Record<Priority, number> = { none: 0, low: 1, medium: 2, high: 3, urgent: 4 };

// ---------------------------------------------------------------------------------------------------------------- limits

/** Section 4 (the first group) and the limits this version adds where the spec was silent (the rest). */
export const LIMITS = {
    title: 300,
    description: 50_000,
    comment: 50_000,
    labelsPerProject: 50,
    statusesPerProject: 20,
    assigneesPerTask: 20,
    labelsPerTask: 10,
    // Settled by Node
    projectName: 100,
    projectDescription: 5_000,
    statusName: 50,
    labelName: 50,
    membersPerProject: 1_000,
    bulkRefs: 200,
    boardPageSize: 50,
    maxPageSize: 100,
} as const;
export type LimitName = keyof typeof LIMITS;

/** Whether a length or a count is within the limit (a text's length is counted in Unicode code points, not UTF-16 units). */
export const withinLimit = (limit: LimitName, n: number): boolean => Number.isInteger(n) && n >= 0 && n <= LIMITS[limit];

/** The length of a text in Unicode code points. */
export function textLength(text: string): number {
    let n = 0;
    for (const _ of text) n++;
    return n;
}

// ---------------------------------------------------------------------------------------------------------------- keys and refs

/** A project key: 2 to 10 upper-case letters and digits, starting with a letter. */
export const PROJECT_KEY_PATTERN = /^[A-Z][A-Z0-9]{1,9}$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const REF_PATTERN = /^([A-Z][A-Z0-9]{1,9})-([1-9][0-9]{0,9})$/;
export const MAX_TASK_NUMBER = 2_147_483_647;
/** Matches no row: a lookup that must cost the same as a real one uses it. */
export const NIL_ID = '00000000-0000-0000-0000-000000000000';

export const isProjectKey = (value: unknown): value is string => typeof value === 'string' && PROJECT_KEY_PATTERN.test(value);
export const isUuid = (value: unknown): value is string => typeof value === 'string' && UUID_PATTERN.test(value);

export type ParsedRef = { kind: 'ref'; key: string; number: number } | { kind: 'id'; id: string };

/** A task address: `RB-42` (upper-case key, a number from 1 to 2147483647 without leading zeros) or a UUID; anything else is undefined. */
export function parseTaskRef(value: unknown): ParsedRef | undefined {
    if (typeof value !== 'string') return undefined;
    const m = REF_PATTERN.exec(value);
    if (m) {
        const number = Number(m[2]);
        return number <= MAX_TASK_NUMBER ? { kind: 'ref', key: m[1], number } : undefined;
    }
    return UUID_PATTERN.test(value) ? { kind: 'id', id: value } : undefined;
}

/** A project address: a key or a UUID. */
export function parseProjectRef(value: unknown): { kind: 'key'; key: string } | { kind: 'id'; id: string } | undefined {
    if (isProjectKey(value)) return { kind: 'key', key: value };
    return isUuid(value) ? { kind: 'id', id: value } : undefined;
}

export const formatRef = (key: string, number: number): string => `${key}-${number}`;

// ---------------------------------------------------------------------------------------------------------------- who sees what

export interface MemberLike {
    kind: MemberKind;
    subjectId: string;
    role: Role;
}

/** What the rules need to know about a caller. */
export interface AccessSubject {
    userId?: string;
    /** The names of the caller's groups. */
    groups: string[];
    /** The caller holds `tasks:use`. */
    use: boolean;
    /** The caller holds `tasks:admin` (every project). */
    admin: boolean;
    /** The caller is a flow (a step of a run): it sees a project only as a member of kind `flow` with this id (or with `tasks:admin` granted). */
    flowId?: string;
}

const ROLE_RANK: Record<Role, number> = { viewer: 1, member: 2, admin: 3 };
export const roleAtLeast = (role: Role | null, needed: Role): boolean => role !== null && ROLE_RANK[role] >= ROLE_RANK[needed];

/**
 * The role a caller has in a project, or null when the project is hidden from them. `tasks:admin` is `admin` everywhere; without
 * `tasks:use` (or `tasks:admin`) there is no access at all; a member has the best role of their own and their groups'; a project that
 * is not private is `viewer` for every `tasks:use` holder.
 */
export function roleIn(project: { private: boolean }, members: readonly MemberLike[], subject: AccessSubject): Role | null {
    if (subject.admin) return 'admin';
    if (!subject.use) return null;
    // A flow has no account and no groups: a project is open to it only through its membership (a public project is not)
    if (subject.flowId !== undefined) return members.find((m) => m.kind === 'flow' && m.subjectId === subject.flowId)?.role ?? null;
    const groups = new Set(subject.groups.map((g) => g.toLowerCase()));
    let best: Role | null = null;
    for (const m of members) {
        const mine = m.kind === 'user' ? subject.userId !== undefined && m.subjectId === subject.userId : m.kind === 'group' && groups.has(m.subjectId.toLowerCase());
        if (mine && (best === null || ROLE_RANK[m.role] > ROLE_RANK[best])) best = m.role;
    }
    if (best) return best;
    return project.private ? null : 'viewer';
}

/** Whether the account, or one of its groups, is in the project's members list (`tasks:admin` and a public project give a role without it). */
export function isMemberOf(members: readonly MemberLike[], subject: AccessSubject): boolean {
    if (subject.flowId !== undefined) return members.some((m) => m.kind === 'flow' && m.subjectId === subject.flowId);
    const groups = new Set(subject.groups.map((g) => g.toLowerCase()));
    return members.some((m) => (m.kind === 'user' ? subject.userId !== undefined && m.subjectId === subject.userId : m.kind === 'group' && groups.has(m.subjectId.toLowerCase())));
}

/** Whether an account (an assignee, a mention) can see a project: the same rule as {@link roleIn} for someone else. */
export const canSeeProject = (project: { private: boolean }, members: readonly MemberLike[], subject: AccessSubject): boolean => roleIn(project, members, subject) !== null;

// ---------------------------------------------------------------------------------------------------------------- statuses

export interface StatusLike {
    id: string;
    category: StatusCategory;
}

/** A workflow keeps at least one `todo` and one `done` status and at most {@link LIMITS.statusesPerProject}. Returns the problems. */
export function workflowProblems(statuses: readonly StatusLike[]): string[] {
    const problems: string[] = [];
    if (!statuses.some((s) => s.category === 'todo')) problems.push('a project keeps at least one todo status');
    if (!statuses.some((s) => s.category === 'done')) problems.push('a project keeps at least one done status');
    if (statuses.length > LIMITS.statusesPerProject) problems.push(`a project has at most ${LIMITS.statusesPerProject} statuses`);
    return problems;
}

export type StatusRuleCode = 'move_to_required' | 'move_to_unknown' | 'move_to_same' | 'last_of_category';

/**
 * Whether a status may be deleted: `moveTo` names another status of the project, and the workflow still has a `todo` and a `done`
 * status without it. Returns the code of the first rule broken, or null.
 */
export function deleteStatusProblem(statuses: readonly StatusLike[], id: string, moveTo: string | undefined | null): StatusRuleCode | null {
    if (!moveTo) return 'move_to_required';
    if (moveTo === id) return 'move_to_same';
    if (!statuses.some((s) => s.id === moveTo)) return 'move_to_unknown';
    return workflowProblems(statuses.filter((s) => s.id !== id)).length ? 'last_of_category' : null;
}

/** Whether a status may change category (the workflow must still hold a `todo` and a `done` status). */
export function changeCategoryProblem(statuses: readonly StatusLike[], id: string, category: StatusCategory): StatusRuleCode | null {
    return workflowProblems(statuses.map((s) => (s.id === id ? { ...s, category } : s))).length ? 'last_of_category' : null;
}

/**
 * `completedAt` after a task changes status: set when it enters a `done` status (a new task in one too), cleared when it leaves, kept
 * when it stays in `done` (set if it had none), null otherwise. `from` is null for a new task.
 */
export function completedAtAfter(from: StatusCategory | null, to: StatusCategory, current: string | null, now: string): string | null {
    if (to !== 'done') return null;
    return from === 'done' ? (current ?? now) : now;
}

/** The statuses of a new project (settings `defaultStatuses`): Backlog, To do, In progress, Review, Done, Cancelled. */
export const DEFAULT_STATUSES: ReadonlyArray<{ name: string; category: StatusCategory; color: string | null }> = [
    { name: 'Backlog', category: 'todo', color: '#94a3b8' },
    { name: 'To do', category: 'todo', color: '#64748b' },
    { name: 'In progress', category: 'active', color: '#3b82f6' },
    { name: 'Review', category: 'active', color: '#a855f7' },
    { name: 'Done', category: 'done', color: '#22c55e' },
    { name: 'Cancelled', category: 'done', color: '#ef4444' },
];

/** The status a new task starts in: the first `todo` status by position. */
export function defaultStatusOf<T extends StatusLike & { position: number }>(statuses: readonly T[]): T | undefined {
    return [...statuses].filter((s) => s.category === 'todo').sort((a, b) => a.position - b.position || (a.id < b.id ? -1 : 1))[0];
}

// ---------------------------------------------------------------------------------------------------------------- moves

export interface Anchor {
    id: string;
    rank: string;
}

/**
 * What the store read at the place of a move, in the target status without the moving task: its last task, and for each neighbour
 * the move names (`before`, `after`) the task itself (absent when it is not in that status) and the one beside it.
 */
export interface MoveWindow {
    last: Anchor | null;
    before?: { anchor: Anchor; prev: Anchor | null };
    after?: { anchor: Anchor; next: Anchor | null };
}

export type MovePlan = { rank: string; renumber: boolean } | { tie: true };

const before_ = (a: Anchor, b: Anchor): boolean => a.rank < b.rank || (a.rank === b.rank && a.id < b.id);

/**
 * The rank of a moved task (section 7). Rules, in order:
 * 1. a neighbour that is not in the target status (or is the moving task) does not count; with none left the task goes to the end;
 * 2. `before: B`: right above B (between B's predecessor and B); `after: A`: right below A (between A and A's successor);
 * 3. both, with A above B: between A and B; both in any other order: `before` alone;
 * 4. neighbours with the same rank cannot take a rank between them: `{ tie: true }` (the column is renumbered, then the move planned again);
 * 5. a rank longer than 64 characters is kept and asks for the renumbering of the column after the write (`renumber: true`).
 */
export function planMove(window: MoveWindow): MovePlan {
    const between = (lower: Anchor | null, upper: Anchor | null): MovePlan => {
        if (lower && upper && lower.rank >= upper.rank) return { tie: true };
        let rank: string;
        try {
            rank = rankBetween(lower?.rank ?? null, upper?.rank ?? null);
        } catch {
            // A malformed stored rank: the column is renumbered
            return { tie: true };
        }
        return { rank, renumber: rank.length > MAX_RANK_LENGTH };
    };
    const { before, after } = window;
    if (before && after && before_(after.anchor, before.anchor)) return between(after.anchor, before.anchor);
    if (before) return between(before.prev, before.anchor);
    if (after) return between(after.anchor, after.next);
    return between(window.last, null);
}

/** The where-from and where-to of a status change, as the data of `task:moved` (a status that is already gone reads as none). */
export function statusMoveData(from: { id: string; category: StatusCategory } | undefined, to: { id: string; category: StatusCategory }) {
    return { fromStatusId: from?.id ?? null, toStatusId: to.id, fromCategory: from?.category ?? null, toCategory: to.category };
}

/** The rank a move gets and whether the column is renumbered after the write. */
export interface Placement {
    rank: string;
    renumber: boolean;
}

/** A tie that is still there after a renumbering: the card goes to the end of the column (the column is then renumbered, whatever the rank). */
function placedAtEnd(window: MoveWindow): Placement {
    const plan = planMove({ last: window.last });
    return 'tie' in plan ? { rank: rankAfter(null), renumber: true } : plan;
}

/**
 * The rank of a card written into a column, planned inside the write transaction (spec section 16): from the window as it is read
 * there; on a tie the column is renumbered and the window read again; a tie after that puts the card at the end. Never throws.
 * `read` and `renumber` run in the transaction of the write (the memory store runs them in one step).
 */
export function planPlacement(read: () => MoveWindow, renumber: () => void): Placement {
    const first = planMove(read());
    if (!('tie' in first)) return first;
    renumber();
    const window = read();
    const second = planMove(window);
    return 'tie' in second ? placedAtEnd(window) : second;
}

/** {@link planPlacement} for a store that reads in a database transaction. */
export async function planPlacementAsync(read: () => Promise<MoveWindow>, renumber: () => Promise<void>): Promise<Placement> {
    const first = planMove(await read());
    if (!('tie' in first)) return first;
    await renumber();
    const window = await read();
    const second = planMove(window);
    return 'tie' in second ? placedAtEnd(window) : second;
}

/** True for a stored rank the rules can use. */
export const usableRank = (rank: unknown): rank is string => isRank(rank);

// ---------------------------------------------------------------------------------------------------------------- mentions

/** The user names written as `@name` in a text, in order of appearance, without repeats; code (fenced or inline) is skipped. */
export function parseMentions(text: string): string[] {
    const plain = text.replace(/```[\s\S]*?```/g, ' ').replace(/`[^`\n]*`/g, ' ');
    const seen = new Set<string>();
    const out: string[] = [];
    // `@` not after a word character or `@` (an e-mail address is not a mention); a name has letters, digits, `_`, `.`, `-`
    const pattern = /(^|[^\w@])@([A-Za-z0-9_][A-Za-z0-9_.-]{0,63})/g;
    for (let m = pattern.exec(plain); m; m = pattern.exec(plain)) {
        const name = m[2].replace(/[.-]+$/, '');
        const key = name.toLowerCase();
        if (name && !seen.has(key)) {
            seen.add(key);
            out.push(name);
        }
    }
    return out;
}

/** The names a new text mentions that the old one did not (case-insensitive): the mentions an edit adds, the only ones that are checked. */
export function addedMentionNames(before: string, after: string): string[] {
    const had = new Set(parseMentions(before).map((n) => n.toLowerCase()));
    return parseMentions(after).filter((n) => !had.has(n.toLowerCase()));
}

// ---------------------------------------------------------------------------------------------------------------- names

/** A name compared loosely, the matcher of the commands and tools: case, and spaces, `-` and `_` count alike (`in-progress` is `In progress`). */
export const looseName = (text: string): string => String(text ?? '').trim().toLowerCase().replace(/[\s_-]+/g, ' ');


// ---------------------------------------------------------------------------------------------------------------- dates

/**
 * A due or start time as written (`2026-12-30`, `2026-12-30T08:15`, `2026-12-30T08:15:30.5Z`, `2026-12-30 08:15:30+02:00`; no zone: UTC) as
 * ISO 8601 UTC text with milliseconds, or null when it is not a real date (31 February, hour 24, other formats).
 */
export function parseDateText(value: string): string | null {
    const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|[+-]\d{2}:?\d{2})?)?$/.exec(value);
    if (!m) return null;
    const [y, mo, d, h, mi, sec] = [m[1], m[2], m[3], m[4] ?? '0', m[5] ?? '0', m[6] ?? '0'].map(Number);
    // `new Date` rolls 31 February over to March: the parts are checked on their own
    const daysIn = new Date(Date.UTC(y, mo, 0)).getUTCDate();
    if (mo < 1 || mo > 12 || d < 1 || d > daysIn || h > 23 || mi > 59 || sec > 59) return null;
    const parsed = new Date(m[4] === undefined ? `${m[1]}-${m[2]}-${m[3]}T00:00:00.000Z` : m[8] ? value.replace(' ', 'T') : `${value.replace(' ', 'T')}Z`);
    return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

/**
 * A due date (spec section 17): a calendar day. Takes `YYYY-MM-DD` or an ISO date-time (`2026-12-30T23:15-08:00`, `2026-12-30 08:15`) and
 * keeps only the date part exactly as written; answers `YYYY-MM-DDT00:00:00.000Z` (it names the day, it is not an instant), or null when the
 * text is not a real date or time (31 February, hour 24, other formats).
 */
export function parseDueDay(value: string): string | null {
    if (parseDateText(value) === null) return null;
    return `${value.slice(0, 10)}T00:00:00.000Z`;
}

// ---------------------------------------------------------------------------------------------------------------- records

export interface ProjectRecord {
    id: string;
    key: string;
    name: string;
    description: string;
    private: boolean;
    archivedAt: string | null;
    nextNumber: number;
    version: number;
    createdAt: string;
    updatedAt: string;
}

export interface MemberRecord extends MemberLike {
    projectId: string;
}

export interface StatusRecord {
    id: string;
    projectId: string;
    name: string;
    category: StatusCategory;
    position: number;
    color: string | null;
}

export interface LabelRecord {
    id: string;
    projectId: string;
    name: string;
    color: string | null;
}

export interface TaskRecord {
    id: string;
    projectId: string;
    number: number;
    title: string;
    description: string;
    statusId: string;
    priority: Priority;
    reporterId: string | null;
    parentId: string | null;
    dueAt: string | null;
    startAt: string | null;
    rank: string;
    completedAt: string | null;
    version: number;
    source: string | null;
    sourceRef: string | null;
    deletedAt: string | null;
    createdAt: string;
    updatedAt: string;
    assignees: string[];
    labels: string[];
}

export interface CommentRecord {
    id: string;
    taskId: string;
    authorId: string;
    body: string;
    editedAt: string | null;
    deletedAt: string | null;
    createdAt: string;
    updatedAt: string;
    /** A comment a step of a flow wrote: the step's key (`<runId>:<nodeId>:<visit>`), so a retried step writes it once. */
    sourceRef?: string | null;
}

export type ActivityKind = 'created' | 'changed' | 'commented' | 'comment_edited' | 'comment_deleted' | 'deleted';

export interface ActivityRecord {
    id: string;
    taskId: string;
    actorId: string;
    at: string;
    kind: ActivityKind;
    field: string | null;
    from: unknown;
    to: unknown;
}

export interface MentionRecord {
    id: string;
    taskId: string;
    commentId: string | null;
    userId: string;
    byId: string;
    at: string;
    readAt: string | null;
}
