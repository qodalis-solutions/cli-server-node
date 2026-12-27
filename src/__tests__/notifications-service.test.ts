import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync } from 'fs';
import { CLI_NOTIFICATION_CHANGED_EVENT, type CliEvent } from '@qodalis/cli-server-abstractions';
import { CliEventBus } from '../services';
import { CliNotificationService, flushAllNotificationServices, type CliNotificationViewer } from '../notifications';

const dirs: string[] = [];
const temp = () => {
    const d = mkdtempSync(join(tmpdir(), 'qcli-notif-'));
    dirs.push(d);
    return d;
};
afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const viewer = (userId: string, permissions: string[] = []): CliNotificationViewer => ({
    userId,
    can: (p) => permissions.includes('*') || permissions.includes(p),
});
const alice = viewer('alice', ['admin:access']);
const bob = viewer('bob');

const input = (key: string, extra: Record<string, unknown> = {}) => ({ key, kind: 'test', severity: 'info' as const, title: `Title ${key}`, message: 'Details', ...extra });

describe('CliNotificationService', () => {
    it('dedupes by key: the same key updates the notification, identical content changes nothing', () => {
        const bus = new CliEventBus();
        const events: CliEvent[] = [];
        bus.subscribe(CLI_NOTIFICATION_CHANGED_EVENT, (e) => void events.push(e));
        let now = new Date('2026-11-26T10:00:00Z');
        const s = new CliNotificationService({ eventBus: () => bus, now: () => now });
        const first = s.notify(input('a'));
        expect(first).toMatchObject({ key: 'a', kind: 'test', severity: 'info', title: 'Title a', read: false });
        expect(first.id).toMatch(/^n_[0-9a-f]{16}$/);

        s.markRead(alice, first.id);
        // identical: no update, still read, no event
        s.notify(input('a'));
        expect(s.list(alice).items).toHaveLength(1);
        expect(s.list(alice).items[0].read).toBe(true);

        now = new Date('2026-11-26T11:00:00Z');
        const updated = s.notify(input('a', { severity: 'warning', title: 'Changed' }));
        expect(updated.id).toBe(first.id);
        expect(updated.createdAt).toBe('2026-11-26T10:00:00.000Z');
        expect(updated.updatedAt).toBe('2026-11-26T11:00:00.000Z');
        // changed content is unread again
        expect(s.list(alice)).toMatchObject({ unreadCount: 1, items: [{ title: 'Changed', severity: 'warning', read: false }] });
        expect(events.map((e) => e.data.action)).toEqual(['created', 'read', 'updated']);
    });

    it('resolve removes the notification of a key; resolveMissing keeps only the listed keys of a prefix', () => {
        const s = new CliNotificationService();
        s.notify(input('update:a'));
        s.notify(input('update:b'));
        s.notify(input('other'));
        expect(s.resolve('update:a')).toBe(true);
        expect(s.resolve('update:a')).toBe(false);
        s.notify(input('update:c'));
        expect(s.resolveMissing('update:', ['update:c'])).toBe(1);
        expect(s.list(alice).items.map((n) => n.key).sort()).toEqual(['other', 'update:c']);
        expect(s.get('update:b')).toBeUndefined();
    });

    it('filters by requiredPermission', () => {
        const s = new CliNotificationService();
        s.notify(input('public'));
        s.notify(input('admin', { requiredPermission: 'admin:access' }));
        expect(s.list(alice).items.map((n) => n.key).sort()).toEqual(['admin', 'public']);
        expect(s.list(bob).items.map((n) => n.key)).toEqual(['public']);
        expect(s.unreadCount(bob)).toBe(1);
        // a hidden one cannot be read, dismissed or cleared either
        const hidden = s.get('admin')!;
        expect(s.markRead(bob, hidden.id)).toBeUndefined();
        expect(s.dismiss(bob, hidden.id)).toBe(false);
        expect(s.clear(bob, hidden.id)).toBe(false);
    });

    it('keeps the read state per user; read-all and dismiss affect only that user', () => {
        const s = new CliNotificationService();
        const a = s.notify(input('a'));
        s.notify(input('b'));
        s.markRead(alice, a.id);
        expect(s.unreadCount(alice)).toBe(1);
        expect(s.unreadCount(bob)).toBe(2);
        expect(s.list(alice, { unread: true }).items.map((n) => n.key)).toEqual(['b']);
        expect(s.markAllRead(bob)).toBe(2);
        expect(s.unreadCount(bob)).toBe(0);
        expect(s.unreadCount(alice)).toBe(1);

        expect(s.dismiss(alice, a.id)).toBe(true);
        expect(s.list(alice).items.map((n) => n.key)).toEqual(['b']);
        expect(s.list(bob).items).toHaveLength(2);
        // clear removes it for everyone
        expect(s.clear(bob, a.id)).toBe(true);
        expect(s.list(bob).items.map((n) => n.key)).toEqual(['b']);
    });

    it('a dismissed notification comes back when its content changes', () => {
        const s = new CliNotificationService();
        const a = s.notify(input('a'));
        s.dismiss(alice, a.id);
        expect(s.list(alice).items).toHaveLength(0);
        s.notify(input('a', { message: 'New details' }));
        expect(s.list(alice).items).toMatchObject([{ key: 'a', read: false, message: 'New details' }]);
    });

    it('lists newest first and filters by severity and limit', () => {
        let t = Date.parse('2026-11-26T10:00:00Z');
        const s = new CliNotificationService({ now: () => new Date((t += 1000)) });
        s.notify(input('a'));
        s.notify(input('b', { severity: 'error' }));
        s.notify(input('c'));
        expect(s.list(alice).items.map((n) => n.key)).toEqual(['c', 'b', 'a']);
        expect(s.list(alice, { severity: 'error' }).items.map((n) => n.key)).toEqual(['b']);
        expect(s.list(alice, { limit: 2 }).items.map((n) => n.key)).toEqual(['c', 'b']);
        expect(s.list(alice, { limit: 2 }).unreadCount).toBe(3);
    });

    it('persists across a restart, read and dismissed state included', () => {
        const file = join(temp(), 'data', 'notifications.json');
        const s1 = new CliNotificationService({ file });
        const a = s1.notify(input('a', { requiredPermission: 'admin:access', link: '/plugins', data: { n: 1 } }));
        const b = s1.notify(input('b'));
        s1.markRead(alice, a.id);
        s1.dismiss(bob, b.id);
        s1.flush();
        const saved = JSON.parse(readFileSync(file, 'utf8'));
        expect(saved.version).toBe(1);
        expect(saved.items).toHaveLength(2);

        const s2 = new CliNotificationService({ file });
        expect(s2.list(alice).items.find((n) => n.key === 'a')).toMatchObject({ id: a.id, read: true, link: '/plugins', data: { n: 1 } });
        expect(s2.list(bob).items).toHaveLength(0);
        expect(s2.resolve('a')).toBe(true);
        s2.flush();
        expect(new CliNotificationService({ file }).get('a')).toBeUndefined();
    });

    it('caps the list and drops notifications 30 days after their last change', () => {
        let now = new Date('2026-11-01T00:00:00Z');
        const s = new CliNotificationService({ maxItems: 3, now: () => now });
        for (const k of ['a', 'b', 'c', 'd']) {
            now = new Date(now.getTime() + 60_000);
            s.notify(input(k));
        }
        expect(s.list(alice).items.map((n) => n.key)).toEqual(['d', 'c', 'b']);
        now = new Date('2026-12-01T00:02:30Z');
        expect(s.list(alice).items.map((n) => n.key)).toEqual(['d', 'c']);
        now = new Date('2026-12-02T00:00:00Z');
        expect(s.list(alice).items).toHaveLength(0);
    });

    it('ignores a damaged file and damaged entries', () => {
        const dir = temp();
        const bad = join(dir, 'bad.json');
        writeFileSync(bad, '{ not json');
        expect(new CliNotificationService({ file: bad }).list(alice).items).toEqual([]);
        const partial = join(dir, 'partial.json');
        const now = new Date().toISOString();
        writeFileSync(
            partial,
            JSON.stringify({ version: 1, items: [{ id: 'n_1', key: 'ok', kind: 'k', severity: 'info', title: 'T', message: '', createdAt: now, updatedAt: now }, { key: 'broken' }] }),
        );
        expect(new CliNotificationService({ file: partial }).list(alice).items.map((n) => n.key)).toEqual(['ok']);
    });

    it('refuses invalid input', () => {
        const s = new CliNotificationService();
        expect(() => s.notify(input('bad key with spaces'))).toThrow(/key/);
        expect(() => s.notify(input('k', { severity: 'fatal' }))).toThrow(/severity/);
        expect(() => s.notify(input('k', { title: '' }))).toThrow(/title/);
        expect(() => s.notify(input('k', { link: 'javascript:alert(1)' }))).toThrow(/link/);
        expect(() => s.notify(input('k', { link: '//evil.test' }))).toThrow(/link/);
        expect(() => s.notify(input('k', { requiredPermission: 'admin' }))).toThrow(/requiredPermission/);
        expect(() => s.notify(input('k', { data: { big: 'x'.repeat(9000) } }))).toThrow(/8 KB/);
        expect(s.notify(input('k', { link: 'https://example.test/x' })).link).toBe('https://example.test/x');
    });

    it('publishes notification:changed with the item, to the permission or the user', async () => {
        const bus = new CliEventBus({ catalog: () => ({ find: (type) => (type === CLI_NOTIFICATION_CHANGED_EVENT ? ({ type, source: 'core', audience: 'authenticated' } as never) : undefined) }) });
        const events: CliEvent[] = [];
        bus.subscribe(CLI_NOTIFICATION_CHANGED_EVENT, (e) => void events.push(e));
        const s = new CliNotificationService({ eventBus: () => bus });
        const n = s.notify(input('a', { requiredPermission: 'admin:access' }));
        s.markRead(alice, n.id);
        s.resolve('a');
        await new Promise((r) => setImmediate(r));
        // declared authenticated, narrowed by the publish to the notification's own audience
        expect(events.map((e) => [e.data.action, e.audience])).toEqual([
            ['created', { authenticated: true, narrow: { permission: 'admin:access' } }],
            ['read', { authenticated: true, narrow: { userId: 'alice' } }],
            ['resolved', { authenticated: true, narrow: { permission: 'admin:access' } }],
        ]);
        expect(events[0].data.item).toMatchObject({ id: n.id, key: 'a', title: 'Title a' });
        expect(events[2].data.item).toBeUndefined();
    });
});

describe('CliNotificationService: limits per recipient', () => {
    const to = (user: string) => ({ audienceUsers: [user] });

    it('keeps the newest 200 of each recipient, and a busy recipient does not push out the others or the notices for everyone', () => {
        let now = new Date('2026-12-27T08:00:00Z');
        const s = new CliNotificationService({ now: () => now });
        const tick = () => (now = new Date(now.getTime() + 1000));
        s.notify(input('notice:1'));
        s.notify(input('notice:2'));
        for (let i = 0; i < 250; i++) {
            tick();
            s.notify(input(`ann:${i}`, to('ann')));
        }
        tick();
        s.notify(input('bob:1', to('bob')));
        const ann = viewer('ann');
        expect(s.list(ann).items.filter((n) => n.key.startsWith('ann:'))).toHaveLength(200);
        // The oldest of ann's were dropped, the newest kept
        expect(s.get('ann:0')).toBeUndefined();
        expect(s.get('ann:49')).toBeUndefined();
        expect(s.get('ann:50')).toBeDefined();
        expect(s.get('ann:249')).toBeDefined();
        expect(s.get('bob:1')).toBeDefined();
        expect(s.get('notice:1')).toBeDefined();
        expect(s.get('notice:2')).toBeDefined();
    });

    it('keeps 500 addressed to everyone (maxItems), separately from the per-recipient limit', () => {
        let now = new Date('2026-12-27T08:00:00Z');
        const s = new CliNotificationService({ now: () => now, maxItems: 5, maxItemsPerUser: 2 });
        for (let i = 0; i < 8; i++) {
            now = new Date(now.getTime() + 1000);
            s.notify(input(`e:${i}`));
            s.notify(input(`u:${i}`, to('ann')));
        }
        expect(s.list(viewer('ann')).items.map((n) => n.key).sort()).toEqual(['e:3', 'e:4', 'e:5', 'e:6', 'e:7', 'u:6', 'u:7']);
    });

    it('the defaults are 200 per recipient and 500 for everyone', () => {
        const s = new CliNotificationService();
        for (let i = 0; i < 520; i++) s.notify(input(`e:${i}`));
        expect(s.list(alice).items).toHaveLength(500);
        for (let i = 0; i < 201; i++) s.notify(input(`u:${i}`, to('ann')));
        expect(s.list(viewer('ann')).items.filter((n) => n.key.startsWith('u:'))).toHaveLength(200);
    });

    it('a notification for two people stays while one of them still keeps it', () => {
        let now = new Date('2026-12-27T08:00:00Z');
        const s = new CliNotificationService({ now: () => now, maxItemsPerUser: 1 });
        s.notify(input('both', { audienceUsers: ['ann', 'bob'] }));
        now = new Date(now.getTime() + 1000);
        s.notify(input('ann-only', to('ann')));
        expect(s.get('both')).toBeDefined();
        expect(s.list(viewer('ann')).items.map((n) => n.key)).toEqual(['ann-only', 'both']);
    });
});

describe('CliNotificationService: saving', () => {
    it('saves 250 ms after the first change waiting, once for several changes, off the call that changed it', () => {
        vi.useFakeTimers();
        try {
            const file = join(temp(), 'notifications.json');
            const s = new CliNotificationService({ file });
            const keys = () => JSON.parse(readFileSync(file, 'utf8')).items.map((n: { key: string }) => n.key).sort();
            s.notify(input('a'));
            s.notify(input('b'));
            expect(existsSync(file)).toBe(false);
            vi.advanceTimersByTime(249);
            expect(existsSync(file)).toBe(false);
            s.notify(input('c'));
            vi.advanceTimersByTime(1);
            expect(keys()).toEqual(['a', 'b', 'c']);
            expect(vi.getTimerCount()).toBe(0);
            // The next change starts a new wait
            s.notify(input('d'));
            vi.advanceTimersByTime(249);
            expect(keys()).toEqual(['a', 'b', 'c']);
            vi.advanceTimersByTime(1);
            expect(keys()).toEqual(['a', 'b', 'c', 'd']);
        } finally {
            vi.useRealTimers();
        }
    });

    it('flush writes at once and cancels the pending save; nothing pending: it writes nothing', () => {
        const file = join(temp(), 'notifications.json');
        const s = new CliNotificationService({ file });
        s.flush();
        expect(existsSync(file)).toBe(false);
        s.notify(input('a'));
        s.flush();
        expect(JSON.parse(readFileSync(file, 'utf8')).items).toHaveLength(1);
    });

    it('the pending save does not keep the process alive', () => {
        const file = join(temp(), 'notifications.json');
        const timeouts = () => process.getActiveResourcesInfo().filter((r) => r === 'Timeout').length;
        const before = timeouts();
        const s = new CliNotificationService({ file });
        s.notify(input('a'));
        expect(timeouts()).toBe(before);
        s.flush();
    });

    it('a service that was never flushed still writes when the process exits', () => {
        const file = join(temp(), 'notifications.json');
        const s = new CliNotificationService({ file });
        s.notify(input('a'));
        expect(existsSync(file)).toBe(false);
        flushAllNotificationServices();
        expect(JSON.parse(readFileSync(file, 'utf8')).items).toHaveLength(1);
    });

    it('the server flushes the notifications when it shuts down', async () => {
        const { createCliServer } = await import('../create-cli-server');
        const file = join(temp(), 'notifications.json');
        const cli = createCliServer({ notifications: { file } });
        cli.notifications.notify(input('a'));
        expect(existsSync(file)).toBe(false);
        await cli.restart.runHooks();
        expect(JSON.parse(readFileSync(file, 'utf8')).items.map((n: { key: string }) => n.key)).toContain('a');
        cli.eventSocketManager.dispose();
        cli.logSocketManager.dispose();
    });
});
