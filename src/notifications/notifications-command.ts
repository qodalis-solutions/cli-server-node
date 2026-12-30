import {
    QD_NOTIFICATIONS_MANAGE_PERMISSION,
    CliCommandParameterDescriptor,
    CliCommandProcessor,
    CliProcessCommand,
    col,
    getPositionals,
    type QdNotification,
    type ICliCommandProcessor,
    type ICliOutput,
} from '@qodalis/server-abstractions';
import type { QdNotificationService, QdNotificationViewer } from './qd-notification-service';

/** The viewer of the command's caller (the server decides: the signed-in user, or everyone on an open server). */
export type QdNotificationViewerResolver = () => QdNotificationViewer;

const SEVERITY_MARK: Record<string, string> = { info: 'i', warning: '!', error: 'x' };

function shortTime(iso: string): string {
    return iso.replace('T', ' ').slice(0, 16);
}

/** One notification as a line: `* ! 2026-11-26 10:00  Restart required  (n_ab12…)`. */
export function formatNotificationLine(n: QdNotification): string {
    return `${n.read ? ' ' : '*'} ${SEVERITY_MARK[n.severity] ?? ' '} ${shortTime(n.updatedAt)}  ${n.title}  (${n.id})`;
}

/** Finds a notification by its id or a unique id prefix (as listed). */
function findByIdOrPrefix(service: QdNotificationService, viewer: QdNotificationViewer, ref: string): QdNotification | string {
    const exact = service.find(viewer, ref);
    if (exact) return exact;
    const matches = service.list(viewer).items.filter((n) => n.id.startsWith(ref) || n.key === ref);
    if (matches.length === 1) return matches[0];
    return matches.length ? `Error: ${ref} matches ${matches.length} notifications; use the full id` : `Error: notification not found: ${ref}`;
}

class NotificationsListProcessor extends CliCommandProcessor {
    command = 'list';
    readOnly = true;
    description = 'Lists your notifications, newest first (* unread)';
    parameters = [
        new CliCommandParameterDescriptor('unread', 'Only the unread ones', false, 'boolean'),
        new CliCommandParameterDescriptor('severity', 'Only info, warning or error', false, 'string'),
    ];

    constructor(
        private readonly service: QdNotificationService,
        private readonly viewer: QdNotificationViewerResolver,
    ) {
        super();
    }

    /**
     * Output v2: an info line (count, unread), a table State (status unread/read), Severity (status), Updated
     * (datetime), Title, Message, ID (code); each row opens `notifications read <id>`; action Mark all read.
     */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<void> {
        const unread = command.args?.unread === true || command.args?.unread === 'true';
        const severity = typeof command.args?.severity === 'string' ? command.args.severity : undefined;
        const { items, unreadCount } = this.service.list(this.viewer(), { unread, severity });
        if (items.length === 0) return out.info(unread ? 'No unread notifications.' : 'No notifications.');
        out.info(`${items.length} notification(s), ${unreadCount} unread`);
        out.table(
            items.map((n) => [n.read ? 'read' : 'unread', n.severity, n.updatedAt, n.title, n.message ?? '', n.id]),
            [
                col.status('State', { unread: 'accent', read: 'muted' }),
                col.status('Severity', { info: 'info', warning: 'warning', error: 'error' }),
                col.datetime('Updated'),
                col.text('Title'),
                col.text('Message'),
                col.code('ID'),
            ],
            { rowCommand: items.map((n) => `notifications read ${n.id}`) },
        );
        if (unreadCount > 0) out.actions([{ label: 'Mark all read', command: 'notifications read --all' }]);
    }
}

class NotificationsReadProcessor extends CliCommandProcessor {
    command = 'read';
    description = 'Marks a notification read (notifications read <id>), or all of them (--all)';
    acceptsValue = true;
    parameters = [new CliCommandParameterDescriptor('all', 'Mark every notification read', false, 'boolean')];

    constructor(
        private readonly service: QdNotificationService,
        private readonly viewer: QdNotificationViewerResolver,
    ) {
        super();
    }

    /** Output v2: a success text. */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        const viewer = this.viewer();
        if (command.args?.all === true || command.args?.all === 'true') {
            const marked = this.service.markAllRead(viewer);
            out.success(`Marked ${marked} notification(s) read.`);
            return 0;
        }
        const [ref] = getPositionals(command);
        if (!ref) {
            out.error('Error: usage: notifications read <id> | notifications read --all');
            return 1;
        }
        const found = findByIdOrPrefix(this.service, viewer, ref);
        if (typeof found === 'string') {
            out.error(found);
            return 1;
        }
        this.service.markRead(viewer, found.id);
        out.success(`Read: ${found.title}`);
        return 0;
    }
}

class NotificationsClearProcessor extends CliCommandProcessor {
    command = 'clear';
    destructive = true;
    description = `Dismisses a notification for you (notifications clear <id>); --all clears it for everyone (${QD_NOTIFICATIONS_MANAGE_PERMISSION})`;
    acceptsValue = true;
    valueRequired = true;
    parameters = [new CliCommandParameterDescriptor('all', `Clear it for every user (${QD_NOTIFICATIONS_MANAGE_PERMISSION})`, false, 'boolean')];

    constructor(
        private readonly service: QdNotificationService,
        private readonly viewer: QdNotificationViewerResolver,
    ) {
        super();
    }

    /** Output v2: a success text. */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        const viewer = this.viewer();
        const fail = (text: string) => {
            out.error(text);
            return 1;
        };
        const [ref] = getPositionals(command);
        if (!ref) return fail('Error: usage: notifications clear <id> [--all]');
        const all = command.args?.all === true || command.args?.all === 'true';
        if (all && !viewer.can(QD_NOTIFICATIONS_MANAGE_PERMISSION)) return fail(`Error: forbidden: missing permission ${QD_NOTIFICATIONS_MANAGE_PERMISSION}`);
        const found = findByIdOrPrefix(this.service, viewer, ref);
        if (typeof found === 'string') return fail(found);
        if (all) {
            this.service.clear(viewer, found.id);
            out.success(`Cleared for everyone: ${found.title}`);
            return 0;
        }
        this.service.dismiss(viewer, found.id);
        out.success(`Dismissed: ${found.title}`);
        return 0;
    }
}

/**
 * `notifications`: the caller's system notifications from the terminal. `list [--unread] [--severity s]`,
 * `read <id>|--all`, `clear <id> [--all]` (`--all` clears it for everyone and needs `notifications:manage`).
 * Ids may be shortened to a unique prefix.
 */
export class CliNotificationsCommandProcessor extends CliCommandProcessor {
    command = 'notifications';
    description = 'System notifications: updates, restarts, plugin problems, security warnings';
    module = 'notifications';
    icon = '🔔';
    processors: ICliCommandProcessor[];
    private readonly list: NotificationsListProcessor;

    constructor(service: QdNotificationService, viewer: QdNotificationViewerResolver) {
        super();
        this.list = new NotificationsListProcessor(service, viewer);
        this.processors = [this.list, new NotificationsReadProcessor(service, viewer), new NotificationsClearProcessor(service, viewer)];
    }

    handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<void> {
        return this.list.handleOutputAsync(command, out);
    }
}
