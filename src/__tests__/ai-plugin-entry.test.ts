/** The ai plugin from its entry point: manifest, needsConfiguration, the model's capabilities in the settings, the shared service. */
import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'fs';
import { join, resolve } from 'path';
import * as aiEntry from '../../plugins/ai/plugin';
import { AiService } from '../../plugins/ai/service';
import { scriptedProvider } from '../../plugins/ai/testing/scripted-provider';
import { AI_SERVICE } from '../../plugins/ai/model';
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
            ['alwaysAsk', 'string[]', []],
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
});
