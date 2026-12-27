import type { PageRequest } from '@qodalis/cli-server-abstractions';
import {
    PRIORITY_WEIGHT,
    type ActivityRecord,
    type Anchor,
    type CommentRecord,
    type LabelRecord,
    type MemberRecord,
    type MentionRecord,
    type MoveWindow,
    type ProjectRecord,
    type StatusCategory,
    type StatusRecord,
    type TaskRecord,
} from './model';
import { looseName, planPlacement } from './model';
import { spreadRanks, rankAfter } from './ranks';
import {
    KeyTakenError,
    StatusGoneError,
    type MovedTask,
    compareTaskRows,
    type AccessScope,
    type BoardColumn,
    type CompletedEffect,
    type MyWorkKind,
    type MyWorkQuery,
    type MyWorkRow,
    type CreatedTask,
    type NewTask,
    type Page,
    type ProjectListQuery,
    type ProjectRow,
    type TaskChange,
    type TaskQuery,
    type TaskRow,
    type TasksStore,
    type Updated,
} from './store';

const clone = <T>(value: T): T => structuredClone(value);
const page = <T>(all: T[], paging: PageRequest): Page<T> => ({ items: all.slice(paging.skip, paging.skip + paging.size), total: all.length });
const byRank = (a: { rank: string; id: string }, b: { rank: string; id: string }) => (a.rank < b.rank ? -1 : a.rank > b.rank ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
const cmp = (a: string | number, b: string | number) => (a < b ? -1 : a > b ? 1 : 0);

/** The projects and tasks in memory: lost on a restart (development, tests). Every write runs without awaiting, so it is atomic. */
export class MemoryTasksStore implements TasksStore {
    readonly kind = 'memory' as const;
    private readonly projects = new Map<string, ProjectRecord>();
    private members: MemberRecord[] = [];
    private readonly statuses = new Map<string, StatusRecord>();
    private readonly labels = new Map<string, LabelRecord>();
    private readonly tasks = new Map<string, TaskRecord>();
    private readonly comments = new Map<string, CommentRecord>();
    private activity: ActivityRecord[] = [];
    private watchers: Array<{ taskId: string; userId: string }> = [];
    private mentions: MentionRecord[] = [];

    async ready(): Promise<void> {}
    async close(): Promise<void> {}

    // ------------------------------------------------------------------ helpers

    private membersOf(projectId: string): MemberRecord[] {
        return this.members.filter((m) => m.projectId === projectId);
    }

    private visible(project: ProjectRecord, scope: AccessScope): boolean {
        if ('all' in scope) return true;
        if (!project.private && !scope.membersOnly) return true;
        const groups = new Set(scope.groups.map((g) => g.toLowerCase()));
        return this.membersOf(project.id).some((m) => (m.kind === 'user' ? m.subjectId === scope.userId : m.kind === 'group' && groups.has(m.subjectId.toLowerCase())));
    }

    private categoryOf(statusId: string): StatusCategory | undefined {
        return this.statuses.get(statusId)?.category;
    }

    private row(task: TaskRecord): TaskRow {
        const { description: _description, ...rest } = task;
        const subtasks = [...this.tasks.values()].filter((t) => t.parentId === task.id && t.deletedAt === null).length;
        return { ...clone(rest), subtaskCount: subtasks, parentNumber: task.parentId ? (this.tasks.get(task.parentId)?.number ?? null) : null };
    }

    private column(statusId: string, exclude?: string): TaskRecord[] {
        return [...this.tasks.values()].filter((t) => t.statusId === statusId && t.deletedAt === null && t.id !== exclude).sort(byRank);
    }

    private renumber(statusId: string): void {
        const column = this.column(statusId);
        const ranks = spreadRanks(column.length);
        column.forEach((t, i) => (t.rank = ranks[i]));
    }

    // ------------------------------------------------------------------ projects

    async createProject(project: ProjectRecord, statuses: StatusRecord[], members: MemberRecord[]): Promise<void> {
        if ([...this.projects.values()].some((p) => p.key === project.key)) throw new KeyTakenError(project.key);
        this.projects.set(project.id, clone(project));
        for (const s of statuses) this.statuses.set(s.id, clone(s));
        this.members.push(...clone(members));
    }

    async getProject(by: { id: string } | { key: string }): Promise<ProjectRecord | undefined> {
        const found = 'id' in by ? this.projects.get(by.id) : [...this.projects.values()].find((p) => p.key === by.key);
        return found ? clone(found) : undefined;
    }

    async getProjects(ids: string[]): Promise<ProjectRecord[]> {
        return ids.map((id) => this.projects.get(id)).filter((p): p is ProjectRecord => !!p).map(clone);
    }

    async listProjects(query: ProjectListQuery): Promise<Page<ProjectRow>> {
        const needle = query.q?.trim().toLowerCase();
        const all = [...this.projects.values()]
            .filter((p) => this.visible(p, query.scope))
            .filter((p) => (query.archived === 'all' ? true : query.archived === 'true' ? p.archivedAt !== null : p.archivedAt === null))
            .filter((p) => !needle || p.name.toLowerCase().includes(needle) || p.key.toLowerCase().includes(needle) || p.description.toLowerCase().includes(needle))
            .sort((a, b) => cmp(a.name.toLowerCase(), b.name.toLowerCase()) || cmp(a.id, b.id));
        const out = page(all, query.paging);
        return {
            total: out.total,
            items: out.items.map((p) => {
                const live = [...this.tasks.values()].filter((t) => t.projectId === p.id && t.deletedAt === null);
                return { ...clone(p), taskCount: live.length, openCount: live.filter((t) => this.categoryOf(t.statusId) !== 'done').length };
            }),
        };
    }

    async updateProject(id: string, expectedVersion: number | undefined, patch: Partial<Pick<ProjectRecord, 'name' | 'description' | 'private' | 'archivedAt'>>, now: string): Promise<Updated<ProjectRecord>> {
        const project = this.projects.get(id);
        if (!project) return { ok: false, reason: 'not_found' };
        if (expectedVersion !== undefined && project.version !== expectedVersion) return { ok: false, reason: 'conflict', current: clone(project) };
        Object.assign(project, patch, { version: project.version + 1, updatedAt: now });
        return { ok: true, value: clone(project) };
    }

    async deleteProject(id: string): Promise<void> {
        const taskIds = new Set([...this.tasks.values()].filter((t) => t.projectId === id).map((t) => t.id));
        this.removeTasks(taskIds);
        for (const [sid, s] of this.statuses) if (s.projectId === id) this.statuses.delete(sid);
        for (const [lid, l] of this.labels) if (l.projectId === id) this.labels.delete(lid);
        this.members = this.members.filter((m) => m.projectId !== id);
        this.projects.delete(id);
    }

    private removeTasks(ids: Set<string>): void {
        for (const id of ids) this.tasks.delete(id);
        for (const [cid, c] of this.comments) if (ids.has(c.taskId)) this.comments.delete(cid);
        this.activity = this.activity.filter((a) => !ids.has(a.taskId));
        this.watchers = this.watchers.filter((w) => !ids.has(w.taskId));
        this.mentions = this.mentions.filter((m) => !ids.has(m.taskId));
    }

    async getMembers(projectId: string): Promise<MemberRecord[]> {
        return clone(this.membersOf(projectId));
    }

    async getMembersOf(projectIds: string[]): Promise<MemberRecord[]> {
        const wanted = new Set(projectIds);
        return clone(this.members.filter((m) => wanted.has(m.projectId)));
    }

    async replaceMembers(projectId: string, members: MemberRecord[], _now: string): Promise<void> {
        this.members = [...this.members.filter((m) => m.projectId !== projectId), ...clone(members)];
    }

    async memberSubjects(kind: MemberRecord['kind']): Promise<string[]> {
        return [...new Set(this.members.filter((m) => m.kind === kind).map((m) => m.subjectId))].sort();
    }

    async membershipsOf(kind: MemberRecord['kind'], subjectId: string): Promise<MemberRecord[]> {
        return clone(this.members.filter((m) => m.kind === kind && m.subjectId === subjectId));
    }

    async removeMembersOf(kind: MemberRecord['kind'], subjectId: string): Promise<string[]> {
        const gone = this.members.filter((m) => m.kind === kind && m.subjectId === subjectId);
        this.members = this.members.filter((m) => !(m.kind === kind && m.subjectId === subjectId));
        return [...new Set(gone.map((m) => m.projectId))];
    }

    // ------------------------------------------------------------------ workflow

    async listStatuses(projectId: string): Promise<StatusRecord[]> {
        return clone([...this.statuses.values()].filter((s) => s.projectId === projectId).sort((a, b) => a.position - b.position || cmp(a.id, b.id)));
    }

    async getStatuses(ids: string[]): Promise<StatusRecord[]> {
        return ids.map((id) => this.statuses.get(id)).filter((s): s is StatusRecord => !!s).map(clone);
    }

    async insertStatus(status: StatusRecord, _now: string): Promise<void> {
        this.statuses.set(status.id, clone(status));
    }

    async updateStatus(status: StatusRecord, completed: CompletedEffect, now: string): Promise<void> {
        const current = this.statuses.get(status.id);
        if (!current) return;
        this.statuses.set(status.id, clone({ ...status, position: current.position }));
        if (completed === 'keep') return;
        for (const t of this.tasks.values()) {
            if (t.statusId !== status.id || t.deletedAt !== null) continue;
            if (completed === 'set') t.completedAt = t.completedAt ?? now;
            else if (completed === 'clear') t.completedAt = null;
            t.version += 1;
            t.updatedAt = now;
        }
    }

    async reorderStatuses(projectId: string, ids: string[], _now: string): Promise<void> {
        ids.forEach((id, i) => {
            const s = this.statuses.get(id);
            if (s && s.projectId === projectId) s.position = i;
        });
    }

    async deleteStatus(projectId: string, id: string, moveTo: string, completed: CompletedEffect, now: string): Promise<MovedTask[]> {
        for (const sid of [id, moveTo]) if (this.statuses.get(sid)?.projectId !== projectId) throw new StatusGoneError(sid);
        // Every task of the status, deleted ones too (they keep a status), in their order, after the last task of the target
        const moving = [...this.tasks.values()].filter((t) => t.statusId === id && t.projectId === projectId).sort(byRank);
        let last = this.column(moveTo).pop()?.rank ?? null;
        for (const t of moving) {
            last = rankAfter(last);
            t.statusId = moveTo;
            t.rank = last;
            t.version += 1;
            t.updatedAt = now;
            if (completed === 'set') t.completedAt = t.completedAt ?? now;
            else if (completed === 'clear') t.completedAt = null;
        }
        this.statuses.delete(id);
        // Positions stay a gapless order
        [...this.statuses.values()].filter((s) => s.projectId === projectId).sort((a, b) => a.position - b.position).forEach((s, i) => (s.position = i));
        if ([...moving].some((t) => t.rank.length > 64)) this.renumber(moveTo);
        return moving.filter((t) => t.deletedAt === null).map((t) => ({ id: t.id, number: t.number, version: t.version }));
    }

    // ------------------------------------------------------------------ labels

    async listLabels(projectId: string): Promise<LabelRecord[]> {
        return clone([...this.labels.values()].filter((l) => l.projectId === projectId).sort((a, b) => cmp(a.name.toLowerCase(), b.name.toLowerCase()) || cmp(a.id, b.id)));
    }

    async getLabels(ids: string[]): Promise<LabelRecord[]> {
        return ids.map((id) => this.labels.get(id)).filter((l): l is LabelRecord => !!l).map(clone);
    }

    async insertLabel(label: LabelRecord, _now: string): Promise<void> {
        this.labels.set(label.id, clone(label));
    }

    async updateLabel(label: LabelRecord, _now: string): Promise<void> {
        if (this.labels.has(label.id)) this.labels.set(label.id, clone(label));
    }

    async deleteLabel(projectId: string, id: string): Promise<void> {
        const label = this.labels.get(id);
        if (!label || label.projectId !== projectId) return;
        this.labels.delete(id);
        for (const t of this.tasks.values()) t.labels = t.labels.filter((l) => l !== id);
    }

    // ------------------------------------------------------------------ tasks

    async countFlowTasks(by: { sourceRef: string } | { runId: string } | { reporterId: string; since: string }): Promise<number> {
        const match = (t: { sourceRef: string | null; reporterId: string | null; createdAt: string }): boolean =>
            'sourceRef' in by ? t.sourceRef === by.sourceRef
            // A run's own tasks: the key is `<runId>:<nodeId>:<visit>`, so the run id is the whole ref or what comes before the first colon (not any prefix)
            : 'runId' in by ? t.sourceRef === by.runId || (!!t.sourceRef && t.sourceRef.startsWith(`${by.runId}:`))
            : t.reporterId === by.reporterId && t.createdAt >= by.since;
        return [...this.tasks.values()].filter((t) => t.source === 'flows' && match(t)).length;
    }

    async createTask(input: NewTask, now: string): Promise<CreatedTask> {
        const project = this.projects.get(input.projectId);
        if (!project) throw new Error('unknown project');
        if (input.dedupe && input.source && input.sourceRef) {
            const there = [...this.tasks.values()].find((t) => t.projectId === input.projectId && t.source === input.source && t.sourceRef === input.sourceRef && t.deletedAt === null);
            if (there && input.source === 'flows') return { ...clone(there), existed: true };
        }
        if (this.tasks.has(input.id)) throw new Error(`duplicate task id ${input.id}`);
        if (this.statuses.get(input.statusId)?.projectId !== input.projectId) throw new StatusGoneError(input.statusId);
        // Everything that can fail is checked above: the number is taken only for an insert that happens
        const { activity, watchers, mentions, ...rest } = input;
        const number = project.nextNumber;
        project.nextNumber = number + 1;
        const rank = rest.rank ?? rankAfter(this.column(rest.statusId).pop()?.rank ?? null);
        const task: TaskRecord = { ...clone(rest), rank, assignees: [...rest.assignees].sort(), labels: [...rest.labels].sort(), number, version: 1, deletedAt: null, updatedAt: rest.createdAt };
        this.tasks.set(task.id, task);
        if (input.rank === undefined && rank.length > 64) this.renumber(task.statusId);
        this.activity.push(...clone(activity));
        for (const userId of watchers) if (!this.watchers.some((w) => w.taskId === task.id && w.userId === userId)) this.watchers.push({ taskId: task.id, userId });
        this.mentions.push(...clone(mentions));
        void now;
        return clone(task);
    }

    async getTask(by: { id: string } | { projectId: string; number: number }): Promise<TaskRecord | undefined> {
        const found = 'id' in by ? this.tasks.get(by.id) : [...this.tasks.values()].find((t) => t.projectId === by.projectId && t.number === by.number);
        return found && found.deletedAt === null ? clone(found) : undefined;
    }

    private matches(t: TaskRecord, q: TaskQuery): boolean {
        if (t.deletedAt !== null) return false;
        const project = this.projects.get(t.projectId);
        if (!project || !this.visible(project, q.scope)) return false;
        if (q.projectId && t.projectId !== q.projectId) return false;
        const status = this.statuses.get(t.statusId);
        if (q.statusId && t.statusId !== q.statusId) return false;
        if (q.statusName && (status ? looseName(status.name) : '') !== looseName(q.statusName)) return false;
        if (q.category === 'open' ? status?.category === 'done' : q.category && status?.category !== q.category) return false;
        if (q.assigneeId && !t.assignees.includes(q.assigneeId)) return false;
        if (q.reporterId && t.reporterId !== q.reporterId) return false;
        if (q.labelId && !t.labels.includes(q.labelId)) return false;
        if (q.labelName && !t.labels.some((id) => this.labels.get(id)?.name.toLowerCase() === q.labelName!.toLowerCase())) return false;
        if (q.priority && t.priority !== q.priority) return false;
        if (q.parentId === 'none' ? t.parentId !== null : q.parentId ? t.parentId !== q.parentId : false) return false;
        if (q.due) {
            if (q.due === 'none') {
                if (t.dueAt !== null) return false;
            } else {
                if (t.dueAt === null) return false;
                if (q.due === 'overdue' && !(t.dueAt < q.startOfToday && status?.category !== 'done')) return false;
                if (q.due === 'today' && !(t.dueAt >= q.startOfToday && t.dueAt < q.endOfToday)) return false;
                if (q.due === 'week' && !(t.dueAt >= q.startOfToday && t.dueAt < q.endOfWeek)) return false;
            }
        }
        if ((q.dueFrom !== undefined || q.dueTo !== undefined) && (t.dueAt === null || (q.dueFrom !== undefined && t.dueAt < q.dueFrom) || (q.dueTo !== undefined && t.dueAt >= q.dueTo))) return false;
        const needle = q.q?.trim().toLowerCase();
        if (needle) {
            const refMatch = !!q.qRef && project.key === q.qRef.key && t.number === q.qRef.number;
            if (!refMatch && !t.title.toLowerCase().includes(needle) && !t.description.toLowerCase().includes(needle)) return false;
        }
        return true;
    }

    async listTasks(query: TaskQuery): Promise<Page<TaskRow>> {
        const keyOf = (r: TaskRow) => this.projects.get(r.projectId)?.key ?? '';
        const all = [...this.tasks.values()]
            .filter((t) => this.matches(t, query))
            .map((t) => this.row(t))
            .sort((a, b) => compareTaskRows(a, b, query.sort, keyOf, (p) => PRIORITY_WEIGHT[p]));
        return page(all, query.paging);
    }

    async board(projectId: string, perStatus: number): Promise<BoardColumn[]> {
        const out: BoardColumn[] = [];
        for (const s of await this.listStatuses(projectId)) {
            const column = this.column(s.id);
            out.push({ statusId: s.id, total: column.length, items: column.slice(0, perStatus).map((t) => this.row(t)) });
        }
        return out;
    }

    async boardPage(projectId: string, statusId: string, paging: PageRequest): Promise<Page<TaskRow>> {
        const status = this.statuses.get(statusId);
        if (!status || status.projectId !== projectId) return { items: [], total: 0 };
        const out = page(this.column(statusId), paging);
        return { total: out.total, items: out.items.map((t) => this.row(t)) };
    }

    async updateTask(id: string, change: TaskChange): Promise<Updated<TaskRecord>> {
        const task = this.tasks.get(id);
        if (!task || task.deletedAt !== null) return { ok: false, reason: 'not_found' };
        // The status the task is written into (a move inside its column carries only `place`) must still be one of its project
        for (const target of new Set([change.set.statusId, change.place?.statusId])) {
            if (target !== undefined && this.statuses.get(target)?.projectId !== task.projectId) throw new StatusGoneError(target);
        }
        if (change.expectedVersion !== undefined && task.version !== change.expectedVersion) return { ok: false, reason: 'conflict', current: clone(task) };
        // ... and the task must still be in it when `set` has no status
        if (change.place && change.set.statusId === undefined && task.statusId !== change.place.statusId) throw new StatusGoneError(change.place.statusId);
        let renumberAfter = !!change.renumberColumn;
        const set = { ...change.set };
        if (change.place) {
            const place = change.place;
            const plan = planPlacement(
                () => this.windowOf(place.statusId, id, place.before, place.after),
                () => this.renumber(place.statusId),
            );
            set.rank = plan.rank;
            renumberAfter = renumberAfter || plan.renumber;
        }
        Object.assign(task, set, { version: task.version + 1, updatedAt: change.now });
        if (change.assignees) task.assignees = [...change.assignees].sort();
        if (change.labels) task.labels = [...change.labels].sort();
        this.activity.push(...clone(change.activity));
        for (const userId of change.watchers) if (!this.watchers.some((w) => w.taskId === id && w.userId === userId)) this.watchers.push({ taskId: id, userId });
        this.mentions.push(...clone(change.mentions));
        if (renumberAfter) this.renumber(task.statusId);
        return { ok: true, value: clone(task) };
    }

    async countSubtasks(taskId: string): Promise<number> {
        return [...this.tasks.values()].filter((t) => t.parentId === taskId && t.deletedAt === null).length;
    }

    async softDeleteTask(id: string, expectedVersion: number | undefined, activity: ActivityRecord, now: string): Promise<Updated<TaskRecord>> {
        const task = this.tasks.get(id);
        if (!task || task.deletedAt !== null) return { ok: false, reason: 'not_found' };
        if (expectedVersion !== undefined && task.version !== expectedVersion) return { ok: false, reason: 'conflict', current: clone(task) };
        for (const t of this.tasks.values()) if (t.parentId === id && t.deletedAt === null) Object.assign(t, { deletedAt: now, version: t.version + 1, updatedAt: now });
        Object.assign(task, { deletedAt: now, version: task.version + 1, updatedAt: now });
        this.activity.push(clone(activity));
        return { ok: true, value: clone(task) };
    }

    async purgeDeleted(before: string): Promise<number> {
        const ids = new Set([...this.tasks.values()].filter((t) => t.deletedAt !== null && t.deletedAt < before).map((t) => t.id));
        this.removeTasks(ids);
        return ids.size;
    }

    // ------------------------------------------------------------------ the place of a task in a column

    /** The window of a move, read synchronously (a write plans its rank in the same step it writes). */
    private windowOf(statusId: string, excludeId: string | undefined, before: string | undefined, after: string | undefined): MoveWindow {
        const column = this.column(statusId, excludeId);
        const anchor = (t: TaskRecord): Anchor => ({ id: t.id, rank: t.rank });
        const window: MoveWindow = { last: column.length ? anchor(column[column.length - 1]) : null };
        const b = before ? column.findIndex((t) => t.id === before) : -1;
        if (b >= 0) window.before = { anchor: anchor(column[b]), prev: b > 0 ? anchor(column[b - 1]) : null };
        const a = after ? column.findIndex((t) => t.id === after) : -1;
        if (a >= 0) window.after = { anchor: anchor(column[a]), next: a < column.length - 1 ? anchor(column[a + 1]) : null };
        return window;
    }

    async columnWindow(statusId: string, excludeId: string | undefined, before: string | undefined, after: string | undefined): Promise<MoveWindow> {
        return this.windowOf(statusId, excludeId, before, after);
    }

    async renumberColumn(statusId: string, _now: string): Promise<void> {
        this.renumber(statusId);
    }

    async lastRank(statusId: string): Promise<Anchor | null> {
        const last = this.column(statusId).pop();
        return last ? { id: last.id, rank: last.rank } : null;
    }

    // ------------------------------------------------------------------ comments, activity, watchers, mentions

    async insertComment(comment: CommentRecord, activity: ActivityRecord, mentions: MentionRecord[], watchers: string[]): Promise<CommentRecord | undefined> {
        if (comment.sourceRef) {
            const there = [...this.comments.values()].find((c) => c.taskId === comment.taskId && c.sourceRef === comment.sourceRef && c.deletedAt === null);
            if (there) return clone(there);
        }
        this.comments.set(comment.id, clone(comment));
        this.activity.push(clone(activity));
        this.mentions.push(...clone(mentions));
        for (const userId of watchers) if (!this.watchers.some((w) => w.taskId === comment.taskId && w.userId === userId)) this.watchers.push({ taskId: comment.taskId, userId });
        return undefined;
    }

    async getComment(id: string): Promise<CommentRecord | undefined> {
        const c = this.comments.get(id);
        return c ? clone(c) : undefined;
    }

    async updateComment(id: string, patch: { body?: string; editedAt?: string | null; deletedAt?: string | null }, activity: ActivityRecord, mentions: MentionRecord[], now: string): Promise<CommentRecord | undefined> {
        const c = this.comments.get(id);
        if (!c) return undefined;
        Object.assign(c, patch, { updatedAt: now });
        this.activity.push(clone(activity));
        this.mentions.push(...clone(mentions));
        return clone(c);
    }

    async listComments(taskId: string, paging: PageRequest): Promise<Page<CommentRecord>> {
        return clone(page([...this.comments.values()].filter((c) => c.taskId === taskId).sort((a, b) => cmp(a.createdAt, b.createdAt) || cmp(a.id, b.id)), paging));
    }

    async listActivity(taskId: string, paging: PageRequest): Promise<Page<ActivityRecord>> {
        return clone(page(this.activity.filter((a) => a.taskId === taskId).sort((a, b) => cmp(b.at, a.at) || cmp(b.id, a.id)), paging));
    }

    async addWatchers(taskId: string, userIds: string[], _now: string): Promise<void> {
        for (const userId of userIds) if (!this.watchers.some((w) => w.taskId === taskId && w.userId === userId)) this.watchers.push({ taskId, userId });
    }

    async removeWatcher(taskId: string, userId: string): Promise<void> {
        this.watchers = this.watchers.filter((w) => !(w.taskId === taskId && w.userId === userId));
    }

    async listWatchers(taskId: string): Promise<string[]> {
        return this.watchers.filter((w) => w.taskId === taskId).map((w) => w.userId).sort();
    }

    async markMentionsRead(userId: string, scope: AccessScope, now: string, taskIds?: string[]): Promise<number> {
        const wanted = taskIds ? new Set(taskIds) : undefined;
        let n = 0;
        for (const m of this.mentions) {
            if (m.userId !== userId || m.readAt !== null || (wanted && !wanted.has(m.taskId))) continue;
            const task = this.tasks.get(m.taskId);
            const project = task ? this.projects.get(task.projectId) : undefined;
            if (!task || task.deletedAt !== null || !project || !this.visible(project, scope)) continue;
            m.readAt = now;
            n++;
        }
        return n;
    }

    private readonly reminderRuns = new Map<string, string>();

    async claimReminderRun(day: string, now: string): Promise<boolean> {
        if (this.reminderRuns.has(day)) return false;
        this.reminderRuns.set(day, now);
        return true;
    }

    async pruneReminderRuns(before: string): Promise<number> {
        let n = 0;
        for (const [day, at] of [...this.reminderRuns]) if (at < before) (this.reminderRuns.delete(day), n++);
        return n;
    }

    // ------------------------------------------------------------------ my work

    private myTasks(kind: MyWorkKind, q: MyWorkQuery): Array<{ task: TaskRecord; at: string | null }> {
        const open = (t: TaskRecord) => t.deletedAt === null && this.categoryOf(t.statusId) !== 'done' && !this.projects.get(t.projectId)?.archivedAt && this.visible(this.projects.get(t.projectId)!, q.scope);
        const all = [...this.tasks.values()];
        switch (kind) {
            case 'assigned':
                return all.filter((t) => open(t) && t.assignees.includes(q.userId)).map((task) => ({ task, at: null }));
            case 'due':
                return all.filter((t) => open(t) && t.assignees.includes(q.userId) && t.dueAt !== null && t.dueAt < q.dueBefore).map((task) => ({ task, at: null }));
            case 'watching':
                return all.filter((t) => open(t) && this.watchers.some((w) => w.taskId === t.id && w.userId === q.userId)).map((task) => ({ task, at: null }));
            case 'mentioned': {
                const seen = new Map<string, { task: TaskRecord; at: string }>();
                for (const m of this.mentions.filter((x) => x.userId === q.userId && x.readAt === null).sort((a, b) => cmp(b.at, a.at))) {
                    const task = this.tasks.get(m.taskId);
                    if (task && task.deletedAt === null && this.visible(this.projects.get(task.projectId)!, q.scope) && !seen.has(task.id)) seen.set(task.id, { task, at: m.at });
                }
                return [...seen.values()];
            }
        }
    }

    async myWork(kind: MyWorkKind, query: MyWorkQuery): Promise<MyWorkRow[]> {
        const when = (r: { task: TaskRecord; at: string | null }) => r.at ?? r.task.createdAt;
        return this.myTasks(kind, query)
            .sort((a, b) => PRIORITY_WEIGHT[b.task.priority] - PRIORITY_WEIGHT[a.task.priority] || cmp(when(b), when(a)) || cmp(a.task.id, b.task.id))
            .slice(0, query.limit)
            .map((r) => ({ kind, task: this.row(r.task), at: r.at }));
    }

    async myWorkCounts(query: MyWorkQuery): Promise<Record<MyWorkKind, number>> {
        return { assigned: this.myTasks('assigned', query).length, due: this.myTasks('due', query).length, mentioned: this.myTasks('mentioned', query).length, watching: this.myTasks('watching', query).length };
    }
}
