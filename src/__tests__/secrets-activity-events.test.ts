/** The activity of a secret shows what happened to it: its own writes, an import or restore that wrote it, an export that took it, and the rule changes of the folders above it (marked inherited, only to who may read that folder). */
import { afterEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createCliServer } from '../create-cli-server';
import { V1, protect } from './command-test-helpers';

const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });
const PASS = 'a-long-passphrase-123';
const closers: Array<() => void> = [];
afterEach(() => {
    for (const c of closers.splice(0).reverse()) c();
});

async function rig() {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qcli-secrets-activity-'));
    closers.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const cli = createCliServer({ dataDir } as never);
    const audit: Array<Record<string, any>> = [];
    // like the real stores: `q` is looked for in the event, user, actor and details, never in the properties
    cli.builder.setConfigAuditStore({
        log: async (e: unknown) => void audit.push(e as never),
        getEntries: async (o: { q?: string }) =>
            [...audit].reverse().filter((e) => !o?.q || [e.event, e.username, e.actor, e.details].some((t) => String(t ?? '').toLowerCase().includes(o.q!.toLowerCase()))),
    } as never);
    const { plugin, tokens } = await protect(cli, {
        reader: ['secrets:read', 'commands:execute'],
        admin: ['secrets:read', 'secrets:write', 'secrets:reveal', 'secrets:admin', 'commands:execute'],
    });
    closers.push(() => plugin.dispose());
    await cli.serverPlugins.ready();
    closers.push(() => cli.builder.secrets?.stop());
    const call = (method: 'get' | 'put' | 'post' | 'delete', url: string, token: string, body?: unknown) => {
        const r = request(cli.app)[method](`${V1}/secrets${url}`).set(bearer(token)).buffer(true).parse((res, cb) => {
            const chunks: Buffer[] = [];
            res.on('data', (c: Buffer) => chunks.push(c));
            res.on('end', () => cb(null, Buffer.concat(chunks).toString('utf8')));
        });
        return body === undefined ? r : r.send(body as object);
    };
    const json = (res: { body: unknown }): any => (typeof res.body === 'string' ? JSON.parse(res.body) : res.body);
    const activity = async (name: string, token: string) => {
        await new Promise((r) => setTimeout(r, 40));
        const res = await call('get', `/${name}/-/activity?kind=audit`, token);
        expect(res.status).toBe(200);
        return json(res).items as Array<{ event: string; details: string; inherited?: boolean; folder?: string }>;
    };
    return { cli, tokens, call, json, activity };
}

describe('what the activity of a secret shows', () => {
    it('an import that wrote the secret is an entry of its own; one that did not touch it is not', async () => {
        const { tokens, call, activity } = await rig();
        await call('put', '/imp/other', tokens.admin, { value: 'other-value-123' });
        const imported = await call('post', '/import', tokens.admin, { format: 'env', content: 'DBPASS=abc-12345\n', folder: 'imp' });
        expect(imported.status).toBe(200);
        const events = (await activity('imp/dbpass', tokens.admin)).map((i) => i.event);
        expect(events).toEqual(['secrets.import.item']);
        expect((await activity('imp/other', tokens.admin)).map((i) => i.event)).toEqual(['secrets.create']);
    });

    it('an export shows in the activity of every secret it took, and in no other', async () => {
        const { tokens, call, activity } = await rig();
        await call('put', '/ex/in', tokens.admin, { value: 'in-value-12345' });
        await call('put', '/ex2/out', tokens.admin, { value: 'out-value-1234' });
        expect((await call('post', '/export', tokens.admin, { passphrase: PASS, paths: ['ex'] })).status).toBe(200);
        expect((await activity('ex/in', tokens.admin)).map((i) => i.event).sort()).toEqual(['secrets.create', 'secrets.export.item']);
        expect((await activity('ex2/out', tokens.admin)).map((i) => i.event)).toEqual(['secrets.create']);
    });

    it('a restore from a file that wrote the secret shows in its activity', async () => {
        const { tokens, call, activity } = await rig();
        await call('put', '/rs/one', tokens.admin, { value: 'one-value-12345' });
        const file = (await call('post', '/export', tokens.admin, { passphrase: PASS })).body as string;
        await call('delete', '/rs/one', tokens.admin);
        expect((await call('post', '/restore', tokens.admin, { file, passphrase: PASS })).status).toBe(200);
        expect((await activity('rs/one', tokens.admin)).map((i) => i.event)).toContain('secrets.restore.file.item');
    });

    it('rule changes of the folders above show as inherited, to who may read that folder only', async () => {
        const { tokens, call, activity } = await rig();
        await call('put', '/a/b/s', tokens.admin, { value: 'secret-value-12' });
        await call('put', '/-/folders/a', tokens.admin, { rules: [{ subject: { kind: 'group', id: 'ops' }, actions: ['read'] }] });
        await call('put', '/-/folders/a/b', tokens.admin, { inherit: false, rules: [{ subject: { kind: 'group', id: 'readers' }, actions: ['read'] }] });
        // a change of the description is no change of rules
        await call('put', '/-/folders/a/b', tokens.admin, { description: 'only text' });
        expect((await call('get', '/a/b/s', tokens.reader)).status).toBe(200);
        const asAdmin = await activity('a/b/s', tokens.admin);
        expect(asAdmin.filter((i) => i.inherited).map((i) => [i.event, i.folder]).sort()).toEqual([['secrets.folder.put', 'a'], ['secrets.folder.put', 'a/b']]);
        const asReader = await activity('a/b/s', tokens.reader);
        expect(asReader.filter((i) => i.inherited).map((i) => i.folder)).toEqual(['a/b']);
        expect(asReader.some((i) => i.details.startsWith('a '))).toBe(false);
    });
});
