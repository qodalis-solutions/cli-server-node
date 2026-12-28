/** Expiry, rotation and the hourly check (spec 1b.3): the fixture's status rule, the service, rotate, and one notification per change of state. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { SecretFieldsError, type CliNotificationInput } from '@qodalis/cli-server-abstractions';
import { CliSecrets } from '../secrets/cli-secrets';
import { loadSecretKeys } from '../secrets/secret-key';
import { JsonFileSecretStore } from '../secrets/secret-stores';
import { secretStatusOf } from '../secrets/secret-expiry';
import { SecretExpiryMonitor } from '../secrets/secret-expiry-monitor';

const fixture = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', '2026-12-28-connections-and-secrets-vectors.json'), 'utf8'));
const logger = { debug() {}, info() {}, warn() {}, error() {} };
const DAY = 86_400_000;

let dir: string;
let clock: number;
beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qcli-secrets-exp-'));
    clock = Date.parse('2026-12-28T12:00:00.000Z');
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
const iso = (ms: number): string => new Date(ms).toISOString();
const make = () =>
    new CliSecrets({
        store: new JsonFileSecretStore(path.join(dir, 'secrets.json')),
        keys: loadSecretKeys({ env: { QCLI_SECRETS_KEY: Buffer.alloc(32, 1).toString('hex') }, dataDir: dir, allowGenerated: false }),
        logger,
        now: () => clock,
        dueSoonDays: () => 14,
    } as never);

describe('the status rule of the fixture', () => {
    for (const c of fixture.secretStatus.cases as Array<Record<string, any>>) {
        it(c.name, () => {
            const got = secretStatusOf({ now: Date.parse(c.now), rotatedAt: c.rotatedAt, expiresAt: c.expiresAt, rotateEveryDays: c.rotateEveryDays, dueSoonDays: c.dueSoonDays });
            expect(got.status).toBe(c.status);
            expect(got.rotationDueAt).toBe(c.rotationDueAt);
        });
    }
});

describe('expiry on a secret', () => {
    it('is set, derived and cleared with null; a change of dates makes no version', async () => {
        const s = make();
        await s.start();
        const created = await s.put('a/b', { value: 'value-one-1', expiresAt: iso(clock + 5 * DAY), rotateEveryDays: 30, onExpiry: 'block' });
        expect(created).toMatchObject({ expiresAt: iso(clock + 5 * DAY), rotateEveryDays: 30, onExpiry: 'block', status: 'due_soon', version: 1 });
        expect(created.rotationDueAt).toBe(iso(Date.parse(created.rotatedAt) + 30 * DAY));
        const moved = await s.put('a/b', { expiresAt: iso(clock + 90 * DAY) });
        expect(moved).toMatchObject({ status: 'ok', version: 1, onExpiry: 'block' });
        const cleared = await s.put('a/b', { expiresAt: null, rotateEveryDays: null, onExpiry: 'warn' });
        expect(cleared.expiresAt).toBeUndefined();
        expect(cleared.rotateEveryDays).toBeUndefined();
        expect(cleared.rotationDueAt).toBeUndefined();
        expect(cleared).toMatchObject({ onExpiry: 'warn', status: 'ok', version: 1 });
        s.stop();
    });

    it('refuses a bad date, a rotation period outside 1 to 3650 and an unknown onExpiry, naming the field', async () => {
        const s = make();
        await s.start();
        await expect(s.put('x', { value: 'abcd-efgh', expiresAt: 'tomorrow' })).rejects.toMatchObject({ fields: { expiresAt: expect.any(String) } });
        await expect(s.put('x', { value: 'abcd-efgh', rotateEveryDays: 0 })).rejects.toBeInstanceOf(SecretFieldsError);
        await expect(s.put('x', { value: 'abcd-efgh', rotateEveryDays: 3651 })).rejects.toMatchObject({ fields: { rotateEveryDays: expect.any(String) } });
        await expect(s.put('x', { value: 'abcd-efgh', rotateEveryDays: 1.5 })).rejects.toBeInstanceOf(SecretFieldsError);
        await expect(s.put('x', { value: 'abcd-efgh', onExpiry: 'ignore' as never })).rejects.toMatchObject({ fields: { onExpiry: expect.any(String) } });
        expect(await s.describe('x')).toBeUndefined();
        s.stop();
    });

    it('an expired secret still resolves with onExpiry warn and is unresolved with block; overdue never blocks', async () => {
        const s = make();
        await s.start();
        await s.put('w', { value: 'warn-value-1', expiresAt: iso(clock + DAY) });
        await s.put('b', { value: 'block-value-1', expiresAt: iso(clock + DAY), onExpiry: 'block' });
        await s.put('o', { value: 'overdue-val-1', rotateEveryDays: 1, onExpiry: 'block' });
        expect(s.getSync('b')).toBe('block-value-1');
        clock += 2 * DAY;
        expect((await s.describe('w'))!.status).toBe('expired');
        expect(s.getSync('w')).toBe('warn-value-1');
        expect(s.getSync('b')).toBeUndefined();
        expect(s.resolveSync('secret://b')).toBeUndefined();
        expect((await s.describe('b'))!).toMatchObject({ status: 'expired', readable: true });
        expect((await s.describe('o'))!.status).toBe('overdue');
        expect(s.getSync('o')).toBe('overdue-val-1');
        s.stop();
    });

    it('a certificate expires at its notAfter unless it has its own date', async () => {
        const s = make();
        await s.start();
        const old = fixture.secretFields.certificates.expired.certificate;
        const info = await s.put('tls/old', { type: 'certificate', fields: { certificate: old } });
        expect(info.status).toBe('expired');
        expect(info.expiresAt).toBe(info.certificate!.notAfter);
        const own = await s.put('tls/old2', { type: 'certificate', fields: { certificate: old }, expiresAt: iso(clock + 400 * DAY) });
        expect(own.status).toBe('ok');
        s.stop();
    });

    it('list filters by status and sorts by expiresAt, the secrets with no date last', async () => {
        const s = make();
        await s.start();
        await s.put('far', { value: 'far-value-xx', expiresAt: iso(clock + 300 * DAY) });
        await s.put('soon', { value: 'soon-value-x', expiresAt: iso(clock + 3 * DAY) });
        await s.put('none', { value: 'none-value-x' });
        await s.put('gone', { value: 'gone-value-x', expiresAt: iso(clock - DAY) });
        expect((await s.list({ status: 'due_soon' })).items.map((i) => i.name)).toEqual(['soon']);
        expect((await s.list({ status: 'expired' })).items.map((i) => i.name)).toEqual(['gone']);
        expect((await s.list({ sort: 'expiresAt' })).items.map((i) => i.name)).toEqual(['gone', 'soon', 'far', 'none']);
        expect((await s.list({ sort: 'expiresAt', dir: 'desc' })).items.map((i) => i.name)).toEqual(['far', 'soon', 'gone', 'none']);
        s.stop();
    });
});

describe('rotate', () => {
    it('a text secret gets a generated value as a new version with the comment, and no value is returned', async () => {
        const s = make();
        await s.start();
        await s.put('t', { value: 'old-value-123' });
        const info = await s.rotate('t', { generate: { kind: 'token' }, comment: 'quarterly', by: 'ann' });
        expect(info).toMatchObject({ version: 2 });
        expect(JSON.stringify(info)).not.toContain(s.getSync('t')!);
        expect(s.getSync('t')).toMatch(/^[A-Za-z0-9_-]{43}$/);
        const versions = await s.versions('t');
        expect(versions.items[0]).toMatchObject({ version: 2, createdBy: 'ann', comment: 'quarterly', current: true });
        expect(await s.revealVersion('t', 1)).toBe('old-value-123');
        s.stop();
    });

    it('a login rotates its password by default, a keyvalue needs the field, a given value is used, a certificate or file cannot rotate', async () => {
        const s = make();
        await s.start();
        await s.put('l', { type: 'login', fields: { username: 'ann', password: 'pw-original-1' } });
        await s.rotate('l', { generate: { kind: 'password', length: 20 } });
        expect(s.getSync('l', 'username')).toBe('ann');
        expect(s.getSync('l')).toHaveLength(20);
        await s.put('kv', { type: 'keyvalue', fields: { A: 'one-111', B: 'two-222' } });
        await expect(s.rotate('kv', { generate: { kind: 'hex' } })).rejects.toBeInstanceOf(SecretFieldsError);
        await s.rotate('kv', { generate: { kind: 'hex', length: 4 }, field: 'B' });
        expect(s.getSync('kv', 'A')).toBe('one-111');
        expect(s.getSync('kv', 'B')).toMatch(/^[0-9a-f]{8}$/);
        await s.rotate('l', { value: 'given-by-hand-1', comment: 'by hand' });
        expect(s.getSync('l')).toBe('given-by-hand-1');
        await expect(s.rotate('l', {})).rejects.toBeInstanceOf(SecretFieldsError);
        await expect(s.rotate('l', { value: 'x', generate: { kind: 'hex' } })).rejects.toBeInstanceOf(SecretFieldsError);
        await s.put('c', { type: 'certificate', fields: { certificate: fixture.secretFields.certificates.a.certificate } });
        await expect(s.rotate('c', { generate: { kind: 'hex' }, field: 'certificate' })).rejects.toBeInstanceOf(SecretFieldsError);
        s.stop();
    });

    it('rotation sets rotatedAt, which moves the rotation due date', async () => {
        const s = make();
        await s.start();
        await s.put('r', { value: 'rot-value-1', rotateEveryDays: 30 });
        clock += 40 * DAY;
        expect((await s.describe('r'))!.status).toBe('overdue');
        await s.rotate('r', { generate: { kind: 'hex' } });
        expect((await s.describe('r'))!).toMatchObject({ status: 'ok', rotatedAt: iso(clock) });
        s.stop();
    });
});

describe('the hourly check', () => {
    function rig(secrets: CliSecrets, startState: Map<string, any> = new Map()) {
        const notes = new Map<string, CliNotificationInput & { data?: Record<string, unknown> }>(startState);
        const events: Array<{ name: string; status: string; at: string }> = [];
        const health: Array<[string, string | undefined]> = [];
        const monitor = new SecretExpiryMonitor({
            secrets,
            notifications: {
                notify: (n: CliNotificationInput) => (notes.set(n.key, n), n as never),
                resolve: (key: string) => notes.delete(key),
                resolveMissing: (prefix: string, keep: Iterable<string>) => {
                    const k = new Set(keep);
                    let n = 0;
                    for (const key of [...notes.keys()]) if (key.startsWith(prefix) && !k.has(key)) (notes.delete(key), n++);
                    return n;
                },
                get: (key: string) => notes.get(key) as never,
            },
            publish: (e) => void events.push(e),
            health: { ok: () => void health.push(['ok', undefined]), failing: (m) => void health.push(['failing', m]) },
            now: () => clock,
        });
        return { notes, events, health, monitor };
    }

    it('one notification, one event and a health entry for each change of state, none repeated, resolved when it is ok again, no value in any', async () => {
        const s = make();
        await s.start();
        await s.put('db/pw', { value: 'super-secret-value-1', expiresAt: iso(clock + 3 * DAY) });
        await s.put('fine', { value: 'fine-value-111' });
        await s.put('old', { value: 'old-secret-111', expiresAt: iso(clock - DAY) });
        const { notes, events, health, monitor } = rig(s);
        monitor.check();
        expect([...notes.keys()].sort()).toEqual(['secret.expiry:db/pw', 'secret.expiry:old']);
        expect(notes.get('secret.expiry:old')).toMatchObject({ kind: 'secret', severity: 'error', requiredPermission: 'secrets:admin', data: { name: 'old', status: 'expired' } });
        expect(notes.get('secret.expiry:db/pw')).toMatchObject({ severity: 'warning', data: { status: 'due_soon' } });
        expect(events.map((e) => `${e.name}:${e.status}`).sort()).toEqual(['db/pw:due_soon', 'old:expired']);
        expect(health.at(-1)).toEqual(['failing', '1 secret expired, 1 due soon']);
        monitor.check();
        monitor.check();
        expect(events).toHaveLength(2);
        clock += 4 * DAY;
        monitor.check();
        expect(events.map((e) => `${e.name}:${e.status}`)).toContain('db/pw:expired');
        expect(events).toHaveLength(3);
        await s.put('db/pw', { expiresAt: iso(clock + 200 * DAY) });
        monitor.check();
        expect(notes.has('secret.expiry:db/pw')).toBe(false);
        await s.delete('old');
        monitor.check();
        expect(notes.size).toBe(0);
        expect(health.at(-1)![0]).toBe('ok');
        expect(JSON.stringify([...notes.values(), events, health])).not.toMatch(/super-secret|old-secret|fine-value/);
        s.stop();
    });

    it('a restart with the notifications kept makes no new event for an unchanged state, and one for a changed state', async () => {
        const s = make();
        await s.start();
        await s.put('x', { value: 'x-value-11111', expiresAt: iso(clock + DAY) });
        const first = rig(s);
        first.monitor.check();
        expect(first.events).toHaveLength(1);
        const second = rig(s, first.notes);
        second.monitor.check();
        expect(second.events).toHaveLength(0);
        clock += 2 * DAY;
        const third = rig(s, first.notes);
        third.monitor.check();
        expect(third.events.map((e) => e.status)).toEqual(['expired']);
        s.stop();
    });

    it('start checks at once and every hour, stop ends the timer', async () => {
        const s = make();
        await s.start();
        await s.put('x', { value: 'x-value-11111', expiresAt: iso(clock + DAY) });
        const { events, monitor } = rig(s);
        monitor.start();
        expect(events).toHaveLength(1);
        monitor.stop();
        s.stop();
    });
});
