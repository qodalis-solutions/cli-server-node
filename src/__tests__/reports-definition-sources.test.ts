/**
 * Report definition sources (contract 2026-12-20-report-definition-sources-design.md, section 8): every built-in source in
 * `code` and `seed` mode, reload (add, change, remove), conflicts, faults at startup and on reload, the API fields and routes,
 * the terminal commands, the MCP tool, the settings and the url source's address checks.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import request from 'supertest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { definitionUrl, type IReportDefinitionSource, type TextFetcher, checkUrl, fetchPublicText, isPrivateAddress, resolvePublicAddress } from '../../plugins/reports/index';
import * as reportsEntry from '../../plugins/reports/plugin';
import { createCliServer, type CliServerResult } from '../create-cli-server';
import { runCommand } from './command-test-helpers';
import { ADMIN, startReports, type Harness, type HarnessOptions } from './reports/reports-test-helpers';

const def = (id: string, extra: Record<string, unknown> = {}) => ({ id, title: `Report ${id}`, parameters: [], datasets: [{ id: 'd', source: { provider: 'code', source: 'x' } }], blocks: [], ...extra });

const harnesses: Harness[] = [];
const dirs: string[] = [];
const servers: CliServerResult[] = [];
afterEach(async () => {
    while (harnesses.length) await harnesses.pop()!.dispose();
    for (const s of servers.splice(0)) {
        s.eventSocketManager.dispose();
        s.logSocketManager.dispose();
    }
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
    vi.useRealTimers();
});

function tmp(): string {
    const d = mkdtempSync(join(tmpdir(), 'qcli-defsrc-'));
    dirs.push(d);
    return d;
}
const write = (dir: string, file: string, value: unknown) => {
    const path = join(dir, file);
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value));
};

async function start(configure: (b: any, h: { dir: string }) => void, options: HarnessOptions & { kind?: 'memory' | 'sqlite' } = {}) {
    const h = await startReports(options.kind ?? 'memory', { ...options, configure: (b, env) => {
            b.addDataSource('x', async () => ({ columns: [], rows: [] }));
            configure(b, env);
        } });
    harnesses.push(h);
    const api = (method: 'get' | 'post' | 'put' | 'delete', path: string, body?: object) => {
        const r = request(h.cli.app)[method](`${ADMIN}${path}`);
        return body ? r.send(body) : r;
    };
    const ids = async (query = '') => ((await api('get', `/?size=100${query}`)).body.items as Array<{ id: string }>).map((i) => i.id).sort();
    const sources = async () => (await api('get', '/definition-sources')).body as Array<Record<string, any>>;
    const events: Array<{ type: string; data: any }> = [];
    h.cli.eventBus.subscribe('reports:source-error', (e: any) => void events.push({ type: e.type, data: e.data }));
    return { h, api, ids, sources, events };
}

describe('configuration source', () => {
    it('code mode: reports from an object by key, a list and the export wrappers are read-only, with origin source and key', async () => {
        const { api, ids, sources } = await start((b) => b.definitionsFromConfig({ sales: def('sales'), costs: def('costs') }));
        expect(await ids()).toEqual(['costs', 'sales']);
        const got = (await api('get', '/sales')).body;
        expect(got).toMatchObject({ id: 'sales', origin: 'code', originSource: 'configuration', originDetail: 'configuration:sales' });
        expect((await api('put', '/sales', { ...got, title: 'x' })).body).toMatchObject({ code: 'code_report' });
        expect((await api('delete', '/sales')).status).toBe(409);
        expect((await sources()).find((s) => s.id === 'configuration')).toMatchObject({ kind: 'configuration', mode: 'code', reports: 2 });
        // Duplicate makes an editable UI copy without the origin
        const copy = await api('post', '/sales/duplicate', {});
        expect(copy.body, JSON.stringify(copy.body)).toMatchObject({ origin: 'ui' });
        expect(copy.body.originSource).toBeUndefined();
    });

    it('accepts a list, { definitions } and one definition', async () => {
        const a = await start((b) => b.definitionsFromConfig([def('a'), def('b')], { id: 'list' }).definitionsFromConfig({ definitions: [def('c')] }, { id: 'wrapped' }).definitionsFromConfig(def('d'), { id: 'single' }));
        expect(await a.ids()).toEqual(['a', 'b', 'c', 'd']);
        expect((await a.api('get', '/c')).body.originDetail).toBe('configuration:definitions[0]');
    });

    it('a function is read again on reload: add, change and remove', async () => {
        let current: unknown = [def('a'), def('b')];
        const { api, ids } = await start((b) => b.definitionsFromConfig(() => current));
        expect(await ids()).toEqual(['a', 'b']);
        current = [def('a', { title: 'Changed' }), def('c')];
        expect((await api('post', '/definition-sources/configuration/reload')).body).toMatchObject({ id: 'configuration', reports: 2 });
        expect(await ids()).toEqual(['a', 'c']);
        expect((await api('get', '/a')).body.title).toBe('Changed');
        expect((await api('get', '/b')).status).toBe(404);
    });

    it('seed mode: imports new ids once as UI reports (origin source kept), never touches an existing id, and does not re-create a deleted one', async () => {
        let current: unknown = [def('a'), def('b')];
        const { api, ids, sources } = await start((b) => b.definitionsFromConfig(() => current, { mode: 'seed' }));
        const a = (await api('get', '/a')).body;
        expect(a).toMatchObject({ origin: 'ui', originSource: 'configuration', originDetail: 'configuration:[0]', version: 1 });
        // editable
        const put = await api('put', '/a', { ...a, title: 'Mine' });
        expect(put.status, JSON.stringify(put.body)).toBe(200);
        current = [def('a', { title: 'From source' }), def('b'), def('c')];
        await api('post', '/definition-sources/configuration/reload');
        expect((await api('get', '/a')).body.title).toBe('Mine');
        expect(await ids()).toEqual(['a', 'b', 'c']);
        // deleted: not created again
        expect((await api('delete', '/b')).status).toBe(204);
        await api('post', '/definition-sources/configuration/reload');
        expect(await ids()).toEqual(['a', 'c']);
        expect((await sources()).find((s) => s.id === 'configuration')).toMatchObject({ mode: 'seed', reports: 3 });
        // the origin= filter takes a source id
        expect(await ids('&origin=configuration')).toEqual(['a', 'c']);
        expect(await ids('&origin=ui')).toEqual(['a', 'c']);
        expect(await ids('&origin=code')).toEqual([]);
    });

    it('seeded ids survive a restart with a database store (state directory)', async () => {
        const state = tmp();
        const first = await start((b) => b.stateDir(state).definitionsFromConfig([def('a')], { mode: 'seed' }), { kind: 'sqlite' });
        expect(await first.ids()).toEqual(['a']);
        await first.api('delete', '/a');
        // a second service on the same state directory and an empty store: the id is remembered as seeded
        const second = await start((b) => b.stateDir(state).definitionsFromConfig([def('a')], { mode: 'seed' }), { kind: 'sqlite' });
        expect(await second.ids()).toEqual([]);
    });
});

describe('files source', () => {
    it('code mode: globs, relative detail, add / change / remove through reload, and the source list', async () => {
        const dir = tmp();
        write(dir, 'defs/a.json', def('a'));
        write(dir, 'defs/b.json', [def('b'), def('c')]);
        write(dir, 'defs/readme.txt', 'ignored');
        write(dir, 'defs/deep/d.json', def('d'));
        const { api, ids, sources } = await start((b) => b.addDefinitionFiles(['defs/*.json'], { baseDir: dir }));
        expect(await ids()).toEqual(['a', 'b', 'c']);
        expect((await api('get', '/b')).body).toMatchObject({ origin: 'code', originSource: 'files', originDetail: 'defs/b.json' });
        expect((await sources()).find((s) => s.id === 'files')).toMatchObject({ kind: 'files', title: 'files', mode: 'code', reports: 3 });
        const before = (await sources()).find((s) => s.id === 'files')!.lastLoadedAt;
        expect(before).toBeTruthy();

        write(dir, 'defs/e.json', def('e')); // added
        write(dir, 'defs/a.json', def('a', { title: 'Changed' })); // changed
        rmSync(join(dir, 'defs/b.json')); // removed (b and c)
        expect((await api('post', '/definition-sources/files/reload')).status).toBe(200);
        expect(await ids()).toEqual(['a', 'e']);
        expect((await api('get', '/a')).body.title).toBe('Changed');

        // a recursive pattern
        const rec = await start((b) => b.addDefinitionFiles('defs/**/*.json', { baseDir: dir }));
        expect(await rec.ids()).toEqual(['a', 'd', 'e']);
        expect((await rec.api('get', '/d')).body.originDetail).toBe('defs/deep/d.json');
    });

    it('seed mode', async () => {
        const dir = tmp();
        write(dir, 'a.json', def('a'));
        const { api, ids } = await start((b) => b.addDefinitionFiles(['*.json'], { baseDir: dir, mode: 'seed' }));
        expect((await api('get', '/a')).body).toMatchObject({ origin: 'ui', originSource: 'files', originDetail: 'a.json' });
        write(dir, 'b.json', def('b'));
        await api('post', '/definition-sources/files/reload');
        expect(await ids()).toEqual(['a', 'b']);
    });

    it('a literal path that does not exist is a startup error naming the source and the path', async () => {
        const dir = tmp();
        await expect(start((b) => b.addDefinitionFiles(['nope.json'], { baseDir: dir }))).rejects.toThrow('Reports: source files: nope.json: file not found');
    });

    it('watching: a changed file reloads the source after the debounce', async () => {
        const dir = tmp();
        write(dir, 'a.json', def('a'));
        const { ids } = await start((b) => b.watchDebounce(40).addDefinitionFiles(['*.json'], { baseDir: dir }));
        expect(await ids()).toEqual(['a']);
        write(dir, 'b.json', def('b'));
        await vi.waitFor(async () => expect(await ids()).toEqual(['a', 'b']), { timeout: 4000, interval: 50 });
    });
});

describe('directory source', () => {
    it('code mode reads every *.json (recursive on request); seed mode imports them', async () => {
        const dir = tmp();
        write(dir, 'drop/a.json', def('a'));
        write(dir, 'drop/sub/b.json', def('b'));
        write(dir, 'drop/skip.yaml', 'x');
        const flat = await start((b) => b.addDefinitionDirectory('drop', { baseDir: dir }));
        expect(await flat.ids()).toEqual(['a']);
        expect((await flat.api('get', '/a')).body).toMatchObject({ originSource: 'directory', originDetail: 'a.json' });
        const deep = await start((b) => b.addDefinitionDirectory('drop', { baseDir: dir, recursive: true }));
        expect(await deep.ids()).toEqual(['a', 'b']);
        expect((await deep.api('get', '/b')).body.originDetail).toBe('sub/b.json');
        const seeded = await start((b) => b.addDefinitionDirectory('drop', { baseDir: dir, recursive: true, mode: 'seed' }));
        expect((await seeded.api('get', '/b')).body.origin).toBe('ui');
    });

    it('a missing directory is a startup error', async () => {
        await expect(start((b) => b.addDefinitionDirectory('missing', { baseDir: tmp() }))).rejects.toThrow('Reports: source directory: missing: directory not found');
    });
});

describe('package source', () => {
    it('reads the reports/ folder of an installed package and of a directory', async () => {
        const root = tmp();
        write(root, 'node_modules/acme-reports/package.json', { name: 'acme-reports', version: '1.0.0' });
        write(root, 'node_modules/acme-reports/reports/a.json', def('a'));
        write(root, 'other/reports/b.json', def('b'));
        const { api, ids, sources } = await start((b) => b.addPackageDefinitions('acme-reports', { resolveFrom: root }).addPackageDefinitions(join(root, 'other')));
        expect(await ids()).toEqual(['a', 'b']);
        expect((await api('get', '/a')).body).toMatchObject({ origin: 'code', originSource: 'embedded.acme-reports', originDetail: 'a.json' });
        expect((await sources()).map((s) => s.id)).toEqual(['code', 'plugins', 'embedded.acme-reports', 'embedded.other']);
        const seeded = await start((b) => b.addPackageDefinitions('acme-reports', { resolveFrom: root, mode: 'seed' }));
        expect((await seeded.api('get', '/a')).body.origin).toBe('ui');
    });

    it('a package that is not installed fails the start', async () => {
        await expect(start((b) => b.addPackageDefinitions('no-such-package-xyz', { resolveFrom: tmp() }))).rejects.toThrow('Reports: source embedded.no-such-package-xyz: no-such-package-xyz: the package is not installed');
    });
});

describe('url source', () => {
    const answer = (body: unknown, status = 200): TextFetcher => async () => ({ status, body: typeof body === 'string' ? body : JSON.stringify(body) });

    it('code and seed mode; a refresh through reload; headers are sent; the query is not in the detail', async () => {
        let body: unknown = [def('a')];
        const seen: Array<{ url: string; headers: Record<string, string> }> = [];
        const fetcher: TextFetcher = async (url, init) => {
            seen.push({ url: url.toString(), headers: init.headers });
            return { status: 200, body: JSON.stringify(body) };
        };
        const { api, ids } = await start((b) => b.addDefinitionUrl('https://reports.example.com/defs.json?key=secret', { fetcher, headers: { Authorization: 'Bearer t' } }));
        expect(seen[0].headers).toMatchObject({ Authorization: 'Bearer t', accept: 'application/json' });
        expect((await api('get', '/a')).body).toMatchObject({ origin: 'code', originSource: 'url.reports.example.com', originDetail: 'https://reports.example.com/defs.json' });
        body = [def('a', { title: 'v2' }), def('b')];
        await api('post', '/definition-sources/url.reports.example.com/reload');
        expect(await ids()).toEqual(['a', 'b']);
        expect((await api('get', '/a')).body.title).toBe('v2');

        const seeded = await start((b) => b.addDefinitionUrl('https://reports.example.com/defs.json', { fetcher: answer([def('s')]), mode: 'seed' }));
        expect((await seeded.api('get', '/s')).body).toMatchObject({ origin: 'ui', originSource: 'url.reports.example.com' });
    });

    it('refreshes on its timer (refreshMinutes)', async () => {
        vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] });
        let body: unknown = [def('a')];
        const h = await startReports('memory', { configure: (b) => b.addDefinitionUrl('https://reports.example.com/d.json', { refreshMinutes: 2, fetcher: async () => ({ status: 200, body: JSON.stringify(body) }) }) });
        harnesses.push(h);
        body = [def('a'), def('b')];
        await vi.advanceTimersByTimeAsync(2 * 60_000 + 600);
        const list = await h.plugin.service.listReports({ size: 100 }, { signedIn: false, can: () => true, explorer: {} });
        expect(list.items.map((i) => i.id).sort()).toEqual(['a', 'b']);
    });

    it('an unreachable URL at startup does not stop the server (failOnError defaults to false) and shows the error; failOnError: true stops it', async () => {
        const down: TextFetcher = async () => {
            throw new Error('connect ECONNREFUSED');
        };
        const { sources, ids, h } = await start((b) => b.addDefinitionUrl('https://down.example.com/d.json', { fetcher: down }));
        expect(await ids()).toEqual([]);
        expect((await sources()).find((s) => s.id === 'url.down.example.com')!.error).toBe('Reports: source url.down.example.com: https://down.example.com/d.json: connect ECONNREFUSED');
        expect((await h.cli.attention.collectAsync(true)).items.map((i) => i.id)).toContain('reports.source:url.down.example.com');
        await expect(start((b) => b.addDefinitionUrl('https://down.example.com/d.json', { fetcher: down, failOnError: true }))).rejects.toThrow('connect ECONNREFUSED');
    });

    it('keeps the last good copy in the state directory and uses it when the URL is unreachable at startup', async () => {
        const state = tmp();
        const first = await start((b) => b.stateDir(state).addDefinitionUrl('https://reports.example.com/d.json', { fetcher: answer([def('cached')]) }));
        expect(await first.ids()).toEqual(['cached']);
        const down: TextFetcher = async () => {
            throw new Error('offline');
        };
        const second = await start((b) => b.stateDir(state).addDefinitionUrl('https://reports.example.com/d.json', { fetcher: down }));
        expect(await second.ids()).toEqual(['cached']);
        expect((await second.sources()).find((s) => s.id === 'url.reports.example.com')!.error).toBeUndefined();
    });

    it('a non-2xx answer, a redirect and an invalid body are faults', async () => {
        const run = (fetcher: TextFetcher) => definitionUrl('https://reports.example.com/d.json', { fetcher }).load({ logger: { warn: () => undefined } });
        await expect(run(answer('', 404))).rejects.toThrow('answered 404');
        await expect(run(answer('', 302))).rejects.toThrow('redirects');
        await expect(run(answer('not json'))).rejects.toThrow('is not valid JSON');
        await expect(run(answer({ id: 'a' }))).rejects.toThrow('title: is required');
    });

    it('address checks: https only, no local or private host name or address, every resolved address checked', async () => {
        expect(() => checkUrl('http://example.com/x')).toThrow('https');
        expect(() => checkUrl('not a url')).toThrow('not a URL');
        for (const bad of ['https://localhost/x', 'https://app.local/x', 'https://db.internal/x', 'https://127.0.0.1/x', 'https://10.1.2.3/x', 'https://192.168.1.5/x', 'https://172.20.0.1/x', 'https://169.254.169.254/x', 'https://100.64.0.1/x', 'https://[::1]/x', 'https://[fd00::1]/x', 'https://[fe80::1]/x', 'https://[::ffff:127.0.0.1]/x']) {
            expect(() => checkUrl(bad), bad).toThrow('local or private');
        }
        expect(() => checkUrl('https://example.com/x')).not.toThrow();
        expect(isPrivateAddress('8.8.8.8')).toBe(false);
        expect(isPrivateAddress('2606:4700::1111')).toBe(false);
        expect(isPrivateAddress('172.32.0.1')).toBe(false);
        // a public name that resolves to a private address, in any of its answers
        const lookup = async () => [{ address: '93.184.216.34', family: 4 }, { address: '10.0.0.7', family: 4 }];
        await expect(resolvePublicAddress(new URL('https://rebind.example.com/x'), lookup)).rejects.toThrow('local or private');
        await expect(resolvePublicAddress(new URL('https://ok.example.com/x'), async () => [{ address: '93.184.216.34', family: 4 }])).resolves.toMatchObject({ address: '93.184.216.34' });
        // the default fetcher never reaches the network for a private literal
        await expect(fetchPublicText('https://127.0.0.1/x')).rejects.toThrow('local or private');
        const custom: TextFetcher = async () => ({ status: 200, body: 'x'.repeat(1_000_001) });
        await expect(fetchPublicText('https://example.com/x', { fetcher: custom })).rejects.toThrow('1 MB');
        // `reports import --url` shares the checks
        const h = await startReports('memory');
        harnesses.push(h);
        expect((await runCommand(h.cli, 'reports import --url https://10.0.0.1/r.json')).plain).toMatch(/local or private/);
    });
});

describe('custom sources', () => {
    const source = (id: string, load: () => unknown, extra: Partial<IReportDefinitionSource> = {}): IReportDefinitionSource => ({ id, load: async () => load() as never, ...extra });

    it('through the builder; title in the list; its own watch signal reloads it; mode seed', async () => {
        let current: unknown[] = [def('a')];
        let signal: () => void = () => undefined;
        const { ids, sources } = await start((b) => b.watchDebounce(10).addDefinitionSource(source('crm', () => current, { title: 'CRM', watch: (cb) => ((signal = cb), () => undefined) })));
        expect((await sources()).find((s) => s.id === 'crm')).toMatchObject({ title: 'CRM', kind: 'custom', mode: 'code', reports: 1 });
        current = [def('a'), def('b')];
        signal();
        await vi.waitFor(async () => expect(await ids()).toEqual(['a', 'b']), { timeout: 3000, interval: 20 });
    });

    it('through the plugin option definitionSources and the shared service reports.definitionSources:<id>', async () => {
        const dir = tmp();
        const cli = createCliServer({
            dataDir: dir,
            allowAnonymousAdmin: true,
            configure: (b: any) => {
                b.addPlugin(
                    { plugin: { id: 'extra', package: 'x', title: 'Extra' }, order: 10, createPlugin: async (ctx: any) => (ctx.provide('reports.definitionSources:shared', source('shared', () => [def('s1')])), { }) } as never,
                );
                b.addPlugin(reportsEntry, { definitionSources: [source('opt', () => [def('o1')])] });
            },
        });
        servers.push(cli);
        await cli.serverPlugins.ready();
        const list = (await request(cli.app).get(`${ADMIN}?size=100`)).body.items.map((i: any) => `${i.id}:${i.originSource}`).sort();
        expect(list).toEqual(['o1:opt', 's1:shared']);
    });

    it('rejects a bad id and a taken id', async () => {
        await expect(start((b) => b.addDefinitionSource(source('Bad Id', () => [])))).rejects.toThrow('matching');
        await expect(start((b) => b.addDefinitionSource(source('x', () => [])).addDefinitionSource(source('x', () => [])))).rejects.toThrow('already taken');
        await expect(start((b) => b.addDefinitionSource(source('code', () => [])))).rejects.toThrow('already taken');
    });

    it('a load that throws fails the start with the source id; failOnError false goes on without its reports', async () => {
        await expect(start((b) => b.addDefinitionSource(source('boom', () => { throw new Error('store is down'); })))).rejects.toThrow('Reports: source boom: store is down');
        const { sources, ids } = await start((b) => b.addDefinitionSource(source('boom', () => { throw new Error('store is down'); }, { failOnError: false })).addReport(def('kept')));
        expect(await ids()).toEqual(['kept']);
        expect((await sources()).find((s) => s.id === 'boom')!.error).toBe('Reports: source boom: store is down');
    });
});

describe('conflicts', () => {
    it('two code sources with the same id, or a source and addReport: startup error naming both origins', async () => {
        const dir = tmp();
        write(dir, 'a.json', def('dup'));
        write(dir, 'b.json', def('dup'));
        await expect(start((b) => b.addDefinitionFiles('a.json', { baseDir: dir, id: 'one' }).addDefinitionFiles('b.json', { baseDir: dir, id: 'two' }))).rejects.toThrow('Reports: source two: b.json: id: the id "dup" is also defined by source one (a.json)');
        await expect(start((b) => b.addReport(def('dup')).addDefinitionFiles('a.json', { baseDir: dir }))).rejects.toThrow('Reports: source files: a.json: id: the id "dup" is also defined by code');
        await expect(start((b) => b.addDefinitionFiles('a.json', { baseDir: dir, id: 'one' }).addDefinitionFiles('b.json', { baseDir: dir, id: 'two' }))).rejects.toThrow(/dup/);
    });

    it('the same id twice in one source names the files', async () => {
        const dir = tmp();
        write(dir, 'a.json', def('dup'));
        write(dir, 'b.json', def('dup'));
        await expect(start((b) => b.addDefinitionFiles('*.json', { baseDir: dir }))).rejects.toThrow('Reports: source files: b.json: id: duplicate id "dup" (also in a.json)');
    });

    it('on a reload the new duplicate is refused: the previous set stays, an attention item and an event say why', async () => {
        const dir = tmp();
        write(dir, 'a.json', def('a'));
        write(dir, 'x.json', def('x'));
        const { h, api, ids, sources, events } = await start((b) => b.addDefinitionFiles('a.json', { baseDir: dir, id: 'one' }).addDefinitionFiles('x.json', { baseDir: dir, id: 'two' }));
        write(dir, 'x.json', def('a')); // now two would own "a"
        const res = await api('post', '/definition-sources/two/reload');
        expect(res.status).toBe(422);
        expect(res.body).toMatchObject({ code: 'source_error', source: 'two' });
        expect(res.body.error).toContain('the id "a" is also defined by source one');
        expect(await ids()).toEqual(['a', 'x']);
        expect((await api('get', '/x')).body.originSource).toBe('two');
        expect((await sources()).find((s) => s.id === 'two')!.error).toContain('also defined');
        const attention = (await h.cli.attention.collectAsync(true)).items.find((i) => i.id === 'reports.source:two')!;
        expect(attention).toMatchObject({ level: 'error', source: 'reports.source' });
        expect(attention.detail).toContain('also defined by source one');
        expect(events).toHaveLength(1);
        expect(events[0].data).toMatchObject({ source: 'two' });
        // the same error again: logged and published once
        await api('post', '/definition-sources/two/reload');
        expect(events).toHaveLength(1);
        // fixed: the next good load clears the item
        write(dir, 'x.json', def('x', { title: 'fixed' }));
        expect((await api('post', '/definition-sources/two/reload')).status).toBe(200);
        expect((await h.cli.attention.collectAsync(true)).items.map((i) => i.id)).not.toContain('reports.source:two');
        expect((await sources()).find((s) => s.id === 'two')!.error).toBeUndefined();
    });

    it('a seed id that exists as a code report is skipped with a warning', async () => {
        const warnings: string[] = [];
        const { api, ids } = await start((b) => b.setLogger({ warn: (m: string) => void warnings.push(m) }).addReport(def('a', { title: 'Code' })).definitionsFromConfig([def('a', { title: 'Seed' }), def('b')], { mode: 'seed' }));
        expect(await ids()).toEqual(['a', 'b']);
        expect((await api('get', '/a')).body).toMatchObject({ origin: 'code', title: 'Code' });
        expect(warnings.some((w) => w.includes('"a" is skipped'))).toBe(true);
    });
});

describe('faults', () => {
    it('an invalid definition at startup names the source, the file and the path', async () => {
        const dir = tmp();
        write(dir, 'bad.json', def('bad', { parameters: [{ key: '1x', label: 'x', type: 'string' }] }));
        await expect(start((b) => b.addDefinitionFiles('bad.json', { baseDir: dir }))).rejects.toThrow('Reports: source files: bad.json: parameters[0].key: the key must match');
        write(dir, 'notjson.json', '{ nope');
        await expect(start((b) => b.addDefinitionFiles('notjson.json', { baseDir: dir }))).rejects.toThrow('Reports: source files: notjson.json: is not valid JSON');
        write(dir, 'notdef.json', { hello: 'world' });
        await expect(start((b) => b.addDefinitionFiles('notdef.json', { baseDir: dir }))).rejects.toThrow('Reports: source files: notdef.json: id: is required');
    });

    it('failOnError false: the server starts without that source\'s reports and reports the fault', async () => {
        const dir = tmp();
        write(dir, 'bad.json', '{ nope');
        const { ids, sources, h } = await start((b) => b.addReport(def('kept')).addDefinitionFiles('bad.json', { baseDir: dir, failOnError: false }));
        expect(await ids()).toEqual(['kept']);
        expect((await sources()).find((s) => s.id === 'files')!.error).toContain('is not valid JSON');
        expect((await h.cli.attention.collectAsync(true)).items.map((i) => i.id)).toContain('reports.source:files');
    });

    it('an invalid file on reload keeps the previous reports, raises an attention item and an event, and clears when fixed', async () => {
        const dir = tmp();
        write(dir, 'a.json', def('a'));
        const { h, api, ids, events } = await start((b) => b.addDefinitionFiles('*.json', { baseDir: dir }));
        write(dir, 'b.json', def('b', { parameters: [{ key: '1x', label: 'x', type: 'string' }] }));
        const res = await api('post', '/definition-sources/files/reload');
        expect(res.status).toBe(422);
        expect(res.body.error).toBe('Reports: source files: b.json: parameters[0].key: the key must match ^[a-zA-Z][a-zA-Z0-9_]{0,63}$');
        expect(await ids()).toEqual(['a']);
        const item = (await h.cli.attention.collectAsync(true)).items.find((i) => i.id === 'reports.source:files')!;
        expect(item.detail).toContain('b.json');
        expect(events.map((e) => e.type)).toEqual(['reports:source-error']);
        write(dir, 'b.json', def('b'));
        await api('post', '/definition-sources/files/reload');
        expect(await ids()).toEqual(['a', 'b']);
        expect((await h.cli.attention.collectAsync(true)).items.find((i) => i.id === 'reports.source:files')).toBeUndefined();
    });
});

describe('API, terminal and MCP', () => {
    it('lists code and plugins as sources, refuses to reload them, 404 for an unknown id, and needs reports:admin', async () => {
        const { h, api, sources } = await start((b) => b.addReport(def('c1')).onStart((r: any) => r.add(def('p1'))).definitionsFromConfig([def('x')]));
        const list = await sources();
        expect(list.map((s) => [s.id, s.kind, s.reports])).toEqual([['code', 'code', 1], ['plugins', 'plugins', 1], ['configuration', 'configuration', 1]]);
        expect((await api('get', '/c1')).body.originSource).toBe('code');
        expect((await api('get', '/p1')).body.originSource).toBe('plugins');
        expect((await api('get', '/definition-sources/../c1')).status).toBeLessThan(500);
        expect((await api('post', '/definition-sources/code/reload')).body).toMatchObject({ code: 'not_reloadable' });
        expect((await api('post', '/definition-sources/nope/reload')).status).toBe(404);
        const nobody = { signedIn: true, can: (p: string) => p === 'reports:read', explorer: {} };
        expect(() => h.plugin.service.listDefinitionSources(nobody)).toThrow(/reports:admin/);
        await expect(h.plugin.service.reloadDefinitionSource('configuration', nobody)).rejects.toThrow(/reports:admin/);
        // 'definition-sources' cannot be a report id
        expect((await api('post', '/', def('definition-sources'))).body).toMatchObject({ code: 'invalid_definition', path: 'id' });
        expect((await api('post', '/', def('runs'))).body).toMatchObject({ code: 'invalid_definition', path: 'id' });
    });

    it('items and GET /{id} carry originTitle (the source title, or its id), also for a reader without reports:admin', async () => {
        const dir = tmp();
        write(dir, 'a.json', def('a'));
        const { h, api } = await start((b) => b.addReport(def('c1')).onStart((r: any) => r.add(def('p1'))).addDefinitionFiles('*.json', { baseDir: dir, title: 'Team files' }).addDefinitionSource({ id: 'crm', load: async () => [def('k')] }).definitionsFromConfig([def('s')], { id: 'seeded', title: 'Seeds', mode: 'seed' }));
        const items = (await api('get', '/?size=100')).body.items as any[];
        const title = (id: string) => items.find((i) => i.id === id).originTitle;
        expect([title('c1'), title('p1'), title('a'), title('k'), title('s')]).toEqual(['code', 'plugins', 'Team files', 'crm', 'Seeds']);
        expect((await api('get', '/a')).body).toMatchObject({ originSource: 'files', originTitle: 'Team files' });
        expect((await api('get', '/s')).body).toMatchObject({ origin: 'ui', originSource: 'seeded', originTitle: 'Seeds' });
        expect((await api('get', '/s/definition')).body.originTitle).toBeUndefined();
        const reader = { signedIn: true, can: (p: string) => p === 'reports:read', explorer: {} };
        expect((await h.plugin.service.listReports({ size: 100 }, reader)).items.find((i) => i.id === 'a')).toMatchObject({ originTitle: 'Team files' });
    });

    it('terminal: reports origins and reports origins reload <id>', async () => {
        const dir = tmp();
        write(dir, 'a.json', def('a'));
        const { h } = await start((b) => b.addDefinitionFiles('*.json', { baseDir: dir }));
        const listed = (await runCommand(h.cli, 'reports origins')).plain;
        expect(listed).toContain('files');
        expect(listed).toContain('plugins');
        write(dir, 'b.json', def('b'));
        expect((await runCommand(h.cli, 'reports origins reload files')).plain).toContain('Reloaded files: 2 report(s).');
        write(dir, 'c.json', '{ bad');
        expect((await runCommand(h.cli, 'reports origins reload files')).plain).toContain('c.json: is not valid JSON');
        expect((await runCommand(h.cli, 'reports origins reload nope')).plain).toMatch(/does not exist/);
        const json = JSON.parse((await runCommand(h.cli, 'reports origins --json')).plain);
        expect(json.find((s: any) => s.id === 'files')).toMatchObject({ reports: 2, error: expect.stringContaining('c.json') });
    });

    it('MCP: reports_origins is a read-only tool for reports:admin', async () => {
        const { h } = await start((b) => b.definitionsFromConfig([def('x')]));
        const tool = h.plugin.mcpProviders[0].getTools().find((t) => t.name === 'reports_origins')!;
        expect(tool).toMatchObject({ requiredPermissions: ['reports:admin'], annotations: { readOnlyHint: true } });
        const result = await tool.call({}, {});
        expect(result.isError).toBe(false);
        expect((result.structured as any).sources.map((s: any) => s.id)).toEqual(['code', 'plugins', 'configuration']);
        expect(result.text).toContain('configuration (configuration, code): 1 report(s)');
    });

    it('an exported definition and a duplicate carry no origin', async () => {
        const { api } = await start((b) => b.definitionsFromConfig([def('x')], { mode: 'seed' }));
        expect((await api('get', '/x/definition')).body.originSource).toBeUndefined();
        expect((await api('get', '/x')).body.originSource).toBe('configuration');
    });
});

describe('settings (plugin entry)', () => {
    async function server(options: Record<string, unknown> = {}): Promise<{ cli: CliServerResult; dir: string }> {
        const dir = tmp();
        const cli = createCliServer({ dataDir: dir, allowAnonymousAdmin: true, configure: (b: any) => b.addPlugin(reportsEntry, options) });
        servers.push(cli);
        await cli.serverPlugins.ready();
        return { cli, dir };
    }
    const ids = async (cli: CliServerResult) => ((await request(cli.app).get(`${ADMIN}?size=100`)).body.items as Array<{ id: string }>).map((i) => i.id).sort();

    it('definitionFiles (relative to the data directory) and definitionDirectory, rebuilt live when a setting changes', async () => {
        const { cli, dir } = await server();
        expect(await ids(cli)).toEqual([]);
        write(dir, 'defs/a.json', def('a'));
        write(dir, 'drop/b.json', def('b'));
        expect((await runCommand(cli, 'config set reports.settings.definitionFiles defs/*.json')).plain).not.toMatch(/Error/);
        await vi.waitFor(async () => expect(await ids(cli)).toEqual(['a']), { timeout: 3000, interval: 25 });
        const a = (await request(cli.app).get(`${ADMIN}/a`)).body;
        expect(a).toMatchObject({ origin: 'code', originSource: 'settings.files', originDetail: 'defs/a.json' });
        await runCommand(cli, 'config set reports.settings.definitionDirectory drop');
        await vi.waitFor(async () => expect(await ids(cli)).toEqual(['a', 'b']), { timeout: 3000, interval: 25 });
        await runCommand(cli, 'config set reports.settings.definitionMode seed');
        await vi.waitFor(async () => expect((await request(cli.app).get(`${ADMIN}/b`)).body.origin).toBe('ui'), { timeout: 3000, interval: 25 });
        const sources = (await request(cli.app).get(`${ADMIN}/definition-sources`)).body.map((s: any) => s.id);
        expect(sources).toEqual(['code', 'plugins', 'settings.files', 'settings.directory']);
    });

    it('code options of the same keys are the defaults; the URL token is sent as a bearer and is a secret', async () => {
        const dir = tmp();
        write(dir, 'defs/a.json', def('a'));
        const { cli } = await server({ definitionFiles: [join(dir, 'defs/*.json')] });
        expect(await ids(cli)).toEqual(['a']);
        const view = await cli.config.get('reports', { hasPermission: () => true, via: 'api' } as never);
        const token = view.sections.flatMap((s) => s.entries).find((e) => e.key === 'definitionUrlToken')!;
        expect(token.sensitive).toBe(true);
        expect(token.value).toBeNull();
    });
});
