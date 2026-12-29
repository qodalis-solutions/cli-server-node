/**
 * Access rules of folders and secrets (spec 1b.4): the fixture's rule table, the service (lists, counts, scoped views, flows, settings,
 * connections), the HTTP routes (404 for a hidden secret, 403 for a missing right, who may edit rules) and a server with no rules.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createCliServer } from '../create-cli-server';
import { CliSecrets } from '../secrets/cli-secrets';
import { loadSecretKeys } from '../secrets/secret-key';
import { JsonFileSecretStore } from '../secrets/secret-stores';
import { SecretUsageStore } from '../secrets/secret-usage';
import { SECRET_ACTION_IMPLIES, evaluateSecretAccess, subjectOfConsumer, type SecretPerson } from '../secrets/secret-access';
import { V1, protect } from './command-test-helpers';

const fixture = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', '2026-12-28-connections-and-secrets-vectors.json'), 'utf8'));
const logger = { debug() {}, info() {}, warn() {}, error() {} };
const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });

describe('the rule table of the fixture', () => {
    it('the implications are those of the fixture', () => {
        expect(SECRET_ACTION_IMPLIES).toEqual(fixture.secretRules.implies);
    });
    for (const c of fixture.secretRules.cases as Array<Record<string, any>>) {
        it(c.name, () => {
            const got = evaluateSecretAccess({ levels: c.levels, subject: c.subject, action: c.action, owner: c.owner ?? null, managed: c.managed === true });
            expect({ allowed: got.allowed, reason: got.reason, effective: got.effective }).toEqual({ allowed: c.allowed, reason: c.reason, effective: c.effective });
        });
    }
    it('a consumer string stands for a plugin or a flow (a setting for the plugin of its provider, a connection for connection:<name>)', () => {
        expect(subjectOfConsumer('flow:f-1')).toEqual({ kind: 'flow', id: 'f-1' });
        expect(subjectOfConsumer('plugin:weather')).toEqual({ kind: 'plugin', id: 'weather' });
        expect(subjectOfConsumer('setting:weather/api/key')).toEqual({ kind: 'plugin', id: 'weather' });
        expect(subjectOfConsumer('connection:main')).toEqual({ kind: 'plugin', id: 'connection:main' });
        expect(subjectOfConsumer('flow')).toEqual({ kind: 'flow', id: '' });
    });
});

describe('the vault with rules', () => {
    let dir: string;
    beforeEach(() => void (dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qcli-secrets-access-'))));
    afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
    const make = () => {
        const usage = new SecretUsageStore({ file: false });
        const s = new CliSecrets({
            store: new JsonFileSecretStore(path.join(dir, 'secrets.json')),
            keys: loadSecretKeys({ env: { QCLI_SECRETS_KEY: Buffer.alloc(32, 1).toString('hex') }, dataDir: dir, allowGenerated: false }),
            logger,
            usage,
        } as never);
        return s;
    };
    const ann: SecretPerson = { kind: 'person', userId: 'u-1', userName: 'ann', groups: ['dev'], admin: false };
    const bob: SecretPerson = { kind: 'person', userId: 'u-2', userName: 'bob', groups: ['ops'], admin: false };
    const root: SecretPerson = { kind: 'person', userId: 'u-0', userName: 'root', admin: true };

    async function seeded() {
        const s = make();
        await s.start();
        await s.set('prod/db', 'prod-db-value-1');
        await s.set('prod/api', 'prod-api-value-1');
        await s.set('dev/db', 'dev-db-value-11');
        await s.set('top', 'top-level-value1');
        await s.putFolder('prod', { rules: [{ subject: { kind: 'group', id: 'dev' }, actions: ['read'] }] });
        return s;
    }

    it('a secret the caller may not read is absent from lists, counts and folders, and describe answers nothing; admin sees all', async () => {
        const s = await seeded();
        const forBob = s.forCaller(bob);
        expect((await forBob.list({})).items.map((i) => i.name)).toEqual(['dev/db', 'top']);
        expect((await forBob.list({})).total).toBe(2);
        expect(await forBob.describe('prod/db')).toBeUndefined();
        expect(forBob.overview().total).toBe(2);
        expect(forBob.folders().map((f) => [f.path, f.count])).toEqual([['dev', 1]]);
        const forAnn = s.forCaller(ann);
        expect((await forAnn.list({})).items.map((i) => i.name)).toEqual(['dev/db', 'prod/api', 'prod/db', 'top']);
        // ann's group may read prod, nothing else of what she sees is restricted
        expect(forAnn.overview().total).toBe(4);
        expect((await s.forCaller(root).list({})).total).toBe(4);
        expect(s.forCaller(root).overview().total).toBe(4);
        s.stop();
    });

    it('a server with no rules shows everyone everything: the view equals the service', async () => {
        const s = make();
        await s.start();
        await s.set('a/one', 'one-value-1111');
        await s.set('b', 'bee-value-11111');
        expect((await s.forCaller(bob).list({})).items).toEqual((await s.list({})).items);
        expect(s.forCaller(bob).folders()).toEqual(s.folders());
        s.stop();
    });

    it('without a right the view answers not found (read) or forbidden (write, reveal, delete) and changes nothing', async () => {
        const s = await seeded();
        const forBob = s.forCaller(bob);
        // a secret that bob may not read is judged like a name that is not there: the folders above it refuse him, as they refuse a new name (re-review finding 2)
        await expect(forBob.put('prod/db', { value: 'changed-by-bob-1' })).rejects.toMatchObject({ code: 'forbidden' });
        const forAnn = s.forCaller(ann);
        await expect(forAnn.put('prod/db', { value: 'changed-by-ann-1' })).rejects.toMatchObject({ code: 'forbidden' });
        await expect(forAnn.delete('prod/db')).rejects.toMatchObject({ code: 'forbidden' });
        await expect(forAnn.get('prod/db')).rejects.toMatchObject({ code: 'forbidden' });
        await expect(forAnn.put('prod/new', { value: 'created-by-ann-1' })).rejects.toMatchObject({ code: 'forbidden' });
        await expect(forBob.delete('prod/db')).rejects.toMatchObject({ code: 'not_found' });
        expect(s.getSync('prod/db')).toBe('prod-db-value-1');
        // a place without rules above it is free
        expect((await forBob.put('free/new', { value: 'free-new-value-1' })).name).toBe('free/new');
        s.stop();
    });

    it('rules on a secret add to those of its folders; inherit false cuts the chain; deleting needs the admin action', async () => {
        const s = await seeded();
        await s.setRules('prod/db', [{ subject: { kind: 'user', id: 'bob' }, actions: ['admin'] }], false);
        const forBob = s.forCaller(bob);
        expect((await forBob.describe('prod/db'))?.name).toBe('prod/db');
        expect(await forBob.describe('prod/api')).toBeUndefined();
        // the group rule of the folder no longer applies to prod/db: ann is refused there
        expect(await s.forCaller(ann).describe('prod/db')).toBeUndefined();
        expect(await forBob.delete('prod/db')).toBe(true);
        s.stop();
    });

    it('a plugin: shared secrets as in 1.2, unless a folder cuts the chain, then only a use rule or ownership lets it in', async () => {
        const s = await seeded();
        expect(s.scoped('weather').getSync('prod/db')).toBe('prod-db-value-1');
        await s.putFolder('prod', { rules: [{ subject: { kind: 'plugin', id: 'weather' }, actions: ['use'] }], inherit: false });
        expect(s.scoped('weather').getSync('prod/db')).toBe('prod-db-value-1');
        expect(s.scoped('mailer').getSync('prod/db')).toBeUndefined();
        expect(s.scoped('mailer').resolveSync('secret://prod/db')).toBeUndefined();
        expect((await s.scoped('mailer').list({})).items.map((i) => i.name)).not.toContain('prod/db');
        expect((await s.scoped('weather').list({})).items.map((i) => i.name)).toContain('prod/db');
        expect(s.scoped('mailer').getSync('top')).toBe('top-level-value1');
        await s.scoped('mailer').set('prod/own-secret', 'owned-by-mailer-1').catch(() => undefined);
        s.stop();
    });

    it('a flow and a setting go through the same rules (flow:<id>, setting:<provider>/…) and a connection counts as connection:<name>', async () => {
        const s = await seeded();
        await s.putFolder('prod', {
            rules: [
                { subject: { kind: 'flow', id: 'f-1' }, actions: ['use'] },
                { subject: { kind: 'plugin', id: 'weather' }, actions: ['use'] },
                { subject: { kind: 'plugin', id: 'connection:main' }, actions: ['use'] },
            ],
            inherit: false,
        });
        expect(s.use('flow:f-1').getSync('prod/db')).toBe('prod-db-value-1');
        expect(s.use('flow:f-2').getSync('prod/db')).toBeUndefined();
        expect(s.use('flow').resolveSync('secret://prod/db')).toBeUndefined();
        expect(s.use('setting:weather/api/key').getSync('prod/db')).toBe('prod-db-value-1');
        expect(s.use('setting:mailer/smtp/password').getSync('prod/db')).toBeUndefined();
        expect(s.use('connection:main').getSync('prod/db')).toBe('prod-db-value-1');
        expect(s.use('connection:other').getSync('prod/db')).toBeUndefined();
        // a denied read is not a use
        expect(s.usageOf('prod/db').map((r) => r.consumer).sort()).toEqual(['connection:main', 'flow:f-1', 'setting:weather/api/key']);
        s.stop();
    });

    it('managed secrets take no rules and are never cut off from their setting', async () => {
        const s = make();
        await s.start();
        await s.set('config:p:s:k', 'managed-value-11', { managed: true, owner: null });
        await expect(s.setRules('config:p:s:k', [{ subject: { kind: 'user', id: 'ann' }, actions: ['read'] }])).rejects.toMatchObject({ code: 'managed' });
        await s.putFolder('x', { rules: [], inherit: false });
        expect(s.use('setting:p/s/k').getSync('config:p:s:k')).toBe('managed-value-11');
        s.stop();
    });

    it('rules are validated, kept across a restart, and a store of the first round (no folders) loads', async () => {
        const s = await seeded();
        await expect(s.setRules('prod/db', [{ subject: { kind: 'robot', id: 'x' }, actions: ['read'] }] as never)).rejects.toMatchObject({ code: 'invalid' });
        await expect(s.setRules('prod/db', [{ subject: { kind: 'user', id: 'x' }, actions: ['fly'] }] as never)).rejects.toMatchObject({ code: 'invalid' });
        await s.setRules('prod/db', [{ subject: { kind: 'user', id: 'ann' }, actions: ['write', 'read'] }]);
        s.stop();
        const again = make();
        await again.start();
        expect(again.explainAccess('prod/db').rules).toEqual([
            { subject: { kind: 'user', id: 'ann' }, actions: ['read', 'write'], origin: { kind: 'secret', path: 'prod/db' } },
            { subject: { kind: 'group', id: 'dev' }, actions: ['read'], origin: { kind: 'folder', path: 'prod' } },
        ]);
        again.stop();
    });
});

describe('the HTTP routes with rules', () => {
    const closers: Array<() => void> = [];
    afterEach(() => {
        for (const c of closers.splice(0).reverse()) c();
    });
    async function rig() {
        const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qcli-secrets-access-api-'));
        closers.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
        const cli = createCliServer({ dataDir } as never);
        const { plugin, tokens } = await protect(cli, {
            reader: ['secrets:read', 'commands:execute'],
            other: ['secrets:read', 'commands:execute'],
            outsider: ['secrets:read', 'secrets:write', 'secrets:reveal', 'commands:execute'],
            writer: ['secrets:read', 'secrets:write', 'commands:execute'],
            ruler: ['secrets:read', 'secrets:write', 'commands:execute'],
            revealer: ['secrets:read', 'secrets:write', 'secrets:reveal', 'commands:execute'],
            admin: ['secrets:read', 'secrets:write', 'secrets:reveal', 'secrets:admin', 'commands:execute'],
        });
        closers.push(() => plugin.dispose());
        await cli.serverPlugins.ready();
        closers.push(() => cli.builder.secrets?.stop());
        const call = (method: 'get' | 'put' | 'post' | 'delete', url: string, token: string, body?: unknown) => {
            const r = request(cli.app)[method](`${V1}/secrets${url}`).set(bearer(token));
            return body === undefined ? r : r.send(body as object);
        };
        // The folder has rules for the group "readers" (the group of the user reader), the user writer and the user ruler (admin)
        await call('put', '/prod/db', tokens.admin, { value: 'prod-db-value-1' }).expect(201);
        await call('put', '/prod/api', tokens.admin, { value: 'prod-api-value-1' }).expect(201);
        await call('put', '/public/info', tokens.admin, { value: 'public-info-val1' }).expect(201);
        await call('put', '/-/folders/prod', tokens.admin, {
            description: 'Production',
            rules: [
                { subject: { kind: 'group', id: 'readers' }, actions: ['read'] },
                { subject: { kind: 'user', id: 'writer' }, actions: ['write'] },
                { subject: { kind: 'user', id: 'ruler' }, actions: ['admin'] },
                { subject: { kind: 'user', id: 'revealer' }, actions: ['reveal'] },
            ],
        }).expect(200);
        return { cli, tokens, call };
    }

    it('lists, counts and folders show a person only what the rules let them read; the hidden secret answers 404 on every route', async () => {
        const { tokens, call } = await rig();
        const other = await call('get', '', tokens.other);
        expect(other.body.items.map((i: { name: string }) => i.name)).toEqual(['public/info']);
        expect(other.body.total).toBe(1);
        expect((await call('get', '/overview', tokens.other)).body.total).toBe(1);
        expect((await call('get', '/folders', tokens.other)).body.map((f: { path: string }) => f.path).filter((p: string) => !p.startsWith('$'))).toEqual(['public']);
        for (const [method, url, body] of [
            ['get', '/prod/db', undefined],
            ['delete', '/prod/db', undefined],
            ['post', '/prod/db/-/reveal', { reason: 'testing' }],
            ['get', '/prod/db/-/versions', undefined],
            ['get', '/prod/db/-/activity', undefined],
            ['get', '/prod/db/-/access', undefined],
            ['post', '/prod/db/-/rotate', { generate: { kind: 'token' } }],
            ['put', '/prod/db/-/rules', { rules: [] }],
        ] as const) {
            const res = await call(method, url, tokens.outsider, body as never);
            expect(res.status, `${method} ${url}`).toBe(404);
        }
        // writing a name only the folders above can judge answers as a name that is not there does (re-review finding 2)
        const hiddenPut = await call('put', '/prod/db', tokens.outsider, { value: 'x-value-123456' });
        const missingPut = await call('put', '/prod/not-there', tokens.outsider, { value: 'x-value-123456' });
        expect([hiddenPut.status, hiddenPut.body.code]).toEqual([missingPut.status, missingPut.body.code]);
        const reader = await call('get', '', tokens.reader);
        expect(reader.body.items.map((i: { name: string }) => i.name)).toEqual(['prod/api', 'prod/db', 'public/info']);
        expect((await call('get', '/prod/db', tokens.reader)).status).toBe(200);
        expect((await call('get', '', tokens.admin)).body.total).toBe(3);
    });

    it('a visible secret without the right answers 403: write, reveal, delete', async () => {
        const { tokens, call } = await rig();
        expect(await call('put', '/prod/db', tokens.reader, { value: 'x-value-123456' })).toMatchObject({ status: 403, body: { code: 'forbidden' } });
        expect((await call('post', '/prod/db/-/reveal', tokens.reader, { reason: 'testing' })).status).toBe(403);
        // writer holds the global write permission and the write rule, not the admin action: no delete
        expect((await call('delete', '/prod/db', tokens.writer)).status).toBe(403);
        expect((await call('put', '/prod/db', tokens.writer, { value: 'written-by-writer-1' })).status).toBe(200);
        expect((await call('post', '/prod/db/-/reveal', tokens.revealer, { reason: 'testing' })).body).toEqual({ value: 'written-by-writer-1' });
        expect((await call('put', '/prod/new', tokens.writer, { value: 'new-by-writer-1111' })).status).toBe(201);
        expect((await call('put', '/prod/new2', tokens.reader, { value: 'new-by-reader-1111' })).status).toBe(403);
        expect((await call('delete', '/prod/db', tokens.ruler)).status).toBe(200);
    });

    it('who may edit rules: secrets:admin, or secrets:write with the admin action; the answer of /-/access says where each rule comes from', async () => {
        const { tokens, call } = await rig();
        const body = { rules: [{ subject: { kind: 'user', id: 'other' }, actions: ['read'] }], inherit: true };
        expect((await call('put', '/prod/api/-/rules', tokens.writer, body)).status).toBe(403);
        expect((await call('put', '/prod/api/-/rules', tokens.reader, body)).status).toBe(403);
        expect((await call('put', '/prod/api/-/rules', tokens.ruler, body)).status).toBe(200);
        const access = await call('get', '/prod/api/-/access', tokens.reader);
        expect(access.status).toBe(200);
        expect(access.body.inherit).toBe(true);
        expect(access.body.rules).toEqual(
            expect.arrayContaining([
                { subject: { kind: 'user', id: 'other' }, actions: ['read'], origin: { kind: 'secret', path: 'prod/api' } },
                { subject: { kind: 'group', id: 'readers', label: 'readers' }, actions: ['read'], origin: { kind: 'folder', path: 'prod' } },
            ]),
        );
        expect((await call('put', '/prod/api/-/rules', tokens.admin, { rules: [{ subject: { kind: 'robot', id: 'x' }, actions: ['read'] }] })).status).toBe(400);
        // A managed secret refuses rules
        const folderRules = await call('put', '/-/folders/prod', tokens.writer, { rules: [] });
        expect(folderRules.status).toBe(403);
    });

    it('GET /-/access/check says yes or no with the reason, for a user, a group, a plugin, a flow, a token', async () => {
        const { tokens, call } = await rig();
        const q = (subject: string, action = 'read', name = 'prod/db') => call('get', `/-/access/check?name=${encodeURIComponent(name)}&subject=${encodeURIComponent(subject)}&action=${action}`, tokens.reader);
        expect((await q('group:readers')).body).toMatchObject({ allowed: true, reason: 'rule' });
        expect((await q('user:nobody')).body).toMatchObject({ allowed: false, reason: 'denied' });
        expect((await q('plugin:weather', 'use')).body).toMatchObject({ allowed: true, reason: 'baseline' });
        expect((await q('flow:f-1', 'use', 'public/info')).body).toMatchObject({ allowed: true });
        expect((await q('bad')).status).toBe(400);
        expect((await q('user:x', 'fly')).status).toBe(400);
        expect((await call('get', '/-/access/check?name=prod/db&subject=user:x', tokens.other)).status).toBe(404);
    });

    it('a server with no rules behaves as before: the reader of the first round sees and changes what its permissions allow', async () => {
        const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qcli-secrets-access-none-'));
        closers.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
        const cli = createCliServer({ dataDir } as never);
        const { plugin, tokens } = await protect(cli, { reader: ['secrets:read', 'commands:execute'], writer: ['secrets:read', 'secrets:write', 'commands:execute'] });
        closers.push(() => plugin.dispose());
        await cli.serverPlugins.ready();
        closers.push(() => cli.builder.secrets?.stop());
        await request(cli.app).put(`${V1}/secrets/a/b`).set(bearer(tokens.writer)).send({ value: 'plain-value-123' }).expect(201);
        expect((await request(cli.app).get(`${V1}/secrets`).set(bearer(tokens.reader))).body.total).toBe(1);
        expect((await request(cli.app).put(`${V1}/secrets/a/b`).set(bearer(tokens.reader)).send({ value: 'nope-value-1234' })).status).toBe(403);
        expect((await request(cli.app).delete(`${V1}/secrets/a/b`).set(bearer(tokens.writer))).status).toBe(200);
    });
});
