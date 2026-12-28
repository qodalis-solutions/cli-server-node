/** Usage counters (spec 1b.5): per secret and consumer, 90 days, flushed to a file; neverUsed and lastUsedAt follow from them. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { CliSecrets } from '../secrets/cli-secrets';
import { loadSecretKeys } from '../secrets/secret-key';
import { JsonFileSecretStore } from '../secrets/secret-stores';
import { SecretUsageStore } from '../secrets/secret-usage';

const logger = { debug() {}, info() {}, warn() {}, error() {} };
const DAY = 86_400_000;
let dir: string;
let clock: number;
beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qcli-secrets-use-'));
    clock = Date.parse('2026-12-28T12:00:00.000Z');
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
const file = (): string => path.join(dir, 'secrets-usage.json');

describe('the usage store', () => {
    it('counts per consumer and day, keeps the first and last use, and drops what is older than 90 days', () => {
        const u = new SecretUsageStore({ file: file(), now: () => clock });
        u.record('a', 'plugin:weather');
        u.record('a', 'plugin:weather');
        clock += DAY;
        u.record('a', 'flow:nightly');
        u.record('a', 'plugin:weather');
        const rows = u.consumers('a');
        expect(rows).toHaveLength(2);
        expect(rows.find((r) => r.consumer === 'plugin:weather')).toMatchObject({ count: 3, firstUsedAt: '2026-12-28T12:00:00.000Z', lastUsedAt: '2026-12-29T12:00:00.000Z', days: { '2026-12-28': 2, '2026-12-29': 1 } });
        expect(u.lastUsedAt('a')).toBe('2026-12-29T12:00:00.000Z');
        expect(u.lastUsedAt('b')).toBeUndefined();
        clock += 89 * DAY;
        expect(u.consumers('a')).toHaveLength(2);
        clock += 2 * DAY;
        expect(u.consumers('a')).toHaveLength(0);
        expect(u.lastUsedAt('a')).toBeUndefined();
        u.stop();
    });

    it('is flushed at stop and every minute, read again at start, holds no value, and a deleted secret is forgotten', () => {
        const u = new SecretUsageStore({ file: file(), now: () => clock });
        u.record('db/pw', 'connection:main');
        expect(fs.existsSync(file())).toBe(false);
        u.flush();
        expect(JSON.parse(fs.readFileSync(file(), 'utf8'))).toMatchObject({ format: 1 });
        u.record('db/pw', 'connection:main');
        u.stop();
        const again = new SecretUsageStore({ file: file(), now: () => clock });
        again.load();
        expect(again.consumers('db/pw')[0]).toMatchObject({ consumer: 'connection:main', count: 2 });
        again.forget('db/pw');
        again.stop();
        const third = new SecretUsageStore({ file: file(), now: () => clock });
        third.load();
        expect(third.consumers('db/pw')).toEqual([]);
        third.stop();
    });

    it('survives a damaged file and a missing one, and keeps memory only with file false', () => {
        fs.writeFileSync(file(), '{not json');
        const u = new SecretUsageStore({ file: file(), now: () => clock });
        u.load();
        u.record('a', 'x');
        expect(u.lastUsedAt('a')).toBeDefined();
        u.stop();
        const mem = new SecretUsageStore({ file: false, now: () => clock });
        mem.record('a', 'x');
        mem.stop();
        expect(fs.readdirSync(dir)).toEqual(['secrets-usage.json']);
    });
});

describe('the vault counts use', () => {
    const make = () => {
        const usage = new SecretUsageStore({ file: false, now: () => clock });
        const s = new CliSecrets({
            store: new JsonFileSecretStore(path.join(dir, 'secrets.json')),
            keys: loadSecretKeys({ env: { QCLI_SECRETS_KEY: Buffer.alloc(32, 1).toString('hex') }, dataDir: dir, allowGenerated: false }),
            logger,
            now: () => clock,
            usage,
        } as never);
        return { s, usage };
    };

    it('a consumer view counts each successful read; a plugin view counts as plugin:<id>; a plain read of the service counts nothing', async () => {
        const { s, usage } = make();
        await s.start();
        await s.set('shared', 'shared-value-1');
        await s.put('p', { type: 'login', fields: { password: 'pw-value-1111', username: 'ann' } });
        s.getSync('shared');
        expect(usage.consumers('shared')).toEqual([]);
        const flow = s.use('flow:nightly');
        expect(flow.getSync('shared')).toBe('shared-value-1');
        expect(flow.resolveSync('secret://p#username')).toBe('ann');
        expect(flow.getSync('missing')).toBeUndefined();
        expect(flow.resolveSync('plain text')).toBe('plain text');
        expect(usage.consumers('shared')).toHaveLength(1);
        expect(usage.consumers('p')[0]).toMatchObject({ consumer: 'flow:nightly', count: 1 });
        expect(usage.consumers('missing')).toEqual([]);
        const plugin = s.scoped('weather');
        expect(plugin.getSync('shared')).toBe('shared-value-1');
        expect(usage.consumers('shared').map((r) => r.consumer).sort()).toEqual(['flow:nightly', 'plugin:weather']);
        s.stop();
    });

    it('lastUsedAt is in the info, neverUsed filters and lastUsedAt sorts (never-used last), and delete forgets the counters', async () => {
        const { s, usage } = make();
        await s.start();
        await s.set('a', 'a-value-1111');
        await s.set('b', 'b-value-1111');
        await s.set('c', 'c-value-1111');
        s.use('x').getSync('b');
        clock += DAY;
        s.use('x').getSync('a');
        expect((await s.describe('a'))!.lastUsedAt).toBe(new Date(clock).toISOString());
        expect((await s.describe('c'))!.lastUsedAt).toBeUndefined();
        expect((await s.list({ neverUsed: true })).items.map((i) => i.name)).toEqual(['c']);
        expect((await s.list({ sort: 'lastUsedAt', dir: 'desc' })).items.map((i) => i.name)).toEqual(['a', 'b', 'c']);
        expect((await s.list({ sort: 'lastUsedAt' })).items.map((i) => i.name)).toEqual(['b', 'a', 'c']);
        clock += 100 * DAY;
        expect((await s.list({ neverUsed: true })).items.map((i) => i.name)).toEqual(['a', 'b', 'c']);
        await s.delete('a');
        expect(usage.consumers('a')).toEqual([]);
        s.stop();
    });
});
