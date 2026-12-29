/**
 * Re-review findings 2 and 6: every secrets command tells a person who is not an administrator what its route tells them and nothing more. One table: each
 * command and its route run as the same person for a hidden secret, a name that is not there (under a hidden folder and under an open one) and a visible
 * secret; the answers are compared with each other and with the route's.
 */
import { afterEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { ICliSecretBackend } from '@qodalis/cli-server-abstractions';
import { createCliServer } from '../create-cli-server';
import { V1, protect, runCommand } from './command-test-helpers';

const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });
const closers: Array<() => unknown> = [];
afterEach(async () => {
    for (const c of closers.splice(0).reverse()) await c();
});

async function rig() {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qcli-rereview-disclosure-'));
    const cli = createCliServer({ dataDir } as never);
    const backend: ICliSecretBackend = {
        id: 'fake',
        title: 'Fake vault',
        settings: [{ key: 'address', label: 'Address', type: 'string', default: '', endpoint: true, validation: { required: true } }],
        capabilities: { write: false, versions: false, list: true },
        connect: () => ({ async health() { return { ok: true }; }, async list() { return []; }, async get() { return undefined; } }) as never,
    };
    cli.builder.addSecretBackend(backend);
    const { plugin, tokens } = await protect(cli, {
        cw: ['secrets:read', 'secrets:write', 'commands:execute'],
        rv: ['secrets:read', 'secrets:reveal', 'commands:execute'],
        adm: ['secrets:read', 'secrets:write', 'secrets:reveal', 'secrets:admin', 'commands:execute'],
    });
    closers.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    closers.push(() => plugin.dispose());
    await cli.serverPlugins.ready();
    closers.push(() => {
        cli.builder.secrets?.stop();
        cli.builder.secretMounts?.stop();
    });
    const sec = (method: 'get' | 'put' | 'post', url: string, token: string, body?: unknown) => {
        const r = request(cli.app)[method](`${V1}/secrets${url}`).set(bearer(token));
        return body === undefined ? r : r.send(body as object);
    };
    await sec('put', '/prod/db', tokens.adm, { value: 'hidden-prod-db-password-1' }).expect(201);
    await sec('put', '/open/shared', tokens.adm, { value: 'open-shared-password-22' }).expect(201);
    await sec('put', '/open/cut', tokens.adm, { value: 'cut-off-secret-value-4' }).expect(201);
    await sec('put', '/open/ruled', tokens.adm, { value: 'ruled-secret-password-3' }).expect(201);
    await sec('put', '/-/folders/prod', tokens.adm, { description: 'the hidden folder', rules: [{ subject: { kind: 'group', id: 'readers' }, actions: ['read'] }] }).expect(200);
    await sec('put', '/-/folders/open', tokens.adm, { rules: [{ subject: { kind: 'group', id: 'cws' }, actions: ['read', 'write', 'use'] }] }).expect(200);
    const rr = await sec('put', '/open/ruled/-/rules', tokens.adm, { rules: [{ subject: { kind: 'group', id: 'cws' }, actions: ['read'] }] }); if (rr.status !== 200) throw new Error(JSON.stringify(rr.body));
    const cut = await sec('put', '/open/cut/-/rules', tokens.adm, { rules: [{ subject: { kind: 'group', id: 'others' }, actions: ['read'] }], inherit: false });
    if (cut.status !== 200) throw new Error(JSON.stringify(cut.body));
    await sec('post', '/-/mounts', tokens.adm, { id: 'hidden-mount', path: 'prod/vault', backend: 'fake', settings: { address: 'https://vault.internal' } }).expect(201);
    await sec('post', '/-/mounts', tokens.adm, { id: 'open-mount', path: 'open/vault', backend: 'fake', settings: { address: 'https://open.internal' } }).expect(201);
    fs.mkdirSync(path.join(dataDir, 'secrets-input'), { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'secrets-input', 'rows.env'), 'DB=1\n');
    fs.writeFileSync(path.join(dataDir, 'secrets-input', 'rows.json'), JSON.stringify({ 'prod/db': 'x-value-12345', 'prod/nope': 'y-value-12345', 'open/new': 'z-value-12345', 'open/cut': 'w-value-12345', 'open/shared': 'open-shared-password-22' }));
    return { cli, tokens, sec, dataDir };
}

type Seen = { kind: 'ok' | 'not_found' | 'forbidden' | 'other'; body?: unknown; text?: string };

/** What a route disclosed: its class and, for an answer, its body. */
const ofRoute = (res: { status: number; body: any }): Seen => ({ kind: res.status === 404 ? 'not_found' : res.status === 403 ? 'forbidden' : res.status < 300 ? 'ok' : 'other', body: res.body });
/** What a command disclosed: its class and, for an answer, its JSON (or its text when it prints no JSON). */
const ofCommand = (res: { exitCode?: number; text: string }): Seen => {
    if (res.exitCode === 0) {
        const lines = res.text.split('\n');
        for (const line of lines) {
            try {
                return { kind: 'ok', body: JSON.parse(line), text: res.text };
            } catch {
                // not JSON
            }
        }
        return { kind: 'ok', text: res.text };
    }
    return { kind: /no (secret|folder)/.test(res.text) ? 'not_found' : /you may not|needs secrets/.test(res.text) ? 'forbidden' : 'other', text: res.text };
};
// The routes name the subjects of rules (a read-only `label`), the commands print ids: the same rules otherwise
const unlabelled = (value: unknown): string => JSON.stringify(value ?? null).replace(/,"label":"[^"]*"/g, '');
const scrub = (value: unknown, name: string): string => unlabelled(value).split(name).join('<NAME>');

describe('every secrets command answers like its route, for a hidden and a missing name alike', () => {
    const names = { hidden: 'prod/db', missingHidden: 'prod/nope', missingOpen: 'open/nope', visible: 'open/shared' };
    type Pair = { id: string; route: (name: string) => string; command: (name: string) => string; method?: 'get' | 'post'; body?: (name: string) => object; pick?: (s: Seen) => unknown };
    const pairs: Pair[] = [
        { id: 'versions', route: (n) => `/${n}/-/versions`, command: (n) => `secrets versions ${n} --json` },
        { id: 'activity', route: (n) => `/${n}/-/activity`, command: (n) => `secrets activity ${n} --json` },
        { id: 'access', route: (n) => `/${n}/-/access`, command: (n) => `secrets access ${n} --json`, pick: (s) => (s.body as any)?.rules },
        { id: 'access check', route: (n) => `/-/access/check?name=${n}&subject=group:cws&action=read`, command: (n) => `secrets access ${n} --check group:cws --action read --json`, pick: (s) => ({ allowed: (s.body as any)?.allowed, effective: (s.body as any)?.effective, rules: (s.body as any)?.rules }) },
        { id: 'rules', route: (n) => `/${n}/-/access`, command: (n) => `secrets rules ${n} --json`, pick: (s) => (s.body as any)?.rules },
    ];

    for (const pair of pairs) {
        it(`${pair.id}: the command and its route disclose the same, and a hidden name looks like a missing one`, async () => {
            const { cli, tokens, sec } = await rig();
            const seen: Record<string, { route: Seen; command: Seen }> = {};
            for (const [label, name] of Object.entries(names)) {
                const route = ofRoute(await (pair.method === 'post' ? sec('post', pair.route(name), tokens.cw, pair.body?.(name)) : sec('get', pair.route(name), tokens.cw)));
                const command = ofCommand(await runCommand(cli, pair.command(name), tokens.cw));
                seen[label] = { route, command };
                // the command and its route say the same kind of thing, and the same content when there is one
                expect(command.kind, `${pair.id} ${label}`).toBe(route.kind);
                if (route.kind === 'ok' && pair.pick) expect(scrub(pair.pick(command), name), `${pair.id} ${label}`).toBe(scrub(pair.pick(route), name));
            }
            // a hidden secret and a missing one under the same hidden folder look alike, in the route and in the command
            expect(seen.hidden.command.kind).toBe(seen.missingHidden.command.kind);
            expect(scrub(seen.hidden.command.text, names.hidden)).toBe(scrub(seen.missingHidden.command.text, names.missingHidden));
            expect(seen.hidden.route.kind).toBe(seen.missingHidden.route.kind);
            // no hidden folder shows in what the person is told
            for (const label of ['hidden', 'missingHidden']) {
                const all = JSON.stringify(seen[label]);
                expect(all, `${pair.id} ${label}`).not.toContain('"prod"');
                expect(all, `${pair.id} ${label}`).not.toContain('readers');
            }
        });
    }
});

describe('the commands that change or reveal answer like their routes, for a hidden and a missing name alike', () => {
    const names = { hidden: 'prod/db', missingHidden: 'prod/nope', missingOpen: 'open/nope', cut: 'open/cut' };
    type Write = { id: string; as?: string; route: (n: string) => [string, string, object?]; command: (n: string) => string };
    const writes: Write[] = [
        { id: 'set', route: (n) => ['put', `/${n}`, { value: 'a-new-value-12345' }], command: (n) => `secrets set ${n} --value a-new-value-12345` },
        { id: 'rm', route: (n) => ['delete', `/${n}`], command: (n) => `secrets rm ${n}` },
        { id: 'rotate', route: (n) => ['post', `/${n}/-/rotate`, { value: 'a-new-value-12345' }], command: (n) => `secrets rotate ${n} --value a-new-value-12345` },
        { id: 'restore', route: (n) => ['post', `/${n}/-/versions/1/restore`, {}], command: (n) => `secrets restore ${n} --version 1` },
        { id: 'rules-set', route: (n) => ['put', `/${n}/-/rules`, { rules: [] }], command: (n) => `secrets rules-set ${n} --clear` },
        { id: 'reveal', as: 'rv', route: (n) => ['post', `/${n}/-/reveal`, { reason: 'testing the disclosure' }], command: (n) => `secrets reveal ${n} --reason testing-the-disclosure` },
    ];
    for (const w of writes) {
        it(`${w.id}: the command and its route answer alike`, async () => {
            const kinds: Record<string, { route: Seen; command: Seen }> = {};
            for (const [label, name] of Object.entries(names)) {
                // a fresh vault for each, so a change made by one does not show in the other
                const a = await rig();
                const [method, url, body] = w.route(name);
                const who = w.as ?? 'cw';
                const r = request(a.cli.app)[method as 'put'](`${V1}/secrets${url}`).set(bearer(a.tokens[who]));
                const route = ofRoute(await (body === undefined ? r : r.send(body)));
                const b = await rig();
                const command = ofCommand(await runCommand(b.cli, w.command(name), b.tokens[who]));
                kinds[label] = { route, command };
                expect(command.kind, `${w.id} ${label}: ${command.text} / ${JSON.stringify(route.body)}`).toBe(route.kind);
            }
            expect(kinds.hidden.command.kind).toBe(kinds.missingHidden.command.kind);
            expect(scrub(kinds.hidden.command.text, names.hidden)).toBe(scrub(kinds.missingHidden.command.text, names.missingHidden));
            expect(scrub(kinds.hidden.route.body, names.hidden)).toBe(scrub(kinds.missingHidden.route.body, names.missingHidden));
        });
    }
});

describe('the folder commands answer like their routes, for a hidden and a missing folder alike', () => {
    const folders = { hidden: 'prod', missingHidden: 'prod/new', missingOpen: 'open/new' };
    const cases: Array<{ id: string; route: (f: string) => [string, string, object?]; command: (f: string) => string }> = [
        { id: 'folder', route: (f) => ['get', `/-/folders/${f}`], command: (f) => `secrets folder ${f} --json` },
        { id: 'folder-set', route: (f) => ['put', `/-/folders/${f}`, { description: 'changed' }], command: (f) => `secrets folder-set ${f} --description changed` },
        { id: 'folder-rm', route: (f) => ['delete', `/-/folders/${f}`], command: (f) => `secrets folder-rm ${f}` },
    ];
    for (const c of cases) {
        it(`${c.id}: the command and its route answer alike`, async () => {
            const seen: Record<string, { route: Seen; command: Seen }> = {};
            for (const [label, folder] of Object.entries(folders)) {
                const a = await rig();
                const [method, url, body] = c.route(folder);
                const r = request(a.cli.app)[method as 'put'](`${V1}/secrets${url}`).set(bearer(a.tokens.cw));
                const route = ofRoute(await (body === undefined ? r : r.send(body)));
                const b = await rig();
                const command = ofCommand(await runCommand(b.cli, c.command(folder), b.tokens.cw));
                seen[label] = { route, command };
                expect(command.kind, `${c.id} ${label}: ${command.text} / ${JSON.stringify(route.body)}`).toBe(route.kind);
            }
            // a folder is judged like one that is not there, except by someone the folders above let create it (a change of a top-level folder; accepted)
            if (c.id !== 'folder-set') expect(seen.hidden.command.kind).toBe(seen.missingHidden.command.kind);
            expect(scrub(seen.hidden.route.body, 'prod')).not.toContain('hidden folder');
        });
    }
});

describe('the commands without a name answer like their routes', () => {
    it('status, list, folders, folder, envs, mounts show a person only what their routes show', async () => {
        const { cli, tokens, sec } = await rig();
        const both = async (route: string, command: string) => ({ route: (await sec('get', route, tokens.cw)).body, command: ofCommand(await runCommand(cli, command, tokens.cw)).body as any });
        const status = await both('/status', 'secrets status --json');
        expect(status.command.unreadable).toBe(status.route.unreadable);
        const list = await both('', 'secrets list --json');
        expect(list.command.items.map((i: any) => i.name).sort()).toEqual(list.route.items.map((i: any) => i.name).sort());
        const folders = await both('/folders', 'secrets folders --json');
        expect(folders.command).toEqual(folders.route);
        const envs = await both('/environments', 'secrets envs --json');
        expect(envs.command.environments).toEqual(envs.route.known);
        const mounts = await both('/-/mounts', 'secrets mounts --json');
        expect(mounts.route.items.map((m: any) => m.id)).toEqual(['open-mount']);
        expect(mounts.command.items.map((m: any) => m.id)).toEqual(['open-mount']);
        expect(JSON.stringify(mounts.command)).not.toContain('vault.internal');
        expect(JSON.stringify(mounts.command)).not.toContain('open.internal');
        for (const folder of ['prod', 'prod/nope', 'open']) {
            const route = await sec('get', `/-/folders/${folder}`, tokens.cw);
            const command = ofCommand(await runCommand(cli, `secrets folder ${folder} --json`, tokens.cw));
            expect(command.kind, folder).toBe(ofRoute(route).kind);
            if (route.status === 200) expect(unlabelled((command.body as any).rules), folder).toEqual(unlabelled(route.body.rules));
        }
    });
});

describe('the import preview says what the apply step does (finding 6)', () => {
    it('never says create or update for a row the apply refuses, and the command and the route preview alike', async () => {
        const { cli, tokens, sec, dataDir } = await rig();
        const content = fs.readFileSync(path.join(dataDir, 'secrets-input', 'rows.json'), 'utf8');
        const body = { format: 'json', content };
        const preview = (await sec('post', '/import/preview', tokens.cw, body)).body.items as Array<{ name: string; action: string; reason?: string }>;
        expect(preview.map((r) => r.name).sort()).toEqual(['open/cut', 'open/new', 'open/shared', 'prod/db', 'prod/nope']);
        const viaCommand = ofCommand(await runCommand(cli, 'secrets import --file rows.json --json', tokens.cw)).body as { items: Array<{ name: string; action: string }> };
        expect(viaCommand.items.map((r) => [r.name, r.action])).toEqual(preview.map((r) => [r.name, r.action]));
        for (const row of preview.filter((r) => r.action === 'create' || r.action === 'update')) {
            const applied = await sec('post', '/import', tokens.cw, { ...body, names: [row.name] });
            expect(applied.status, `${row.name} is previewed as ${row.action}: ${JSON.stringify(applied.body)}`).toBe(200);
        }
    });
});
