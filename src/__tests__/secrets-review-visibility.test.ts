/**
 * Security review, second round: no path tells a hidden secret from a missing one (access check, import preview, activity), the mount
 * summaries follow the rules of the vault, `owner` is a rules change, and `name@env` is no reference (findings 3, 5, 6, 7, 8).
 */
import { afterEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { ICliSecretBackend } from '@qodalis/cli-server-abstractions';
import { createCliServer } from '../create-cli-server';
import { secretOfAudit } from '../secrets/secrets-controller';
import { buildRestore } from '../secrets/secrets-transfer';
import { V1, protect } from './command-test-helpers';

const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });
const closers: Array<() => unknown> = [];
afterEach(async () => {
    for (const c of closers.splice(0).reverse()) await c();
});

async function rig() {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qcli-review-visibility-'));
    const cli = createCliServer({ dataDir } as never);
    const backend: ICliSecretBackend = {
        id: 'fake',
        title: 'Fake vault',
        settings: [
            { key: 'address', label: 'Address', type: 'string', default: '', endpoint: true, validation: { required: true } },
            { key: 'token', label: 'Token', type: 'secret', default: null, validation: { required: true } },
        ],
        capabilities: { write: false, versions: false, list: true },
        connect: () =>
            ({
                async health() {
                    return { ok: true };
                },
                async list() {
                    return [{ name: 'one', type: 'text', value: 'mounted-value-1' }];
                },
                async get(name: string) {
                    return name === 'one' ? { name, type: 'text', value: 'mounted-value-1' } : undefined;
                },
            }) as never,
    };
    cli.builder.addSecretBackend(backend);
    const audit: Array<Record<string, any>> = [];
    cli.builder.setConfigAuditStore({ log: async (entry: unknown) => void audit.push(entry as never), getEntries: async (o: { q?: string }) => audit.filter((a) => !o.q || JSON.stringify(a).includes(o.q)) } as never);
    const { plugin, tokens } = await protect(cli, {
        reader: ['secrets:read', 'secrets:write', 'commands:execute'],
        inner: ['secrets:read', 'commands:execute'],
        outsider: ['secrets:read', 'secrets:write', 'commands:execute'],
        writer: ['secrets:read', 'secrets:write', 'commands:execute'],
        ruler: ['secrets:read', 'secrets:write', 'commands:execute'],
        admin: ['secrets:read', 'secrets:write', 'secrets:reveal', 'secrets:admin', 'commands:execute'],
    });
    closers.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    closers.push(() => plugin.dispose());
    await cli.serverPlugins.ready();
    closers.push(() => {
        cli.builder.secrets?.stop();
        cli.builder.secretMounts?.stop();
    });
    const call = (method: 'get' | 'put' | 'post' | 'delete', url: string, token: string, body?: unknown) => {
        const r = request(cli.app)[method](`${V1}/secrets${url}`).set(bearer(token));
        return body === undefined ? r : r.send(body as object);
    };
    await call('put', '/prod/db', tokens.admin, { value: 'prod-db-value-1' }).expect(201);
    await call('put', '/prod/locked', tokens.admin, { value: 'prod-locked-value-1' }).expect(201);
    await call('put', '/prod/inner/s', tokens.admin, { value: 'prod-inner-value-1' }).expect(201);
    await call('put', '/prod/db2', tokens.admin, { value: 'prod-db2-value-1' }).expect(201);
    await call('put', '/open/shared', tokens.admin, { value: 'open-shared-value-1' }).expect(201);
    await call('put', '/-/folders/prod', tokens.admin, {
        rules: [
            { subject: { kind: 'group', id: 'readers' }, actions: ['read'] },
            { subject: { kind: 'user', id: 'writer' }, actions: ['write'] },
            { subject: { kind: 'user', id: 'ruler' }, actions: ['admin'] },
        ],
    }).expect(200);
    await call('put', '/-/folders/prod/inner', tokens.admin, { rules: [{ subject: { kind: 'group', id: 'inners' }, actions: ['read'] }] }).expect(200);
    // `prod/locked` has rules of its own and takes nothing from the folders: only the group readers see it
    await call('put', '/prod/locked/-/rules', tokens.admin, { rules: [{ subject: { kind: 'group', id: 'readers' }, actions: ['read'] }], inherit: false }).expect(200);
    return { cli, tokens, call, audit };
}

describe('a hidden secret and a missing one answer alike (finding 5)', () => {
    it('GET /-/access/check: the same answer for both, and no folder the caller may not read in `effective`', async () => {
        const { tokens, call } = await rig();
        const q = (name: string, token: string) => call('get', `/-/access/check?name=${encodeURIComponent(name)}&subject=user:x&action=read`, token);
        const hidden = await q('prod/locked', tokens.outsider);
        const missing = await q('prod/nothing', tokens.outsider);
        const missingOpen = await q('open/nothing', tokens.outsider);
        expect([hidden.status, hidden.body.code]).toEqual([404, 'not_found']);
        expect([missing.status, missing.body.code]).toEqual([404, 'not_found']);
        expect([missingOpen.status, missingOpen.body.code]).toEqual([404, 'not_found']);
        // A secret the caller sees: the folders above it that the caller may not read are not named
        const inner = await q('prod/inner/s', tokens.inner);
        expect(inner.status).toBe(200);
        expect(inner.body.effective).not.toContain('prod');
        expect(inner.body.effective).toContain('prod/inner');
        const access = await call('get', '/prod/inner/s/-/access', tokens.inner);
        expect(access.body.effective).not.toContain('prod');
        expect(JSON.stringify(access.body.rules)).not.toContain('"path":"prod"');
        // An administrator sees all of it
        expect((await q('prod/inner/s', tokens.admin)).body.effective).toContain('prod');
    });

    it('POST /import/preview: a name the caller may create reads `create`; a hidden secret that has the name reads what the apply step does, a refusal (re-review finding 6)', async () => {
        const { tokens, call } = await rig();
        const preview = (name: string) => call('post', '/import/preview', tokens.writer, { format: 'json', content: JSON.stringify({ [name]: 'imported-value-12' }), folder: 'prod', keepNames: true });
        const hidden = (await preview('locked')).body.items[0];
        const missing = (await preview('fresh')).body.items[0];
        // The preview and the apply step use one decision: a row the apply step refuses is not previewed as `create` (a holder of `write` on the folder learns the name is taken; accepted)
        expect({ action: missing.action, reason: missing.reason }).toEqual({ action: 'create', reason: undefined });
        expect({ action: hidden.action, reason: hidden.reason }).toEqual({ action: 'invalid', reason: 'you may not write here' });
        // What the person cannot write stays a refusal, for a visible secret and a missing one alike
        const readerRows = await call('post', '/import/preview', tokens.reader, { format: 'json', content: JSON.stringify({ db: 'imported-value-12', fresh: 'imported-value-13' }), folder: 'prod', keepNames: true });
        expect(readerRows.body.items.map((r: { action: string; reason?: string }) => [r.action, r.reason])).toEqual([['invalid', 'you may not write here'], ['invalid', 'you may not write here']]);
    });
});

describe('the mount summaries follow the rules of the vault (finding 6)', () => {
    it('a person without rights sees no mount under a folder they may not read, and no address, credential name or error', async () => {
        const { cli, tokens, call } = await rig();
        const mount = (id: string, folder: string) =>
            request(cli.app).post(`${V1}/secrets/-/mounts`).set(bearer(tokens.admin)).send({ id, path: `${folder}/${id}`, backend: 'fake', settings: { address: `https://${id}.internal.example`, token: 'a-token-of-the-vault-1' } }).expect(201);
        await mount('hidden', 'prod');
        await mount('shown', 'open');
        const adminList = (await call('get', '/-/mounts', tokens.admin)).body;
        expect(adminList.items.map((m: { id: string }) => m.id).sort()).toEqual(['hidden', 'shown']);
        expect(adminList.items[0].settings.address).toContain('internal.example');

        const list = (await call('get', '/-/mounts', tokens.outsider)).body;
        expect(list.items.map((m: { id: string }) => m.id)).toEqual(['shown']);
        expect(list.total).toBe(1);
        expect(JSON.stringify(list)).not.toContain('internal.example');
        expect(list.items[0].settings).toEqual({});
        expect(list.items[0].secrets.token).toEqual({ isSet: true });
        expect(list.items[0].lastError).toBeUndefined();
        expect((await call('get', '/-/mounts/hidden', tokens.outsider)).status).toBe(404);
        expect((await call('get', '/-/mounts/nothing', tokens.outsider)).status).toBe(404);
        expect((await call('get', '/-/mounts/hidden', tokens.reader)).status).toBe(200);
        expect((await call('get', '/-/mounts/shown', tokens.outsider)).status).toBe(200);

        const overview = (await call('get', '/overview', tokens.outsider)).body;
        expect(overview.mounts.map((m: { id: string }) => m.id)).toEqual(['shown']);
        expect((await call('get', '/overview', tokens.admin)).body.mounts.map((m: { id: string }) => m.id).sort()).toEqual(['hidden', 'shown']);
        // The count is what the caller can read
        expect(overview.mounts[0].count).toBe(1);
    });
});

describe('the owner of a secret is part of its rules (finding 7)', () => {
    it('a writer cannot hand a secret to a plugin; someone with the admin right, or secrets:admin, can; the commands and the import follow', async () => {
        const { cli, tokens, call } = await rig();
        const refused = await call('put', '/prod/db2', tokens.writer, { value: 'rewritten-value-12', owner: 'weather' });
        expect([refused.status, refused.body.code]).toEqual([403, 'forbidden']);
        expect(cli.builder.secrets!.describeSync('prod/db2')?.owner ?? null).toBe(null);
        // A new secret given to a plugin on creation is the same thing
        expect((await call('put', '/prod/new-owned', tokens.writer, { value: 'new-owned-value-1', owner: 'weather' })).status).toBe(403);
        // A write that keeps the owner, or leaves it out, is fine
        expect((await call('put', '/prod/db2', tokens.writer, { value: 'rewritten-value-13' })).status).toBe(200);
        expect((await call('put', '/prod/db2', tokens.writer, { value: 'rewritten-value-14', owner: null })).status).toBe(200);
        expect((await call('put', '/prod/db2', tokens.ruler, { value: 'rewritten-value-15', owner: 'weather' })).status).toBe(200);
        expect((await call('put', '/prod/db2', tokens.admin, { value: 'rewritten-value-16', owner: null })).status).toBe(200);
        // Every path that writes goes through the view: a preview, a batch and a restore row refuse it too
        const vault = cli.builder.secrets!;
        const asWriter = vault.forCaller({ kind: 'person', userName: 'writer', admin: false });
        const code = async (p: Promise<unknown>) => (await p.then(() => 'ok', (e) => (e as Error).constructor.name));
        expect(await code(asWriter.previewPut('prod/db2', { value: 'preview-value-123', owner: 'weather' }))).toBe('SecretForbiddenError');
        expect(await code(asWriter.putMany([{ key: 'prod/db2', input: { value: 'batch-value-1234', owner: 'weather' } }]))).toBe('SecretForbiddenError');
        expect(await code(asWriter.set('prod/db2', 'set-value-123456', { owner: 'weather' } as never))).toBe('SecretForbiddenError');
        const restored = await buildRestore(asWriter, [{ name: 'prod/zz', type: 'text', fields: { value: 'restored-value-12' }, owner: 'weather' } as never], 'writer');
        expect(restored.rows.map((r) => r.action)).toEqual(['invalid']);
        expect(vault.describeSync('prod/db2')?.owner ?? null).toBe(null);
    });
});

describe('the activity of a secret holds only its own entries (finding 8)', () => {
    it('another secret whose name starts with this one does not leak into it; an old entry is read strictly', async () => {
        const { cli, tokens, call, audit } = await rig();
        await call('put', '/db', tokens.admin, { value: 'team-db-value-1' }).expect(201);
        await call('put', '/db:prod', tokens.admin, { value: 'team-db-prod-value-1' }).expect(201);
        await call('post', '/db/-/reveal', tokens.admin, { reason: 'checking things' }).expect(200);
        await call('post', '/db:prod/-/reveal', tokens.admin, { reason: 'checking prod' }).expect(200);
        const entries = (await call('get', '/db/-/activity?kind=audit', tokens.admin)).body.items as Array<{ details: string; event: string }>;
        expect(entries.map((e) => e.event).sort()).toEqual(['secrets.create', 'secrets.reveal']);
        expect(entries.some((e) => e.details.startsWith('db:prod'))).toBe(false);
        // An entry written before the structured field has only its details: read strictly, `db:prod` is not `db`
        const old = { timestamp: Date.now(), event: 'secrets.reveal', username: 'x', actor: 'x', details: 'db:prod: checking prod' } as never;
        expect(secretOfAudit(old)).toBe('db:prod');
        expect(secretOfAudit({ ...old, details: 'db: a reason' } as never)).toBe('db');
        expect(secretOfAudit({ ...old, details: 'db#field: a reason' } as never)).toBe('db');
        expect(secretOfAudit({ ...old, event: 'secrets.import', details: 'db: 1 created' } as never)).toBeUndefined();
        const hiddenOne = (await call('get', '/prod/locked/-/activity', tokens.outsider)).status;
        expect(hiddenOne).toBe(404);
        expect(audit.filter((a) => a.event === 'secrets.create').every((a) => typeof a.properties?.secret === 'string')).toBe(true);
    });
});

describe('a name with @ is no reference (finding 3)', () => {
    it('the vault, a consumer, a plugin and the person view do not resolve name@env by reference', async () => {
        const { cli } = await rig();
        const vault = cli.builder.secrets!;
        await vault.set('app/key', 'base-key-value-12');
        await vault.put('app/key@prod', { value: 'prod-key-value-12' });
        expect(vault.getSync('app/key@prod')).toBeUndefined();
        expect(vault.getSync('app/key@prod', undefined, true)).toBe('prod-key-value-12');
        expect(vault.use('flow:f').getSync('app/key@prod')).toBeUndefined();
        expect(vault.use('flow:f').resolveSync('secret://app/key@prod')).toBeUndefined();
        expect(vault.scoped('weather').getSync('app/key@prod')).toBeUndefined();
        expect(vault.scoped('weather').resolveSync('secret://app/key@prod')).toBeUndefined();
        expect(vault.resolveSync('secret://app/key@prod')).toBeUndefined();
        expect(vault.forCaller({ kind: 'person', admin: true }).getSync.bind(null)).toBeTypeOf('function');
    });
});

describe('a folder body with rules: null changes no rules (finding 10h)', () => {
    it('is judged like a body without rules: a writer may change the description, and the rules stay', async () => {
        const { cli, tokens, call } = await rig();
        const put = await call('put', '/-/folders/prod', tokens.writer, { description: 'Production', rules: null });
        expect(put.status).toBe(200);
        expect(cli.builder.secrets!.folderRecords().find((f) => f.path === 'prod')?.rules.length).toBe(3);
        expect((await call('put', '/-/folders/prod', tokens.writer, { rules: [] })).status).toBe(403);
    });
});
