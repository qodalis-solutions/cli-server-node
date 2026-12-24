/**
 * Identity plugin wiring: the plugin entries (users, identity, identity-github installed with `addPlugin`), a provider
 * added after the plugin was mounted, guard-only and external-auth modes (no routes), the `identity` terminal command,
 * the store contract, and the package.json blocks following the entries.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'fs';
import { join, resolve } from 'path';
import * as usersEntry from '../../plugins/users/plugin';
import * as identityEntry from '../../plugins/identity/plugin';
import * as githubEntry from '../../plugins/identity-github/plugin';
import { CliUsersBuilder } from '../../plugins/users/index';
import { CliIdentityBuilder, InMemoryIdentityStore } from '../../plugins/identity/index';
import { gitHubIdentityProvider } from '../../plugins/identity-github/index';
import { createCliServer, type CliServerResult } from '../create-cli-server';
import { expectedQodalisBlock } from '../../scripts/sync-plugin-config';
import { runCommand } from './command-test-helpers';
import { IDENTITY, ROOT_PASS, FakeGitHub, addUser, identityStoreContract, loginAs, startHarness, stubProvider, type FakeProfile, type Harness } from './identity-test-helpers';

const ROOT = resolve(__dirname, '..', '..');
const octocat: FakeProfile = { id: 583231, login: 'octocat', emails: [{ email: 'octo@example.com', primary: true, verified: true }] };
const dirs: string[] = [];
const servers: CliServerResult[] = [];
const fakes: FakeGitHub[] = [];
let h: Harness | undefined;
afterEach(async () => {
    vi.restoreAllMocks();
    for (const s of servers.splice(0)) {
        s.eventSocketManager.dispose();
        s.logSocketManager.dispose();
    }
    for (const f of fakes.splice(0)) await f.close();
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
    await h?.close();
    h = undefined;
});

function dataDir(): string {
    const base = join(ROOT, 'node_modules', '.cache');
    mkdirSync(base, { recursive: true });
    const dir = mkdtempSync(join(base, 'qcli-identity-entry-'));
    dirs.push(dir);
    return dir;
}

describe('identity plugin entries', () => {
    it('users, identity and identity-github load in that order; the provider’s routes are public on the protected server', async () => {
        const fake = await new FakeGitHub().start();
        fakes.push(fake);
        const cli = createCliServer({
            dataDir: dataDir(),
            allowAnonymousAdmin: true,
            configure: (b) => {
                b.addPlugin(usersEntry, { defaultAdminPassword: ROOT_PASS, ipRateLimit: 10_000 });
                b.addPlugin(identityEntry, { secret: 'entry-secret', signUp: true });
                b.addPlugin(githubEntry, { clientId: 'client-id', clientSecret: 'client-secret', baseUrl: fake.url, apiUrl: fake.url });
            },
        });
        servers.push(cli);
        await cli.serverPlugins.ready();
        expect(cli.serverPlugins.states().map((s) => [s.name, s.status])).toEqual([['users', 'loaded'], ['identity', 'loaded'], ['identity-github', 'loaded']]);

        expect((await request(cli.app).get(`${IDENTITY}/providers`).expect(200)).body).toEqual({ providers: [{ id: 'github', title: 'GitHub', icon: 'github' }], signUp: true, password: true });
        // the provider loaded after identity was mounted: its start is public all the same
        const start = await request(cli.app).get(`${IDENTITY}/github/start`);
        expect(start.status).toBe(302);
        expect(start.headers.location).toMatch(new RegExp(`^${fake.url}/login/oauth/authorize\\?`));
        // while everything else of the plugin needs a sign-in
        expect((await request(cli.app).get(`${IDENTITY}/links`)).status).toBe(401);
        expect((await request(cli.app).get(`${IDENTITY}/other/start`)).status).toBe(401);

        // the settings are on the Config page: providers identity and identity-github
        expect(cli.builder.configRegistry.has('identity')).toBe(true);
        expect(cli.builder.configRegistry.has('identity-github')).toBe(true);
    });

    it('identity without the users plugin does not load (it requires it)', async () => {
        const cli = createCliServer({ dataDir: dataDir(), allowAnonymousAdmin: true, configure: (b) => b.addPlugin(identityEntry) });
        servers.push(cli);
        await cli.serverPlugins.ready();
        expect(cli.serverPlugins.states().find((s) => s.name === 'identity')!.status).not.toBe('loaded');
    });

    it('the package.json blocks follow the entries', () => {
        for (const [dir, entry] of [['identity', identityEntry], ['identity-github', githubEntry]] as const) {
            const pkg = JSON.parse(readFileSync(join(ROOT, 'plugins', dir, 'package.json'), 'utf8'));
            expect(pkg.qodalis, dir).toEqual(expectedQodalisBlock(pkg.qodalis, entry as never));
            expect(pkg.version).toBe(JSON.parse(readFileSync(join(ROOT, 'plugins', 'users', 'package.json'), 'utf8')).version);
        }
    });
});

describe('identity: a provider added after the plugin was mounted', () => {
    it('opens its start and callback routes through the server', async () => {
        h = await startHarness({ github: false });
        expect((await h.begin()).res.status).toBe(401);
        h.identity.addProvider(gitHubIdentityProvider({ clientId: 'client-id', clientSecret: 'client-secret', baseUrl: h.fake.url, apiUrl: h.fake.url }));
        expect((await h.begin()).res.status).toBe(302);
        expect((await h.callback(undefined, '?state=x')).status).toBe(302);
        expect((await request(h.cli.app).get(`${IDENTITY}/providers`)).body.providers).toHaveLength(1);
    });

    it('refuses an invalid provider id and a second provider with the same id', () => {
        const users = new CliUsersBuilder().build();
        const identity = new CliIdentityBuilder().build(users);
        expect(() => identity.addProvider({ ...stubProvider('Bad Id') })).toThrow(/invalid provider id/);
        identity.addProvider(stubProvider('acme'));
        expect(() => identity.addProvider(stubProvider('acme'))).toThrow(/already registered/);
        identity.dispose();
        users.dispose();
    });
});

describe('identity: modes where the host owns sign-in', () => {
    it.each([
        ['guard-only', (b: CliUsersBuilder) => b.setGuardOnly()],
        ['external-auth', (b: CliUsersBuilder) => b.setAuthAdapter(async () => undefined)],
    ])('%s: no routes, no command, one warning', async (_name, configure) => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const builder = new CliUsersBuilder();
        configure(builder);
        const users = builder.build();
        const identity = new CliIdentityBuilder().addProvider(stubProvider('acme')).build(users);
        expect(identity.active).toBe(false);
        expect(identity.publicRoutes).toEqual([]);
        expect(identity.module).toBeUndefined();
        expect(warn.mock.calls.filter((c) => String(c[0]).startsWith('[identity]'))).toHaveLength(1);
        const app = express();
        app.use(identity.prefix, identity.router);
        expect((await request(app).get(`${IDENTITY}/providers`)).status).toBe(404);
        expect((await request(app).get(`${IDENTITY}/acme/start`)).status).toBe(404);
        // and the users plugin's password form is not touched
        identity.dispose();
        users.dispose();
    });
});

describe('identity: the terminal command', () => {
    it('providers, links and unlink, for yourself and (with the permissions) for others', async () => {
        h = await startHarness({ signUp: true, extraProviders: [{ ...stubProvider('acme'), configured: () => false }] });
        await addUser(h, 'mona');
        const mona = await loginAs(h, 'mona');
        const monaId = (await h.users.userStore.getUser('mona'))!.id;
        await h.identity.store.add({ id: 'l1', userId: monaId, provider: 'github', subject: '1', login: 'monagh', createdAt: 1, lastUsedAt: 1 });

        const providers = await runCommand(h.cli, 'identity providers', mona);
        expect(providers.status).toBe(200);
        expect(providers.plain).toMatch(/github \| GitHub \| yes \| yes/);
        expect(providers.plain).toMatch(/acme \| Acme \| no \| yes/);

        const links = await runCommand(h.cli, 'identity links', mona);
        expect(links.plain).toMatch(/monagh/);
        expect(links.plain).toMatch(/Password: set/);
        // someone else's links need users:read
        expect((await runCommand(h.cli, 'identity links --user root', mona)).plain).toMatch(/forbidden: missing permission users:read/);
        await addUser(h, 'lisa');
        expect((await runCommand(h.cli, 'identity links --user mona', h.root)).plain).toMatch(/monagh/);

        expect((await runCommand(h.cli, 'identity unlink', mona)).plain).toMatch(/name the provider/);
        expect((await runCommand(h.cli, 'identity unlink acme', mona)).plain).toMatch(/not linked/);
        expect((await runCommand(h.cli, 'identity unlink github --user lisa', mona)).plain).toMatch(/forbidden: missing permission users:update/);
        const done = await runCommand(h.cli, 'identity unlink github', mona);
        expect(done.plain).toMatch(/Unlinked github from mona/);
        expect(await h.identity.store.countForUser(monaId)).toBe(0);
    });

    it('refuses the last way to sign in for yourself, and lets an administrator remove it', async () => {
        h = await startHarness({ signUp: true });
        const { location } = await h.signIn(octocat);
        const token = h.tokenOf(location);
        const refused = await runCommand(h.cli, 'identity unlink github', token);
        expect(refused.plain).toMatch(/only way to sign in/);
        const admin = await runCommand(h.cli, 'identity unlink github --user octocat', h.root);
        expect(admin.plain).toMatch(/Unlinked github from octocat/);
    });
});

describe('identity: the in-memory store', () => {
    it('keeps the store contract', async () => {
        await identityStoreContract(new InMemoryIdentityStore(), ['u-a', 'u-b']);
    });
    it('removeAllForUser', async () => {
        const store = new InMemoryIdentityStore();
        await store.add({ id: '1', userId: 'a', provider: 'github', subject: '1', createdAt: 1, lastUsedAt: 1 });
        await store.removeAllForUser('a');
        expect(await store.countForUser('a')).toBe(0);
    });
});
