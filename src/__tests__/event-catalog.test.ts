/** The event catalog: declarations, GET /events/catalog, the `events` command, permissions, and the README tables. */
import { describe, it, expect } from 'vitest';
import express from 'express';
import request from 'supertest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { createCliServer } from '../create-cli-server';
import { CliEventCatalog, EVENTS_CATALOG_SERVICE } from '../events/cli-event-catalog';
import { CliJobsBuilder } from '@qodalis/cli-server-plugin-jobs';
import { CliAuditBuilder } from '@qodalis/cli-server-plugin-audit';
import { CliAdminBuilder } from '../../plugins/admin/index';
import { CliUsersBuilder } from '../../plugins/users/index';
import { V1, protect, runCommand } from './command-test-helpers';
import type { CliEvent, CliEventDeclaration } from '@qodalis/cli-server-abstractions';

const decl = (type: string, extra: Partial<CliEventDeclaration> = {}): CliEventDeclaration => ({ type, description: `${type} happened`, group: 'Test', ...extra });
const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });
const fakePlugin = (id: string, events: CliEventDeclaration[]) => ({ prefix: `/api/v1/qcli/${id}`, router: express.Router(), cliRoutes: false, installedPlugin: { id, name: id }, events });

describe('CliEventCatalog', () => {
    it('sorts by type and q matches type and description, ignoring case', () => {
        const catalog = new CliEventCatalog();
        catalog.add('core', [decl('zeta:one'), decl('alpha:two', { description: 'Disk is FULL' }), decl('mid:three')]);
        expect(catalog.all().map((e) => e.type)).toEqual(['alpha:two', 'mid:three', 'zeta:one']);
        expect(catalog.search('ZETA').map((e) => e.type)).toEqual(['zeta:one']);
        expect(catalog.search('full').map((e) => e.type)).toEqual(['alpha:two']);
        expect(catalog.find('mid:three')?.source).toBe('core');
    });

    it('a duplicate declaration of one type from two sources throws, naming both', () => {
        const catalog = new CliEventCatalog();
        catalog.add('plugin-a', [decl('x:done')]);
        expect(() => catalog.add('plugin-b', [decl('y:other'), decl('x:done')])).toThrow(/x:done.*plugin-a.*plugin-b/);
        expect(catalog.find('y:other')).toBeUndefined();
        expect(() => catalog.add('plugin-a', [decl('x:done')])).not.toThrow();
    });

    it('a duplicate declaration of one type from two sources throws at mount', () => {
        const cli = createCliServer({ cliRoutes: false });
        cli.mountPlugin(fakePlugin('first', [decl('dup:type')]) as never);
        expect(() => cli.mountPlugin(fakePlugin('second', [decl('dup:type')]) as never)).toThrow(/dup:type.*first.*second/);
    });

    it('a plugin mounted with events is in the catalog service under its id', () => {
        const cli = createCliServer({ cliRoutes: false });
        cli.mountPlugin(fakePlugin('mine', [decl('mine:done')]) as never);
        const catalog = cli.builder.pluginServices.get(EVENTS_CATALOG_SERVICE) as CliEventCatalog;
        expect(catalog.find('mine:done')?.source).toBe('mine');
        expect(catalog.find('command:executed')?.source).toBe('core');
    });
});

describe('GET /events/catalog', () => {
    it('pages and filters by q', async () => {
        const cli = createCliServer({});
        cli.mountPlugin(fakePlugin('mine', [decl('mine:a'), decl('mine:b', { description: 'Needle here', permission: 'mine:read', sample: { n: 1 } }), decl('mine:c')]) as never);
        const all = await request(cli.app).get(`${V1}/events/catalog?size=100`).expect(200);
        const types = all.body.items.map((i: { type: string }) => i.type);
        expect(types).toEqual([...types].sort());
        expect(all.body.total).toBe(types.length);
        const page = await request(cli.app).get(`${V1}/events/catalog?page=2&size=2`).expect(200);
        expect(page.body.items).toHaveLength(2);
        expect(page.body.items[0].type).toBe(types[2]);
        const q = await request(cli.app).get(`${V1}/events/catalog?q=NEEDLE`).expect(200);
        expect(q.body).toEqual({ items: [{ type: 'mine:b', description: 'Needle here', group: 'Test', source: 'mine', permission: 'mine:read', sample: { n: 1 } }], total: 1 });
        await request(cli.app).get(`${V1}/events/catalog?size=500`).expect(400);
    });

    it('catalog needs events:read on a protected server', async () => {
        const cli = createCliServer({});
        const { tokens } = await protect(cli, { reader: ['events:read'], other: ['jobs:read'] });
        await request(cli.app).get(`${V1}/events/catalog`).expect(401);
        await request(cli.app).get(`${V1}/events/catalog`).set(bearer(tokens.other)).expect(403);
        await request(cli.app).get(`${V1}/events/catalog`).set(bearer(tokens.reader)).expect(200);
        await request(cli.app).get(`${V1}/events/catalog`).set(bearer(tokens.root)).expect(200);
    });

    it('the two permissions are in the permission catalog (group Events)', async () => {
        const cli = createCliServer({});
        const names = cli.builder.permissions.all().filter((p) => p.group === 'Events').map((p) => p.name);
        expect(names).toEqual(['events:read', 'events:publish']);
    });
});

describe('events command', () => {
    it('lists the catalog, filters with --q and prints --json', async () => {
        const cli = createCliServer({});
        const table = await runCommand(cli, 'events catalog --q command:exec');
        expect(table.status).toBe(200);
        expect(table.plain).toContain('command:executed');
        expect(table.plain).not.toContain('fs:changed');
        const json = await runCommand(cli, 'events catalog --q fs: --json');
        const parsed = JSON.parse(json.text);
        expect(parsed.items.map((i: { type: string }) => i.type)).toEqual(['fs:changed']);
        expect(parsed.total).toBe(1);
    });

    it('events publish publishes with source core and the catalog entry\'s audience', async () => {
        const cli = createCliServer({});
        cli.mountPlugin(fakePlugin('mine', [decl('mine:secret', { permission: 'mine:read' })]) as never);
        const events: CliEvent[] = [];
        cli.eventBus.subscribe('*', (e) => e.type !== 'command:executed' && void events.push(e));
        expect((await runCommand(cli, `events publish mine:secret --data '{"a":1}'`)).exitCode).toBe(0);
        expect((await runCommand(cli, 'events publish free:thing')).exitCode).toBe(0);
        expect(events[0]).toMatchObject({ type: 'mine:secret', source: 'core', data: { a: 1 }, audience: { permission: 'mine:read' }, hops: 0 });
        expect(events[1]).toMatchObject({ type: 'free:thing', source: 'core', audience: {} });
        expect((await runCommand(cli, 'events publish nonsense')).exitCode).toBe(1);
        expect((await runCommand(cli, `events publish a:b --data '[1]'`)).exitCode).toBe(1);
        expect(events).toHaveLength(2);
    });

    it('events publish needs events:publish', async () => {
        const cli = createCliServer({});
        const { tokens } = await protect(cli, { reader: ['commands:execute', 'events:read'], publisher: ['commands:execute', 'events:publish'] });
        const events: CliEvent[] = [];
        cli.eventBus.subscribe('x:*', (e) => void events.push(e));
        expect((await runCommand(cli, 'events publish x:y', tokens.reader)).status).toBe(403);
        expect(events).toHaveLength(0);
        expect((await runCommand(cli, 'events publish x:y', tokens.publisher)).exitCode).toBe(0);
        expect(events).toHaveLength(1);
        expect((await runCommand(cli, 'events catalog', tokens.reader)).status).toBe(200);
        expect((await runCommand(cli, 'events catalog', tokens.publisher)).status).toBe(403);
    });
});
