import type { CliNotificationInput, CliSecretStatus, ICliNotifications } from '@qodalis/cli-server-abstractions';
import type { CliSecrets } from './cli-secrets';

/** The notification key of a secret's state: `secret.expiry:<name>`. */
export const SECRET_EXPIRY_NOTIFICATION_PREFIX = 'secret.expiry:';
/** The entry of the server health list. */
export const SECRET_EXPIRY_HEALTH_ID = 'secrets-expiry';
export const SECRET_EXPIRING_EVENT = 'secrets:expiring';
const HOUR_MS = 3_600_000;

export interface SecretExpiringEvent {
    name: string;
    status: CliSecretStatus;
    at: string;
}

export interface SecretExpiryMonitorOptions {
    secrets: CliSecrets;
    notifications: ICliNotifications;
    /** Publishes `secrets:expiring` `{ name, status, at }`. */
    publish: (event: SecretExpiringEvent) => void;
    /** The entry of the server health list: failing with a line, or ok. */
    health?: { ok(): void; failing(message: string): void };
    now?: () => number;
    intervalMs?: number;
}

const TEXT: Record<Exclude<CliSecretStatus, 'ok'>, { severity: 'error' | 'warning'; title: string; message: (name: string) => string }> = {
    expired: { severity: 'error', title: 'A secret has expired', message: (n) => `The secret ${n} has expired. Replace its value or move its date.` },
    overdue: { severity: 'warning', title: 'A secret is overdue for rotation', message: (n) => `The secret ${n} should have been rotated by now. Rotate it: the password of the service itself is not changed by rotating the secret.` },
    due_soon: { severity: 'warning', title: 'A secret expires or is due for rotation soon', message: (n) => `The secret ${n} expires or is due for rotation within the warning period.` },
};

/**
 * Checks the secrets at start and every hour (spec 1b.3): one notification for the holders of `secrets:admin` and one `secrets:expiring`
 * event for each change of a secret's state (the state kept in the notification, so a restart repeats nothing), and a health entry
 * counting the secrets that are expired or due. No value is in any of them.
 */
export class SecretExpiryMonitor {
    private timer?: NodeJS.Timeout;

    constructor(private readonly options: SecretExpiryMonitorOptions) {}

    start(): void {
        this.check();
        this.timer = setInterval(() => this.check(), this.options.intervalMs ?? HOUR_MS);
        this.timer.unref?.();
    }

    stop(): void {
        if (this.timer) clearInterval(this.timer);
        this.timer = undefined;
    }

    check(): void {
        const { secrets, notifications } = this.options;
        const at = new Date(this.options.now?.() ?? Date.now()).toISOString();
        const keep: string[] = [];
        const counts: Record<string, number> = { expired: 0, overdue: 0, due_soon: 0 };
        for (const info of secrets.listSync()) {
            if (info.managed || info.status === 'ok') continue;
            counts[info.status]++;
            const key = `${SECRET_EXPIRY_NOTIFICATION_PREFIX}${info.name}`;
            keep.push(key);
            const known = notifications.get(key)?.data?.status;
            if (known === info.status) continue;
            const text = TEXT[info.status];
            const input: CliNotificationInput = {
                key,
                kind: 'secret',
                severity: text.severity,
                title: text.title,
                message: text.message(info.name),
                link: `/system/secrets?status=${info.status}`,
                requiredPermission: 'secrets:admin',
                data: { name: info.name, status: info.status },
            };
            notifications.notify(input);
            this.options.publish({ name: info.name, status: info.status, at });
        }
        notifications.resolveMissing(SECRET_EXPIRY_NOTIFICATION_PREFIX, keep);
        const parts = [
            counts.expired ? `${counts.expired} ${counts.expired === 1 ? 'secret' : 'secrets'} expired` : '',
            counts.overdue ? `${counts.overdue} overdue for rotation` : '',
            counts.due_soon ? `${counts.due_soon} due soon` : '',
        ].filter(Boolean);
        if (counts.expired || counts.overdue) this.options.health?.failing(parts.join(', '));
        else this.options.health?.ok();
    }
}
