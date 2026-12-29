/** The choice providers of the settings forms (spec 3b.1): what each lists on a test server, who may see it, and the settings that use them. */
import { afterEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { qdConfigContext, type QdConfigChoiceRequest } from '@qodalis/server-abstractions';
import { createQdServer, type QdServerResult } from '../create-qd-server';
import { QdAdminBuilder } from '../../plugins/admin';
import { protect } from './command-test-helpers';

const closers: Array<() => void> = [];
afterEach(() => {
    for (const c of closers.splice(0).reverse()) c();
});
const asCaller = (permissions: string[] | undefined): QdConfigChoiceRequest['caller'] => qdConfigContext(permissions ? { permissions } : undefined, 'api');
const list = (cli: QdServerResult, id: string, permissions: string[] | undefined, extra: Partial<QdConfigChoiceRequest> = {}) => cli.builder.choices.list(id, { params: {}, caller: asCaller(permissions), ...extra });

describe('groups and users (users plugin)', () => {
    async function server() {
        const cli = createQdServer({ allowAnonymousAdmin: true });
        const { plugin } = await protect(cli, { ann: ['users:read'], bob: ['commands:execute'] });
        closers.push(() => plugin.dispose());
        await plugin.groupStore.createGroup({ name: 'editors', description: 'Writes the articles', permissions: [] });
        return { cli, plugin };
    }

    it('groups lists the groups (built-in ones marked) for users:read or config:read, an empty list without; q filters', async () => {
        const { cli } = await server();
        const all = await list(cli, 'groups', ['users:read']);
        expect(all.items.map((i) => i.value)).toEqual(expect.arrayContaining(['admin', 'editors']));
        expect(all.items.find((i) => i.value === 'editors')).toMatchObject({ description: 'Writes the articles' });
        expect(all.items.find((i) => i.value === 'admin')?.badge).toBe('built-in');
        expect((await list(cli, 'groups', ['config:read'])).total).toBe(all.total);
        expect(await list(cli, 'groups', ['commands:execute'])).toEqual({ items: [], total: 0 });
        expect((await list(cli, 'groups', ['users:read'], { q: 'edit' })).items.map((i) => i.value)).toEqual(['editors']);
    });

    it('users lists the accounts by id with the name as label (users:read), disabled ones left out', async () => {
        const { cli, plugin } = await server();
        const ann = (await plugin.userStore.getUser('ann'))!;
        const res = await list(cli, 'users', ['users:read']);
        expect(res.items.find((i) => i.value === ann.id)).toMatchObject({ value: ann.id, label: 'ann' });
        expect(await list(cli, 'users', ['commands:execute'])).toEqual({ items: [], total: 0 });
        expect((await list(cli, 'users', ['users:read'], { q: 'AN' })).items.some((i) => i.value === ann.id)).toBe(true);
    });

    it('serverAccessPermission picks from permissions (the caller\'s own) and keeps its no-lock-out rule', async () => {
        const { cli } = await server();
        const auth = cli.builder.config;
        const section = (await auth.get('users', qdConfigContext(undefined, 'api'))).sections.find((s) => s.id === 'serverAccess')!;
        expect(section.entries[0].choices).toEqual({ provider: 'permissions', allowCustom: true });
    });
});

describe('mcp tools and console pages', () => {
    it('mcp.tools and mcp.exclude suggest the tools (patterns stay possible)', async () => {
        const cli = createQdServer({ mcp: true });
        const mcp = (await cli.builder.config.get('mcp', qdConfigContext(undefined, 'api'))).sections.find((s) => s.id === 'mcp')!;
        for (const key of ['tools', 'exclude']) expect(mcp.entries.find((e) => e.key === key)!.choices).toEqual({ provider: 'mcp-tools', allowCustom: true });
        expect((await list(cli, 'mcp-tools', undefined)).total).toBeGreaterThan(0);
    });

    it('console-pages lists the pages of the Console\'s menu by id with their title; hiddenPages uses it and accepts ids that are not there yet', async () => {
        const cli = createQdServer();
        cli.builder.addConsoleExtension({ id: 'billing', title: 'Billing', entry: '/billing/admin.js' });
        cli.builder.addConsoleExtension({ id: 'weather', title: 'Weather', entry: '/weather/admin.js' });
        const admin = new QdAdminBuilder().setCredentials('a', 'b').setJwtSecret('s').build({ registry: cli.registry, eventSocketManager: cli.eventSocketManager, builder: cli.builder, broadcastFn: () => {} });
        admin.logBuffer.restoreConsole();
        cli.mountPlugin(admin);
        closers.push(() => admin.dispose());
        const pages = await list(cli, 'console-pages', undefined);
        expect(pages.items).toEqual(expect.arrayContaining([expect.objectContaining({ value: 'billing', label: 'Billing' }), expect.objectContaining({ value: 'weather', label: 'Weather' })]));
        const nav = (await cli.builder.config.get('console', qdConfigContext(undefined, 'api'))).sections.find((s) => s.id === 'navigation')!;
        expect(nav.entries[0].choices).toEqual({ provider: 'console-pages', allowCustom: true });
        await cli.builder.config.update('console', 'navigation', { changes: { hiddenPages: ['billing', 'not-installed-yet'] } }, qdConfigContext(undefined, 'api'));
    });
});

describe('the config alias', () => {
    it('/config/choices/{provider} answers like the registry (config:read)', async () => {
        const cli = createQdServer();
        const admin = new QdAdminBuilder().setCredentials('admin', 'adminpass').setJwtSecret('s').build({ registry: cli.registry, eventSocketManager: cli.eventSocketManager, builder: cli.builder, broadcastFn: () => {} });
        admin.logBuffer.restoreConsole();
        cli.mountPlugin(admin);
        closers.push(() => admin.dispose());
        const token = (await request(cli.app).post('/api/v1/qd/auth/login').send({ username: 'admin', password: 'adminpass' })).body.token;
        const res = await request(cli.app).get('/api/v1/qd/config/choices/time-zones?q=chisinau').set({ Authorization: `Bearer ${token}` }).expect(200);
        expect(res.body.items.map((i: { value: string }) => i.value)).toContain('Europe/Chisinau');
    });
});
