import type { CliNotificationInput, CliPluginLogger, ICliNotifications } from '@qodalis/cli-server-abstractions';
import { userHolds, type DirectoryUser } from './directory';
import { TASKS_PERMISSIONS, canSeeProject, type MemberLike } from './model';

/**
 * What the plugin tells people (spec section 10), through the server's notifications service (the Console's bell). The rules are plain
 * functions of what happened; the {@link TasksNotifier} only looks who may see the project at the moment of sending and publishes.
 */

/** The kinds, in the order of precedence: a person named by two of them in one write gets the first only. */
export const NOTIFY_KINDS = ['assigned', 'mentioned', 'comment', 'status', 'due', 'overdue'] as const;
export type NotifyKind = (typeof NOTIFY_KINDS)[number];

/** Per kind: whether the plugin sends it. */
export type NotifySettings = Record<NotifyKind, boolean>;

export const DEFAULT_NOTIFY_SETTINGS: NotifySettings = { assigned: true, mentioned: true, comment: true, status: true, due: true, overdue: true };

/** What a write did, for the people it concerns. */
export interface NotifySituation {
    /** Who did it: never told. Absent for the daily job (everyone concerned is told). */
    actorId?: string;
    /** Accounts newly assigned by this write. */
    assigned?: readonly string[];
    /** Accounts newly mentioned by this write (a mention already in the text does not count). */
    mentioned?: readonly string[];
    /** A comment was added: the task's watchers and assignees. */
    commentAudience?: readonly string[];
    /** The status changed: the task's watchers. */
    statusAudience?: readonly string[];
    /** The daily job: the assignees of a task due tomorrow / overdue. */
    due?: readonly string[];
    overdue?: readonly string[];
    /** Whether the account may see the project now. */
    canSee(userId: string): boolean;
    /** Whether the plugin sends this kind. */
    enabled(kind: NotifyKind): boolean;
}

export interface NotifyTarget {
    userId: string;
    kind: NotifyKind;
}

/**
 * Who is told what. Never the actor, never an account that cannot see the project, never a kind that is switched off; one notification
 * per person (the first of {@link NOTIFY_KINDS} that names them), people in the order they were named.
 */
export function planNotifications(s: NotifySituation): NotifyTarget[] {
    const taken = new Set<string>();
    const out: NotifyTarget[] = [];
    for (const kind of NOTIFY_KINDS) {
        const named = kind === 'assigned' ? s.assigned : kind === 'mentioned' ? s.mentioned : kind === 'comment' ? s.commentAudience : kind === 'status' ? s.statusAudience : kind === 'due' ? s.due : s.overdue;
        if (!named || !s.enabled(kind)) continue;
        for (const userId of named) {
            if (!userId || taken.has(userId) || userId === s.actorId || !s.canSee(userId)) continue;
            taken.add(userId);
            out.push({ userId, kind });
        }
    }
    return out;
}

/** The facts the texts are made of. */
export interface NotifyContent {
    ref: string;
    taskId: string;
    projectKey: string;
    taskTitle: string;
    actorName?: string;
    /** The text of the comment or description that mentions or comments. */
    excerpt?: string;
    /** The status moved to. */
    statusName?: string;
    /** The due time (`due` and `overdue`). */
    dueAt?: string | null;
}

const clip = (text: string, max: number): string => {
    const plain = text.replace(/\s+/g, ' ').trim();
    return plain.length > max ? `${plain.slice(0, max - 1)}…` : plain;
};

/** The Console path of a task. */
export const taskLink = (ref: string): string => `/x/tasks?task=${ref}`;

/**
 * The notification of one kind for one person. The key names the situation (kind, task, person and what happened: the version of the
 * task, the comment, the due day), so telling the same thing twice changes nothing and each new event is a new notification.
 * Texts are English: the server's notifications carry no translations.
 */
export function notificationInput(kind: NotifyKind, userId: string, c: NotifyContent, token: string): CliNotificationInput {
    const who = c.actorName || 'Someone';
    const day = c.dueAt ? c.dueAt.slice(0, 10) : '';
    const text: Record<NotifyKind, { title: string; message: string }> = {
        assigned: { title: `${who} assigned ${c.ref} to you`, message: c.taskTitle },
        mentioned: { title: `${who} mentioned you in ${c.ref}`, message: c.excerpt ? clip(c.excerpt, 300) : c.taskTitle },
        comment: { title: `${who} commented on ${c.ref}`, message: c.excerpt ? clip(c.excerpt, 300) : c.taskTitle },
        status: { title: `${who} moved ${c.ref} to ${c.statusName ?? 'another status'}`, message: c.taskTitle },
        due: { title: `${c.ref} is due tomorrow`, message: c.taskTitle },
        overdue: { title: `${c.ref} is overdue`, message: day ? `${c.taskTitle} (was due ${day})` : c.taskTitle },
    };
    return {
        key: `tasks.${kind}:${c.taskId}:${userId}:${token}`,
        kind: `tasks.${kind}`,
        severity: kind === 'overdue' ? 'warning' : 'info',
        title: clip(text[kind].title, 200),
        message: clip(text[kind].message, 2000),
        link: taskLink(c.ref),
        audienceUsers: [userId],
        data: { ref: c.ref, taskId: c.taskId, projectKey: c.projectKey, kind },
    };
}

/** What a task is called in a digest: its ref and title. */
export interface NotifyTaskRef {
    ref: string;
    taskId: string;
    title: string;
}

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;
const FIRST_REFS = 5;

/** `RB-1 Fix the login; RB-4 Docs; ... and 3 more` */
function refsText(tasks: readonly NotifyTaskRef[]): string {
    const shown = tasks.slice(0, FIRST_REFS).map((t) => `${t.ref} ${t.title}`);
    return tasks.length > shown.length ? `${shown.join('; ')}; and ${tasks.length - shown.length} more` : shown.join('; ');
}

/**
 * One notification for a person about several tasks of one request (a bulk change): "ann assigned you 12 tasks", with the first refs. The key
 * names the request, so each bulk request is its own notification.
 */
export function bulkNotificationInput(kind: NotifyKind, userId: string, tasks: readonly NotifyTaskRef[], who: string, requestId: string, statusName?: string): CliNotificationInput {
    const n = tasks.length;
    const title: Record<NotifyKind, string> = {
        assigned: `${who} assigned you ${plural(n, 'task', 'tasks')}`,
        mentioned: `${who} mentioned you in ${plural(n, 'task', 'tasks')}`,
        comment: `${who} commented on ${plural(n, 'task', 'tasks')}`,
        status: statusName ? `${who} moved ${plural(n, 'task', 'tasks')} to ${statusName}` : `${who} changed the status of ${plural(n, 'task', 'tasks')}`,
        due: `${plural(n, 'task is', 'tasks are')} due tomorrow`,
        overdue: `${plural(n, 'task is', 'tasks are')} overdue`,
    };
    return {
        key: `tasks.${kind}:bulk:${userId}:${requestId}`,
        kind: `tasks.${kind}`,
        severity: 'info',
        title: clip(title[kind], 200),
        message: clip(refsText(tasks), 2000),
        link: '/x/tasks',
        audienceUsers: [userId],
        data: { kind, count: n, refs: tasks.slice(0, 20).map((t) => t.ref) },
    };
}

/** What a person is told by the daily reminders: the tasks due tomorrow and the overdue ones that concern them. */
export interface ReminderDigest {
    due: readonly NotifyTaskRef[];
    overdue: readonly NotifyTaskRef[];
}

/** The key prefix of the digests; the digest of a person and a day is `tasks.reminders:<userId>:<day>`. */
export const REMINDERS_KEY_PREFIX = 'tasks.reminders:';
export const reminderKey = (userId: string, day: string): string => `${REMINDERS_KEY_PREFIX}${userId}:${day}`;

/** The daily digest of one person: "2 tasks are due tomorrow, 1 is overdue", linking to My work. */
export function reminderDigestInput(userId: string, day: string, digest: ReminderDigest): CliNotificationInput {
    const parts: string[] = [];
    if (digest.due.length) parts.push(`${plural(digest.due.length, 'task is', 'tasks are')} due tomorrow`);
    if (digest.overdue.length) parts.push(digest.due.length ? `${digest.overdue.length} ${digest.overdue.length === 1 ? 'is' : 'are'} overdue` : `${plural(digest.overdue.length, 'task is', 'tasks are')} overdue`);
    const lines = [
        ...(digest.overdue.length ? [`Overdue: ${refsText(digest.overdue)}`] : []),
        ...(digest.due.length ? [`Due tomorrow: ${refsText(digest.due)}`] : []),
    ];
    return {
        key: reminderKey(userId, day),
        kind: 'tasks.reminders',
        severity: digest.overdue.length ? 'warning' : 'info',
        title: clip(parts.join(', '), 200),
        message: clip(lines.join('. '), 2000),
        link: '/x/tasks',
        audienceUsers: [userId],
        data: { day, due: digest.due.length, overdue: digest.overdue.length, refs: [...digest.overdue, ...digest.due].slice(0, 20).map((t) => t.ref) },
    };
}

export interface TasksNotifierOptions {
    notifications: () => ICliNotifications | undefined;
    /** Every account the server knows (the cached directory); empty without a users plugin. */
    users: () => Promise<DirectoryUser[]>;
    settings: () => NotifySettings;
    logger?: CliPluginLogger;
}

/** Plans what {@link planNotifications} says for the people who can see the project when it is sent, and sends it, each notification in its own guard. */
export class TasksNotifier {
    constructor(private readonly options: TasksNotifierOptions) {}

    get available(): boolean {
        return !!this.options.notifications();
    }

    /** Whether the plugin sends this kind (its setting). */
    enabled(kind: NotifyKind): boolean {
        return this.options.settings()[kind] !== false;
    }

    /** The accounts by id (read once for many plans). */
    async directory(): Promise<Map<string, DirectoryUser>> {
        return new Map((await this.options.users()).map((u) => [u.id, u]));
    }

    /**
     * Who is told what (never the actor, never an account that cannot see the project now, never a kind that is switched off). `project` and
     * `members` are read by the caller just before. `users` is the directory when the caller already has it.
     */
    async plan(project: { private: boolean }, members: readonly MemberLike[], base: Omit<NotifySituation, 'canSee' | 'enabled'>, users?: Map<string, DirectoryUser>): Promise<NotifyTarget[]> {
        const named = [base.assigned, base.mentioned, base.commentAudience, base.statusAudience, base.due, base.overdue].flatMap((l) => l ?? []);
        if (!named.length) return [];
        const known = users ?? (await this.directory());
        const visible = new Map<string, boolean>();
        const canSee = (id: string): boolean => {
            if (!visible.has(id)) {
                const user = known.get(id);
                visible.set(id, !!user && !user.disabled && canSeeProject(project, members, { userId: user.id, groups: user.groups, use: userHolds(user, TASKS_PERMISSIONS.use), admin: userHolds(user, TASKS_PERMISSIONS.admin) }));
            }
            return visible.get(id)!;
        };
        return planNotifications({ ...base, canSee, enabled: (kind) => this.enabled(kind) });
    }

    /** Sends one notification; a failure is logged and never stops the others. True when it was sent. */
    send(input: CliNotificationInput): boolean {
        try {
            const service = this.options.notifications();
            if (!service) return false;
            service.notify(input);
            return true;
        } catch (err) {
            this.options.logger?.warn(`tasks: notifying ${input.key}: ${err instanceof Error ? err.message : String(err)}`);
            return false;
        }
    }

    /** Plans and sends the notifications of one write; each in its own guard. Returns the targets told; a failure is logged, never thrown. */
    async deliver(project: { private: boolean }, members: readonly MemberLike[], base: Omit<NotifySituation, 'canSee' | 'enabled'>, content: NotifyContent, token: string): Promise<NotifyTarget[]> {
        try {
            if (!this.available) return [];
            const told: NotifyTarget[] = [];
            for (const t of await this.plan(project, members, base)) if (this.send(notificationInput(t.kind, t.userId, content, token))) told.push(t);
            return told;
        } catch (err) {
            this.options.logger?.warn(`tasks: notifying: ${err instanceof Error ? err.message : String(err)}`);
            return [];
        }
    }
}
