/** The ai plugin from its entry point: manifest, needsConfiguration, the model's capabilities in the settings, the shared service. */
import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import * as aiEntry from '../../plugins/ai/plugin';
import { decideApproval } from '../../plugins/ai/approvals';
import { AiService } from '../../plugins/ai/service';
import { scriptedProvider } from '../../plugins/ai/testing/scripted-provider';
import { AI_SERVICE } from '../../plugins/ai/model';
import { AI_CONSOLE_MODULE, aiConsolePage } from '../../plugins/ai/console-page';
import { AI_PERMISSION_ENTRIES } from '../../plugins/ai/plugin';
import { qdConfigContext } from '@qodalis/server-abstractions';
import { createQdServer, type QdServerOptions, type QdServerResult } from '../create-qd-server';
import { expectedQodalisBlock } from '../../scripts/sync-plugin-config';

const ROOT = resolve(__dirname, '..', '..');
const dirs: string[] = [];
const servers: QdServerResult[] = [];
afterEach(async () => {
    for (const s of servers.splice(0)) {
        await s.restart?.shutdown?.().catch(() => undefined);
        s.copies.stop();
        await s.eventBus.stop();
        await s.cache.stop();
        s.eventSocketManager.dispose();
        s.logSocketManager.dispose();
    }
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function dataDir(): string {
    const base = join(ROOT, 'node_modules', '.cache');
    mkdirSync(base, { recursive: true });
    const dir = mkdtempSync(join(base, 'qd-ai-entry-'));
    dirs.push(dir);
    return dir;
}

async function start(configure: (b: any) => void = () => undefined, options: QdServerOptions = {}): Promise<QdServerResult> {
    const cli = createQdServer({
        dataDir: dataDir(),
        allowAnonymousAdmin: true,
        configure: (b) => {
            b.addConnectionType({ id: 'ai-test', title: 'Test model', kind: 'ai', fields: [] });
            b.addConnection('main', { type: 'ai-test' });
            b.addPlugin(aiEntry);
            configure(b);
        },
        ...options,
    });
    servers.push(cli);
    await cli.serverPlugins.ready();
    return cli;
}

const manifest = () => JSON.parse(readFileSync(join(ROOT, 'plugins', 'ai', 'package.json'), 'utf8'));
const admin = { hasPermission: () => true, via: 'api' } as never;

describe('ai plugin entry: ownership and restart (A6)', () => {
    it('a configured plugin is running (its turns, lease and scan start), declares the event ai:stop (internal) and stops its turns in a shutdown hook', async () => {
        const cli = createQdServer({
            dataDir: dataDir(),
            allowAnonymousAdmin: true,
            configure: (b) => {
                b.addConnectionType({ id: 'ai-test', title: 'Test model', kind: 'ai', fields: [] });
                b.addConnection('main', { type: 'ai-test' });
                b.addPlugin(aiEntry, { connection: 'main', model: 'test-model' });
            },
        });
        servers.push(cli);
        await cli.serverPlugins.ready();
        expect(cli.serverPlugins.states().find((s) => s.name === 'ai')!.status).toBe('loaded');
        const catalog = cli.builder.pluginServices.get<{ find(type: string): { audience?: unknown; source?: string } | undefined }>('events.catalog');
        expect(catalog?.find('ai:stop')).toMatchObject({ audience: 'internal' });
        // The shutdown hook runs the lease's shutdown, the runner's dispose and the store's close without error
        await expect(cli.restart.runHooks()).resolves.toBeUndefined();
    });
});

describe('ai plugin entry', () => {
    it('the package.json block equals what the entry declares: order 66, optional databases and users, provides ai, the settings of the spec', () => {
        const pkg = manifest();
        expect(pkg.qodalis).toEqual(expectedQodalisBlock(pkg.qodalis, aiEntry));
        expect(aiEntry.order).toBe(66);
        expect(aiEntry.plugin).toMatchObject({ id: 'ai', package: '@qodalis/server-plugin-ai', optional: { databases: '*', users: '*' }, provides: ['ai'] });
        expect(pkg.qodalis).toMatchObject({ kind: 'server', plugin: 'ai', order: 66, optional: { databases: '*', users: '*' }, provides: ['ai'] });
        expect(pkg.qodalis.requires).toBeUndefined();
        const entries = pkg.qodalis.config.entries as Array<{ key: string; type: string; default: unknown; required?: boolean; advanced?: boolean }>;
        expect(entries.map((e) => [e.key, e.type, e.default])).toEqual([
            ['connection', 'connection', null],
            ['model', 'string', null],
            ['smallModel', 'string', null],
            ['effort', 'enum', 'medium'],
            ['models', 'json', []],
            ['database', 'connection', null],
            ['instructions', 'string', ''],
            ['tools', 'string[]', []],
            ['exclude', 'string[]', []],
            ['alwaysAsk', 'string[]', ['plugins_install', 'plugins_update']],
            ['shell', 'boolean', false],
            ['maxSteps', 'number', 25],
            ['dailyTokensPerUser', 'number', 2000000],
            ['monthlyTokens', 'number', 0],
            ['retentionDays', 'number', 90],
        ]);
        const byKey = Object.fromEntries(entries.map((e) => [e.key, e]));
        expect(byKey.connection).toMatchObject({ required: true, group: 'Model', connection: { kind: 'ai' } });
        expect(byKey.model).toMatchObject({ required: true, group: 'Model' });
        expect(byKey.database).toMatchObject({ group: 'Storage', connection: { kind: 'sql', optional: true } });
        for (const key of ['models', 'instructions', 'tools', 'exclude', 'alwaysAsk']) expect(byKey[key].advanced).toBe(true);
        expect(pkg.qodalis.config.needsConfiguration).toBe(true);
        expect(pkg.version).toBe(JSON.parse(readFileSync(join(ROOT, 'plugins', 'tasks', 'package.json'), 'utf8')).version);
    });

    it('sets the service ai (an AiService that providers register on) and reports needsConfiguration without a connection or a model', async () => {
        const cli = await start();
        const service = cli.builder.pluginServices.get<AiService>(AI_SERVICE);
        expect(AI_SERVICE).toBe('ai');
        expect(service).toBeInstanceOf(AiService);
        const state = cli.serverPlugins.states().find((s) => s.name === 'ai')!;
        expect(state.status).toBe('needs-configuration');
        expect(JSON.stringify(state)).toMatch(/connection/);
        expect(JSON.stringify(state)).toMatch(/model/);
        const p = scriptedProvider([]);
        service!.registerProvider(p);
        expect(service!.providers.forConnection({ name: 'x', type: 'ai-test', kind: 'ai', settings: {} })).toBe(p);
    });

    it('refuses a model whose capabilities have tools false, naming tools; accepts one with tools; manual models count', async () => {
        const cli = await start();
        const service = cli.builder.pluginServices.get<AiService>(AI_SERVICE)!;
        const manual = [
            { id: 'no-tools', capabilities: { tools: false, parallelTools: false, streaming: true, images: false, files: false, reasoning: false, structuredOutput: false, promptCaching: false, contextWindow: 8000, maxOutput: 1000 }, listed: 'manual' },
            { id: 'fine', capabilities: { tools: true, parallelTools: true, streaming: true, images: false, files: false, reasoning: false, structuredOutput: false, promptCaching: false, contextWindow: 8000, maxOutput: 1000 }, listed: 'manual' },
        ];
        const set = (changes: Record<string, unknown>) => cli.config.update('ai', 'settings', { changes } as never, admin).then(() => undefined);
        await set({ models: manual });
        const refused = await set({ model: 'no-tools' }).then(() => undefined, (e: { status?: number; errors?: Record<string, string> }) => e);
        expect(refused?.status).toBe(400);
        expect(refused?.errors?.model).toMatch(/no-tools.*tools/);
        await expect(set({ smallModel: 'no-tools' })).resolves.toBeUndefined();
        await expect(set({ model: 'fine' })).resolves.toBeUndefined();
        expect(service.providers).toBeDefined();
    });

    const caps = (over: Record<string, unknown> = {}) => ({ tools: true, parallelTools: true, streaming: true, images: false, files: false, reasoning: false, structuredOutput: false, promptCaching: false, contextWindow: 8000, maxOutput: 1000, ...over });
    const setting = (cli: QdServerResult) => (changes: Record<string, unknown>) => cli.config.update('ai', 'settings', { changes } as never, admin).then(() => undefined);
    const failure = (run: Promise<unknown>) => run.then(() => undefined, (e: { status?: number; errors?: Record<string, string> }) => e);

    it('offers effort only for a model that reasons: it is refused for one known to lack reasoning', async () => {
        const cli = await start();
        const set = setting(cli);
        await set({ models: [{ id: 'plain', capabilities: caps(), listed: 'manual' }, { id: 'thinker', capabilities: caps({ reasoning: true }), listed: 'manual' }] });
        await set({ model: 'plain' });
        const refused = await failure(set({ effort: 'high' }));
        expect(refused?.errors?.effort).toMatch(/reasoning/);
        await expect(set({ model: 'thinker', effort: 'high' })).resolves.toBeUndefined();
        await expect(set({ effort: 'low' })).resolves.toBeUndefined();
        await expect(set({ model: 'plain', effort: 'off' })).resolves.toBeUndefined();
        // an unknown model: nothing to say against it
        await expect(set({ model: 'unlisted', effort: 'medium' })).resolves.toBeUndefined();
    });

    it('forgets the cached models when a setting changes', async () => {
        const cli = await start();
        const service = cli.builder.pluginServices.get<AiService>(AI_SERVICE)!;
        const p = scriptedProvider([]);
        let calls = 0;
        const inner = p.models.bind(p);
        p.models = (c) => (calls++, inner(c));
        service.registerProvider(p);
        const connection = { name: 'main', type: 'ai-test', kind: 'ai', settings: {} };
        await service.providers.models(connection, []);
        await service.providers.models(connection, []);
        expect(calls).toBe(1);
        await setting(cli)({ instructions: 'Be brief' });
        await service.providers.models(connection, []);
        expect(calls).toBe(2);
        await setting(cli)({ connection: 'main' });
        await service.providers.models(connection, []);
        expect(calls).toBe(3);
    });

    it('resolves the model list of the connection to refuse a listed model without tools, and accepts an id the provider does not list', async () => {
        const cli = await start();
        const service = cli.builder.pluginServices.get<AiService>(AI_SERVICE)!;
        const p = scriptedProvider([]);
        p.models = async () => [{ id: 'listed-no-tools', capabilities: caps({ tools: false }), listed: 'api' as const }, { id: 'listed-ok', capabilities: caps(), listed: 'api' as const }];
        service.registerProvider(p);
        const set = setting(cli);
        await set({ connection: 'main' });
        // nothing was cached before: the check asks the provider
        const refused = await failure(set({ model: 'listed-no-tools' }));
        expect(refused?.errors?.model).toMatch(/listed-no-tools.*tools/);
        await expect(set({ model: 'listed-ok' })).resolves.toBeUndefined();
        await expect(set({ model: 'brand-new-model' })).resolves.toBeUndefined();
        // a connection whose provider fails is not a reason to refuse
        p.models = async () => {
            throw new Error('down');
        };
        service.providers.invalidate();
        await expect(set({ model: 'whatever' })).resolves.toBeUndefined();
    });
});

const pageVectors = JSON.parse(readFileSync(join(__dirname, 'fixtures', '2026-12-30-ai-assistant-vectors.json'), 'utf8')).consolePage as { title: string; titles: Record<string, string> };

describe('the Console and permissions of the plugin', () => {
    it('declares the Console module ai: group operations, panel and palette widgets, permission ai:use', () => {
        expect(AI_CONSOLE_MODULE).toMatchObject({ id: 'ai', group: 'operations', widgets: ['panel', 'palette'], permission: 'ai:use' });
        expect(AI_CONSOLE_MODULE.title).toBe(pageVectors.title);
        expect(AI_CONSOLE_MODULE.titles).toEqual(pageVectors.titles);
        const dir = mkdtempSync(join(tmpdir(), 'ai-console-'));
        dirs.push(dir);
        writeFileSync(join(dir, 'extension.js'), '// built');
        expect(aiConsolePage(dir)).toMatchObject({ prefix: '/qd/modules/ai', extension: { id: 'ai', group: 'operations', permission: 'ai:use', widgets: ['panel', 'palette'] } });
        expect(aiConsolePage(false)).toBeUndefined();
    });
    it('the permissions ai:use, ai:admin and ai:audit are in the catalog group "AI assistant"', () => {
        expect(AI_PERMISSION_ENTRIES.map((p) => [p.name, p.group])).toEqual([['ai:use', 'AI assistant'], ['ai:admin', 'AI assistant'], ['ai:audit', 'AI assistant']]);
    });
});

describe('the model choices need ai:admin', () => {
    const manual = [{ id: 'fine', capabilities: { tools: true, parallelTools: true, streaming: true, images: false, files: false, reasoning: false, structuredOutput: false, promptCaching: false, contextWindow: 8000, maxOutput: 1000 }, listed: 'manual' }];
    const ask = (cli: QdServerResult, permissions: string[] | undefined) =>
        cli.builder.choices.list('ai.models', { params: {}, caller: qdConfigContext(permissions ? { permissions } : undefined, 'api') }).then((page) => page.items);

    it('answers an empty list to a caller without ai:admin, the models to one with it and to a server without authentication', async () => {
        const cli = await start();
        await cli.config.update('ai', 'settings', { changes: { models: manual } } as never, admin);
        expect((await ask(cli, ['ai:admin'])).map((c) => c.value)).toEqual(['fine']);
        expect(await ask(cli, ['ai:use'])).toEqual([]);
        expect(await ask(cli, ['ai:audit', 'config:read'])).toEqual([]);
        expect((await ask(cli, undefined)).map((c) => c.value)).toEqual(['fine']);
    });
});

describe('the database of the plugin', () => {
    const withDatabase = async (options: Record<string, unknown>, sql = true): Promise<QdServerResult> => {
        const cli = createQdServer({
            dataDir: dataDir(),
            allowAnonymousAdmin: true,
            configure: (b) => {
                b.addConnectionType({ id: 'ai-test', title: 'Test model', kind: 'ai', fields: [] });
                b.addConnection('main', { type: 'ai-test' });
                if (sql) {
                    b.addConnectionType({ id: 'sql-test', title: 'SQL', kind: 'sql', fields: [] });
                    b.addConnection('db', { type: 'sql-test', default: true });
                }
                b.addPlugin(aiEntry, { connection: 'main', model: 'm', ...options });
            },
        });
        servers.push(cli);
        await cli.serverPlugins.ready();
        return cli;
    };
    const state = (cli: QdServerResult) => cli.serverPlugins.states().find((s) => s.name === 'ai')!;

    it('unset, with a default SQL connection but no databases plugin: the plugin loads (memory store)', async () => {
        expect(state(await withDatabase({})).status).toBe('loaded');
    });

    it('a named database without the databases plugin fails the plugin, naming it', async () => {
        const cli = await withDatabase({ database: 'db' });
        expect(state(cli).status).toBe('failed');
        expect(state(cli).error).toMatch(/databases plugin is not loaded/);
    });

    it('no SQL connection at all and nothing named: memory', async () => {
        expect(state(await withDatabase({}, false)).status).toBe('loaded');
    });
});

describe('the default of alwaysAsk', () => {
    it('installing or replacing server code asks even when the conversation granted it', () => {
        const entry = aiEntry.settings.find((e) => e.key === 'alwaysAsk')!;
        const alwaysAsk = entry.default as string[];
        expect(alwaysAsk).toEqual(['plugins_install', 'plugins_update']);
        for (const tool of alwaysAsk) {
            expect(decideApproval({ tool, cls: 'change', alwaysAsk, grants: [tool] }).action).toBe('ask');
        }
    });
});
