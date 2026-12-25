/** Flow definition sources: files, directory, packages, code, seed mode, plugin-shared sources, errors, API, commands, settings. */
import { describe, it, expect, afterEach, vi } from 'vitest';
import request from 'supertest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import type { ICliNotifications } from '@qodalis/cli-server-abstractions';
import { createCliServer, type CliServerResult } from '../create-cli-server';
import { CliFlowsBuilder, SYSTEM_CALLER, pluginSourcesFromServices, type CliFlowsPluginResult, type FlowsCaller, type IFlowDefinitionSource } from '../../plugins/flows/index';
import * as flowsEntry from '../../plugins/flows/plugin';
import { MemoryFlowsStore } from '../../plugins/flows/memory-store';
import { runCommand } from './command-test-helpers';

const V1 = '/api/v1/qcli';
const dirs: string[] = [];
const running: Array<{ cli: CliServerResult; flows?: CliFlowsPluginResult }> = [];
afterEach(async () => {
    vi.useRealTimers();
    for (const { cli, flows } of running.splice(0)) {
        await flows?.dispose();
        cli.eventSocketManager.dispose();
        cli.logSocketManager.dispose();
    }
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tmp(): string {
    const d = mkdtempSync(join(tmpdir(), 'qcli-flowsrc-'));
    dirs.push(d);
    return d;
}
const put = (dir: string, file: string, text: string) => {
    const path = join(dir, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
};

/** A flow document: one `set` step whose value tells the versions apart. */
const doc = (name: string, value = '1', extra = '') => `name: ${name}
title: ${name} title
trigger:
  type: manual
${extra}steps:
  - id: s
    type: set
    values:
      v: "${value}"
`;
const waiting = (name: string, value: string) => `name: ${name}
trigger:
  type: manual
steps:
  - id: w
    type: wait
    duration: 1s
  - id: s
    type: set
    values:
      v: "${value}"
`;

class FakeNotifications implements ICliNotifications {
    readonly active = new Map<string, { title: string; message: string }>();
    readonly notified: string[] = [];
    notify(input: any): any {
        this.active.set(input.key, { title: input.title, message: input.message });
        this.notified.push(input.key);
        return input;
    }
    resolve(key: string): boolean {
        return this.active.delete(key);
    }
    resolveMissing(prefix: string, keep: Iterable<string>): number {
        const kept = new Set(keep);
        let n = 0;
        for (const key of [...this.active.keys()]) if (key.startsWith(prefix) && !kept.has(key)) (this.active.delete(key), n++);
        return n;
    }
    get(): undefined {
        return undefined;
    }
}

interface Options {
    configure?: (b: CliFlowsBuilder, dir: string, cli: CliServerResult) => void;
    expectStartFailure?: boolean;
    stateDir?: string;
    store?: MemoryFlowsStore;
}

async function start(options: Options = {}) {
    const dir = tmp();
    const cli = createCliServer({ allowAnonymousAdmin: true });
    const notifications = new FakeNotifications();
    const events: Array<{ source: string; message: string; startup: boolean }> = [];
    cli.eventBus.subscribe('flow:source-error', (e: any) => void events.push(e.data));
    const b = new CliFlowsBuilder().useMemory().setConsoleDir(false).setNotifications(() => notifications).setSourceDebounce(40);
    if (options.store) b.useStore(options.store);
    if (options.stateDir) b.setStateDir(options.stateDir);
    options.configure?.(b, dir, cli);
    const flows = b.build();
    running.push({ cli, flows });
    cli.mountPlugin(flows);
    if (options.expectStartFailure) return { cli, flows, dir, notifications, events, service: flows.service, failure: await flows.ready.then(() => undefined, (e: Error) => e) };
    await flows.ready;
    return { cli, flows, dir, notifications, events, service: flows.service, failure: undefined };
}

const get = (t: { service: CliFlowsPluginResult['service'] }, name: string) => t.service.get(SYSTEM_CALLER, name);
const missingFlow = async (t: { service: CliFlowsPluginResult['service'] }, name: string) => get(t, name).then(() => false, () => true);
const wait = (fn: () => Promise<void> | void, timeout = 4000) => vi.waitFor(fn, { timeout, interval: 25 });
const versions = async (t: { service: CliFlowsPluginResult['service'] }, name: string) => (await t.service.versions(SYSTEM_CALLER, name)).items.map((v: any) => v.version);

describe('files and directories', () => {
    it('a *.flow.yaml in the directory becomes an enabled code flow with its origin', async () => {
        const t = await start({
            configure: (b, dir) => {
                put(dir, 'flows/hello.flow.yaml', doc('hello'));
                b.addFlowDirectory('flows', { baseDir: dir, id: 'mine', title: 'My flows' });
            },
        });
        const flow = await get(t, 'hello');
        expect(flow).toMatchObject({ origin: 'code', originSource: 'mine', originTitle: 'My flows', originDetail: 'hello.flow.yaml', enabled: true, publishedVersion: 1, missing: false, enabledBySource: false, title: 'hello title' });
        expect(flow.contentHash).toMatch(/^[0-9a-f]{64}$/);
        const listed = (await request(t.cli.app).get(`${V1}/flows`)).body.items.find((f: any) => f.name === 'hello');
        expect(listed).toMatchObject({ originSource: 'mine', originTitle: 'My flows', originDetail: 'hello.flow.yaml' });
        expect((await t.service.versions(SYSTEM_CALLER, 'hello')).items[0].note).toBe('from hello.flow.yaml');
    });

    it('several flows in one file, a .flow.json file and .flow.yml; other files are ignored', async () => {
        const t = await start({
            configure: (b, dir) => {
                put(dir, 'f/two.flow.yaml', `${doc('one')}---\n${doc('two')}`);
                put(dir, 'f/json.flow.json', JSON.stringify({ name: 'jsoned', trigger: { type: 'manual' }, steps: [{ id: 's', type: 'set', values: { v: '1' } }] }));
                put(dir, 'f/yml.flow.yml', doc('ymled'));
                put(dir, 'f/notes.txt', 'not a flow');
                put(dir, 'f/plain.yaml', doc('ignored'));
                b.addFlowFiles(['f/*'], { baseDir: dir });
            },
        });
        const names = (await t.service.list(SYSTEM_CALLER, { size: 100 })).items.map((f: any) => f.name).sort();
        expect(names).toEqual(['jsoned', 'one', 'two', 'ymled']);
        expect((await get(t, 'two')).originDetail).toBe('two.flow.yaml'.replace('two', 'f/two'));
    });

    it('changing the file publishes a new version and a run in flight keeps the old one', async () => {
        const t = await start({ configure: (b, dir) => (put(dir, 'w.flow.yaml', waiting('w', 'old')), b.addFlowFiles(['w.flow.yaml'], { baseDir: dir, id: 'f' })) });
        const started = await t.service.startRun('w', {});
        put(t.dir, 'w.flow.yaml', waiting('w', 'new'));
        await t.flows.sources.reload('f');
        expect(await versions(t, 'w')).toEqual([2, 1]);
        const run = await t.service.waitForRun(SYSTEM_CALLER, started.runId, { timeoutMs: 15000 });
        expect(run.status).toBe('completed');
        expect((run as any).flowVersion).toBe(1);
        expect(run.state.vars.v).toBe('old');
        const later = await t.service.waitForRun(SYSTEM_CALLER, (await t.service.startRun('w', {})).runId, { timeoutMs: 15000 });
        expect((later as any).flowVersion).toBe(2);
        expect(later.state.vars.v).toBe('new');
    });

    it('saving the same content makes no version; a change of the title alone does', async () => {
        const t = await start({ configure: (b, dir) => (put(dir, 'a.flow.yaml', doc('a')), b.addFlowFiles(['a.flow.yaml'], { baseDir: dir, id: 'f' })) });
        put(t.dir, 'a.flow.yaml', `# a comment\n${doc('a')}`);
        await t.flows.sources.reload('f');
        expect(await versions(t, 'a')).toEqual([1]);
        put(t.dir, 'a.flow.yaml', doc('a').replace('a title', 'new title'));
        await t.flows.sources.reload('f');
        expect(await versions(t, 'a')).toEqual([2, 1]);
        expect((await get(t, 'a')).title).toBe('new title');
    });

    it('an invalid file keeps the last good version and raises one notification (and one event) that resolves when the file is fixed', async () => {
        const t = await start({ configure: (b, dir) => (put(dir, 'a.flow.yaml', doc('a')), b.addFlowFiles(['a.flow.yaml'], { baseDir: dir, id: 'files' })) });
        put(t.dir, 'a.flow.yaml', doc('a', '2').replace('type: set', 'type: set\n    nope: 1'));
        const failure = await t.flows.sources.reload('files').catch((e) => e);
        expect(failure.status).toBe(422);
        expect(failure.code).toBe('source_error');
        expect(failure.message).toMatch(/^Flows: source files: a\.flow\.yaml: line \d+, column \d+: /);
        await t.flows.sources.reload('files').catch(() => undefined);
        expect(await versions(t, 'a')).toEqual([1]);
        expect((await get(t, 'a')).enabled).toBe(true);
        expect(t.notifications.notified).toEqual(['flows:source:files']);
        expect(t.notifications.active.get('flows:source:files')!.message).toBe(failure.message);
        await wait(() => expect(t.events).toEqual([{ source: 'files', message: failure.message, startup: false }]));
        const attention = t.flows.attentionProviders[0].getAsync().find((i) => i.id === 'flows.source:files');
        expect(attention).toMatchObject({ level: 'error', source: 'flows.source', detail: failure.message });
        put(t.dir, 'a.flow.yaml', doc('a', '3'));
        await t.flows.sources.reload('files');
        expect(t.notifications.active.size).toBe(0);
        expect(await versions(t, 'a')).toEqual([2, 1]);
        expect(t.flows.attentionProviders[0].getAsync().some((i) => i.id === 'flows.source:files')).toBe(false);
    });

    it('removing the file disables the flow and marks it missing, its runs stay; it comes back with the file', async () => {
        const t = await start({ configure: (b, dir) => (put(dir, 'a.flow.yaml', doc('a')), b.addFlowFiles(['a.flow.yaml', 'b.flow.yaml'], { baseDir: dir, id: 'f' }), put(dir, 'b.flow.yaml', doc('b'))) });
        const run = await t.service.waitForRun(SYSTEM_CALLER, (await t.service.startRun('a', {})).runId, { timeoutMs: 15000 });
        rmSync(join(t.dir, 'a.flow.yaml'));
        // a path without a wildcard must exist: the reload fails and nothing changes
        await expect(t.flows.sources.reload('f')).rejects.toMatchObject({ code: 'source_error' });
        expect((await get(t, 'a')).missing).toBe(false);
        put(t.dir, 'a.flow.yaml', doc('a'));
        await t.flows.sources.reload('f');
        t.flows.sources.dispose();
        // use a glob source for the removal
        const t2 = await start({ configure: (b, dir) => (put(dir, 'a.flow.yaml', doc('a')), put(dir, 'b.flow.yaml', doc('b')), b.addFlowFiles(['*.flow.yaml'], { baseDir: dir, id: 'g' })) });
        const first = await t2.service.waitForRun(SYSTEM_CALLER, (await t2.service.startRun('a', {})).runId, { timeoutMs: 15000 });
        expect(first.status).toBe('completed');
        rmSync(join(t2.dir, 'a.flow.yaml'));
        await t2.flows.sources.reload('g');
        expect(await get(t2, 'a')).toMatchObject({ missing: true, enabled: false, origin: 'code', publishedVersion: 1 });
        expect((await get(t2, 'b')).missing).toBe(false);
        expect((await t2.service.run(SYSTEM_CALLER, first.id)).status).toBe('completed');
        expect(await versions(t2, 'a')).toEqual([1]);
        put(t2.dir, 'a.flow.yaml', doc('a'));
        await t2.flows.sources.reload('g');
        expect(await get(t2, 'a')).toMatchObject({ missing: false, enabled: true, publishedVersion: 1 });
        expect(run.status).toBe('completed');
    });

    it('a flow stored by an earlier run that the source no longer lists is marked missing at startup', async () => {
        const store = new MemoryFlowsStore();
        const dir = tmp();
        put(dir, 'a.flow.yaml', doc('a'));
        put(dir, 'b.flow.yaml', doc('b'));
        const first = await start({ store, configure: (b) => b.addFlowFiles(['*.flow.yaml'], { baseDir: dir, id: 'g' }) });
        await first.flows.sources.reload('g');
        rmSync(join(dir, 'a.flow.yaml'));
        const second = await start({ store, configure: (b) => b.addFlowFiles(['*.flow.yaml'], { baseDir: dir, id: 'g' }) });
        expect((await get(second, 'a')).missing).toBe(true);
        expect((await get(second, 'b')).missing).toBe(false);
        // a source taken out of the configuration: its flows are missing too
        const third = await start({ store });
        expect((await get(third, 'b')).missing).toBe(true);
    });

    it('a burst of saves collapses into one load (the debounce)', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        let emit = () => {};
        let loads = 0;
        let value = '1';
        const source: IFlowDefinitionSource = {
            id: 'burst',
            async load() {
                loads++;
                return [{ text: doc('burst', value), detail: 'burst.flow.yaml' }];
            },
            watch(onChange) {
                emit = onChange;
                return () => undefined;
            },
        };
        const t = await start({ configure: (b) => b.addDefinitionSource(source).setSourceDebounce(500) });
        expect(loads).toBe(1);
        value = '2';
        emit();
        await vi.advanceTimersByTimeAsync(300);
        emit();
        await vi.advanceTimersByTimeAsync(300);
        emit();
        await vi.advanceTimersByTimeAsync(499);
        expect(loads).toBe(1);
        await vi.advanceTimersByTimeAsync(2);
        vi.useRealTimers();
        await wait(async () => expect(await versions(t, 'burst')).toEqual([2, 1]));
        expect(loads).toBe(2);
    });

    it('watching real files: an edit is picked up without a reload call', async () => {
        const t = await start({ configure: (b, dir) => (put(dir, 'w/a.flow.yaml', doc('a')), b.addFlowDirectory('w', { baseDir: dir, id: 'dir' })) });
        // The watcher may be armed a moment after the source loaded, and a loaded machine delays its events: write the
        // same content again on every poll (identical content makes no new version) until the change is seen
        const write = () => {
            put(t.dir, 'w/a.flow.yaml', doc('a', '2'));
            put(t.dir, 'w/b.flow.yaml', doc('b'));
        };
        write();
        await vi.waitFor(
            async () => {
                write();
                expect(await versions(t, 'a')).toEqual([2, 1]);
                expect(await missingFlow(t, 'b')).toBe(false);
            },
            { timeout: 20_000, interval: 200 },
        );
    }, 30_000);
});

describe('code flows', () => {
    it('addFlow (YAML text and an object): origin code, source code, not reloadable', async () => {
        const t = await start({ configure: (b) => b.addFlow(doc('from-text')).addFlow({ name: 'from-object', trigger: { type: 'manual' }, steps: [{ id: 's', type: 'set', values: { v: '1' } }] }) });
        expect(await get(t, 'from-text')).toMatchObject({ origin: 'code', originSource: 'code', originTitle: 'code', originDetail: null, enabled: true });
        expect(await get(t, 'from-object')).toMatchObject({ origin: 'code', originSource: 'code' });
        const rows = (await request(t.cli.app).get(`${V1}/flows/sources`)).body;
        expect(rows).toEqual([expect.objectContaining({ id: 'code', kind: 'code', mode: 'code', flows: 2, reloadable: false })]);
        const refused = await request(t.cli.app).post(`${V1}/flows/sources/code/reload`).send({});
        expect(refused.status).toBe(409);
        expect(refused.body.error).toBe('not_reloadable');
    });

    it('editing, publishing or deleting a code flow answers 409 code_flow, Duplicate makes an editable copy', async () => {
        const t = await start({ configure: (b) => b.addFlow(doc('locked')) });
        const api = request(t.cli.app);
        const flow = (await api.get(`${V1}/flows/locked`)).body;
        const put409 = await api.put(`${V1}/flows/locked`).send({ title: 'x', expectedRevision: flow.draftRevision });
        expect(put409.status).toBe(409);
        expect(put409.body.error).toBe('code_flow');
        expect((await api.post(`${V1}/flows/locked/publish`).send({})).body.error).toBe('code_flow');
        const del = await api.delete(`${V1}/flows/locked`);
        expect(del.status).toBe(409);
        expect(del.body.error).toBe('code_flow');
        const dup = await api.post(`${V1}/flows/locked/duplicate`).send({ name: 'locked-copy' });
        expect(dup.status).toBe(201);
        expect(dup.body).toMatchObject({ origin: 'ui', originSource: null, name: 'locked-copy' });
        expect((await api.put(`${V1}/flows/locked-copy`).send({ title: 'mine', expectedRevision: dup.body.draftRevision })).status).toBe(200);
        const imported = await api.post(`${V1}/flows/import`).send({ yaml: doc('locked'), overwrite: true });
        expect(imported.status).toBe(409);
        expect(imported.body.error).toBe('code_flow');
    });

    it('enable and disable work from the Console unless the document has an enabled key, which then decides', async () => {
        const t = await start({ configure: (b) => b.addFlow(doc('free')).addFlow(doc('fixed', '1', 'enabled: false\n')).addFlow(doc('fixed-on', '1', 'enabled: true\n')) });
        expect(await get(t, 'free')).toMatchObject({ enabled: true, enabledBySource: false });
        expect(await get(t, 'fixed')).toMatchObject({ enabled: false, enabledBySource: true, publishedVersion: 1 });
        expect(await get(t, 'fixed-on')).toMatchObject({ enabled: true, enabledBySource: true });
        const api = request(t.cli.app);
        expect((await api.post(`${V1}/flows/free/disable`).send({})).status).toBe(200);
        expect((await get(t, 'free')).enabled).toBe(false);
        expect((await api.post(`${V1}/flows/free/enable`).send({})).status).toBe(200);
        const locked = await api.post(`${V1}/flows/fixed/enable`).send({});
        expect(locked.status).toBe(409);
        expect(locked.body.error).toBe('code_flow');
        expect((await api.post(`${V1}/flows/fixed-on/disable`).send({})).body.error).toBe('code_flow');
    });

    it('a Console disable survives a reload of an unchanged flow and a changed one keeps it', async () => {
        const t = await start({ configure: (b, dir) => (put(dir, 'a.flow.yaml', doc('a')), b.addFlowFiles(['a.flow.yaml'], { baseDir: dir, id: 'f' })) });
        await t.service.setEnabled(SYSTEM_CALLER, 'a', false);
        await t.flows.sources.reload('f');
        expect((await get(t, 'a')).enabled).toBe(false);
        put(t.dir, 'a.flow.yaml', doc('a', '2'));
        await t.flows.sources.reload('f');
        expect(await get(t, 'a')).toMatchObject({ enabled: false, publishedVersion: 2 });
    });
});

describe('conflicts and errors', () => {
    it('two sources with one flow name: the second is a duplicate_flow source error naming both; code and a source too', async () => {
        const t = await start({
            configure: (b, dir) => {
                put(dir, 'one/a.flow.yaml', doc('same'));
                put(dir, 'two/b.flow.yaml', doc('same', '2'));
                put(dir, 'three/c.flow.yaml', doc('coded'));
                b.addFlowFiles(['one/*.flow.yaml'], { baseDir: dir, id: 'one' });
                b.addFlowFiles(['two/*.flow.yaml'], { baseDir: dir, id: 'two', failOnError: false });
                b.addFlow(doc('coded'));
                b.addFlowFiles(['three/*.flow.yaml'], { baseDir: dir, id: 'three', failOnError: false });
            },
        });
        const rows = (await request(t.cli.app).get(`${V1}/flows/sources`)).body;
        const by = (id: string) => rows.find((r: any) => r.id === id);
        expect(by('two').error).toBe('Flows: source two: two/b.flow.yaml: the name "same" is also defined by source one (one/a.flow.yaml)');
        expect(by('three').error).toBe('Flows: source three: three/c.flow.yaml: the name "coded" is also defined by code');
        expect(by('one').error).toBeUndefined();
        expect((await get(t, 'same')).originSource).toBe('one');
        expect(t.events.map((e) => e.source).sort()).toEqual(['three', 'two']);
        expect(t.events.every((e) => e.startup)).toBe(true);
    });

    it('a code source vs a flow of the Console with the same name is a source error; a seed source is not', async () => {
        const t = await start({ configure: (b, dir) => (put(dir, 'a.flow.yaml', doc('mine')), b.addFlowFiles(['a.flow.yaml'], { baseDir: dir, id: 'f', failOnError: false })) });
        // the file loaded first; now make a Console flow clash on a new name
        await t.service.create(SYSTEM_CALLER, { name: 'ui-flow', definition: undefined });
        put(t.dir, 'a.flow.yaml', `${doc('mine')}---\n${doc('ui-flow')}`);
        const failure = await t.flows.sources.reload('f').catch((e) => e);
        expect(failure.message).toBe('Flows: source f: a.flow.yaml: the name "ui-flow" is also used by a flow of the Console');
        expect((await get(t, 'ui-flow')).origin).toBe('ui');
        expect(await versions(t, 'mine')).toEqual([1]);
    });

    it('failOnError at startup: a source that cannot be loaded at all (true, the default) fails ready with the message, false goes on without it; one bad file never does', async () => {
        const strict = await start({ configure: (b, dir) => (put(dir, 'bad.flow.yaml', 'name: Bad Name!\n'), b.addFlowFiles(['bad.flow.yaml'], { baseDir: dir, id: 'strict' })) });
        expect(strict.flows.sources.list().find((r) => r.id === 'strict')!.error).toMatch(/^Flows: source strict: bad\.flow\.yaml: line 1, column \d+: /);
        const lax = await start({
            configure: (b, dir) => {
                put(dir, 'bad.flow.yaml', 'name: Bad Name!\n');
                put(dir, 'good.flow.yaml', doc('good'));
                b.addFlowFiles(['bad.flow.yaml'], { baseDir: dir, id: 'lax', failOnError: false }).addFlowFiles(['good.flow.yaml'], { baseDir: dir, id: 'ok' });
            },
        });
        expect((await get(lax, 'good')).enabled).toBe(true);
        expect(lax.notifications.notified).toEqual(['flows:source:lax']);
        expect(lax.events).toEqual([expect.objectContaining({ source: 'lax', startup: true })]);
        const missing = await start({ expectStartFailure: true, configure: (b, dir) => b.addFlowFiles(['nope.flow.yaml'], { baseDir: dir, id: 'gone' }) });
        expect(missing.failure?.message).toBe('Flows: source gone: nope.flow.yaml: file not found');
    });

    it('the error message has the line and column of the fault', async () => {
        const t = await start({ configure: (b, dir) => (put(dir, 'x/deep.flow.yaml', 'name: ok\ntrigger:\n  type: manual\nsteps:\n  - id: a\n    type: set\n    values: 5\n'), b.addFlowDirectory('x', { baseDir: dir, id: 'dir' })) });
        expect(t.flows.sources.list().find((r) => r.id === 'dir')!.error).toMatch(/^Flows: source dir: deep\.flow\.yaml: line 7, column \d+: .+/);
    });

    it('a source whose id is reserved, or taken, is refused at once', () => {
        expect(() => new CliFlowsBuilder().addDefinitionSource({ id: 'code', load: async () => [] })).toThrow(/reserved/);
        const b = new CliFlowsBuilder().useMemory().setConsoleDir(false).addDefinitionSource({ id: 'x', load: async () => [] }).addDefinitionSource({ id: 'x', load: async () => [] });
        expect(() => b.build()).toThrow(/already taken/);
    });
});

describe('seed sources', () => {
    it('a seed source imports a flow once and leaves later edits alone; a deleted seed is not re-created', async () => {
        const t = await start({ configure: (b, dir) => (put(dir, 's.flow.yaml', doc('seeded')), b.addFlowFiles(['s.flow.yaml'], { baseDir: dir, id: 'seed', title: 'Seeds', mode: 'seed' })) });
        const flow = await get(t, 'seeded');
        expect(flow).toMatchObject({ origin: 'ui', originSource: 'seed', originTitle: 'Seeds', originDetail: 's.flow.yaml', publishedVersion: null, enabled: false });
        // editable like any flow
        await t.service.saveDraft(SYSTEM_CALLER, 'seeded', { title: 'edited', expectedRevision: flow.draftRevision });
        put(t.dir, 's.flow.yaml', doc('seeded', '2').replace('seeded title', 'from file'));
        await t.flows.sources.reload('seed');
        expect((await get(t, 'seeded')).title).toBe('edited');
        await t.service.remove(SYSTEM_CALLER, 'seeded');
        await t.flows.sources.reload('seed');
        expect(await missingFlow(t, 'seeded')).toBe(true);
        expect((await request(t.cli.app).get(`${V1}/flows/sources`)).body[1]).toMatchObject({ id: 'seed', mode: 'seed', flows: 1 });
    });

    it('a seeded flow the document marks enabled is published and enabled once; a seed name owned by code is skipped', async () => {
        const t = await start({
            configure: (b, dir) => {
                put(dir, 's.flow.yaml', `${doc('on', '1', 'enabled: true\n')}---\n${doc('taken')}`);
                b.addFlow(doc('taken', '9'));
                b.addFlowFiles(['s.flow.yaml'], { baseDir: dir, id: 'seed', mode: 'seed' });
            },
        });
        expect(await get(t, 'on')).toMatchObject({ origin: 'ui', enabled: true, publishedVersion: 1 });
        expect(await get(t, 'taken')).toMatchObject({ origin: 'code', originSource: 'code' });
    });

    it('the seeded names are kept in the state directory with a database store (a restart does not re-create a deleted seed)', async () => {
        // the memory store keeps them in process; with kind sql and a state dir they go to seeded.json (checked through the store kind)
        const state = tmp();
        const store = new MemoryFlowsStore();
        Object.defineProperty(store, 'kind', { value: 'sql' });
        const dir = tmp();
        put(dir, 's.flow.yaml', doc('once'));
        const first = await start({ store, stateDir: state, configure: (b) => b.addFlowFiles(['s.flow.yaml'], { baseDir: dir, id: 'seed', mode: 'seed' }) });
        expect((await get(first, 'once')).origin).toBe('ui');
        await first.service.remove(SYSTEM_CALLER, 'once');
        const second = await start({ store, stateDir: state, configure: (b) => b.addFlowFiles(['s.flow.yaml'], { baseDir: dir, id: 'seed', mode: 'seed' }) });
        expect(await missingFlow(second, 'once')).toBe(true);
        const saved = JSON.parse(require('fs').readFileSync(join(state, 'seeded.json'), 'utf8'));
        expect(saved).toEqual({ 'seeded:seed': ['once'] });
    });
});

describe('plugin sources and packages', () => {
    it('a source shared by another plugin as flows.definitionSources:<id> is loaded, also when the plugin mounts later', async () => {
        const mine: IFlowDefinitionSource = { id: 'shared', title: 'Shared', async load() { return [{ text: doc('shared-flow'), detail: 'shared.yaml' }]; } };
        const t = await start({ configure: (b, _dir, cli) => (cli.builder.pluginServices.set('flows.definitionSources:acme', mine), b.setPluginDefinitionSources(pluginSourcesFromServices(cli.builder.pluginServices))) });
        expect(await get(t, 'shared-flow')).toMatchObject({ originSource: 'shared', originTitle: 'Shared', origin: 'code' });
        await new Promise((r) => setTimeout(r, 30)); // the plugins-changed subscription is made once the store is ready
        // a function-valued service that comes later
        t.cli.builder.pluginServices.set('flows.definitionSources:later', () => [{ id: 'later', async load() { return [{ definition: JSON.parse(JSON.stringify({ name: 'later-flow', trigger: { type: 'manual' }, steps: [{ id: 's', type: 'set', values: { v: '1' } }] })), detail: 'later' }]; } }]);
        await t.cli.eventBus.publish('server:plugins-changed', {});
        await wait(async () => expect(await missingFlow(t, 'later-flow')).toBe(false));
        // the flow exists before its source finished applying it (its events are delivered to the groups first): let that finish
        await new Promise((r) => setTimeout(r, 100));
        // the plugin goes away: its flows are missing
        t.cli.builder.pluginServices.set('flows.definitionSources:later', undefined);
        await t.cli.eventBus.publish('server:plugins-changed', {});
        await wait(async () => expect((await get(t, 'later-flow')).missing).toBe(true));
    });

    it("a package's flows folder is loaded by addPackageFlows (a directory with a flows/ folder, or the directory itself)", async () => {
        const t = await start({
            configure: (b, dir) => {
                put(dir, 'pkg/flows/p.flow.yaml', doc('from-pkg'));
                put(dir, 'pkg/README.md', 'x');
                put(dir, 'plain/q.flow.yaml', doc('from-plain'));
                b.addPackageFlows(join(dir, 'pkg')).addPackageFlows(join(dir, 'plain'));
            },
        });
        expect(await get(t, 'from-pkg')).toMatchObject({ originSource: 'embedded.pkg', originDetail: 'p.flow.yaml', origin: 'code' });
        expect((await get(t, 'from-plain')).originSource).toBe('embedded.plain');
        const missing = await start({ expectStartFailure: true, configure: (b) => b.addPackageFlows('no-such-package-flows-xyz') });
        expect(missing.failure?.message).toBe('Flows: source embedded.no-such-package-flows-xyz: no-such-package-flows-xyz: the package is not installed');
    });
});

describe('API, commands and MCP', () => {
    it('GET /sources rows and POST reload; both need flows:admin', async () => {
        const t = await start({ configure: (b, dir) => (put(dir, 'a.flow.yaml', doc('a')), b.addFlowFiles(['a.flow.yaml'], { baseDir: dir, id: 'f', title: 'Files' })) });
        const rows = (await request(t.cli.app).get(`${V1}/flows/sources`)).body;
        expect(rows.map((r: any) => r.id)).toEqual(['code', 'f']);
        expect(rows[1]).toMatchObject({ id: 'f', title: 'Files', kind: 'files', mode: 'code', flows: 1, reloadable: true });
        expect(rows[1].lastLoadedAt).toBeTruthy();
        const reloaded = await request(t.cli.app).post(`${V1}/flows/sources/f/reload`).send({});
        expect(reloaded.status).toBe(200);
        expect(reloaded.body).toMatchObject({ id: 'f', flows: 1 });
        expect((await request(t.cli.app).post(`${V1}/flows/sources/ghost/reload`).send({})).status).toBe(404);
        const reader: FlowsCaller = { userName: 'ann', can: (p) => p === 'flows:read' };
        expect(() => t.service.listSources(reader)).toThrow(/flows:admin/);
        await expect(t.service.reloadSource(reader, 'f')).rejects.toMatchObject({ status: 403 });
        put(t.dir, 'a.flow.yaml', 'name: ???\n');
        const bad = await request(t.cli.app).post(`${V1}/flows/sources/f/reload`).send({});
        expect(bad.status).toBe(422);
        expect(bad.body).toMatchObject({ error: 'source_error', source: 'f' });
    });

    it('the reload is audited as flows.source.reload', async () => {
        const entries: any[] = [];
        const t = await start({ configure: (b, dir) => (put(dir, 'a.flow.yaml', doc('a')), b.addFlowFiles(['a.flow.yaml'], { baseDir: dir, id: 'f' }).setAudit((e) => void entries.push(e))) });
        await t.service.reloadSource(SYSTEM_CALLER, 'f');
        expect(entries.map((e) => e.event)).toContain('flows.source.reload');
    });

    it('flows sources and flows sources reload <id> (terminal), flows_sources (MCP)', async () => {
        const t = await start({ configure: (b, dir) => (put(dir, 'a.flow.yaml', doc('a')), b.addFlowFiles(['a.flow.yaml'], { baseDir: dir, id: 'f' })) });
        const listed = await runCommand(t.cli, 'flows sources');
        expect(listed.plain).toContain('code');
        expect(listed.plain).toMatch(/f\s*\|\s*files\s*\|\s*files\s*\|\s*code\s*\|\s*1/);
        const reloaded = await runCommand(t.cli, 'flows sources reload f');
        expect(reloaded.plain).toContain('Source f reloaded: 1 flow(s).');
        const tool = t.flows.mcpProviders[0].getTools().find((x) => x.name === 'flows_sources')!;
        expect(tool.requiredPermissions).toEqual(['flows:admin']);
        const result = await tool.call({}, {});
        expect(result.isError).toBe(false);
        expect(result.text).toContain('f (files, code): 1 flow(s)');
    });
});

describe('settings (plugin entry)', () => {
    async function server(options: Record<string, unknown> = {}) {
        const dir = tmp();
        const cli = createCliServer({ dataDir: dir, allowAnonymousAdmin: true, configure: (b: any) => b.addPlugin(flowsEntry, options) });
        running.push({ cli });
        await cli.serverPlugins.ready();
        return { cli, dir };
    }
    const names = async (cli: CliServerResult) => ((await request(cli.app).get(`${V1}/flows?size=100`)).body.items as Array<{ name: string }>).map((i) => i.name).sort();

    it('definitionFiles and definitionDirectory (relative to the data directory), mode, rebuilt live when a setting changes; failOnError false', async () => {
        const { cli, dir } = await server();
        expect(await names(cli)).toEqual([]);
        put(dir, 'defs/a.flow.yaml', doc('a'));
        put(dir, 'drop/b.flow.yaml', doc('b'));
        expect((await runCommand(cli, 'config set flows.settings.definitionFiles defs/*.flow.yaml')).plain).not.toMatch(/Error/);
        await wait(async () => expect(await names(cli)).toEqual(['a']));
        expect((await request(cli.app).get(`${V1}/flows/a`)).body).toMatchObject({ origin: 'code', originSource: 'settings.files', originDetail: 'defs/a.flow.yaml' });
        await runCommand(cli, 'config set flows.settings.definitionDirectory drop');
        await wait(async () => expect(await names(cli)).toEqual(['a', 'b']));
        await runCommand(cli, 'config set flows.settings.definitionMode seed');
        await wait(async () => expect((await request(cli.app).get(`${V1}/flows/b`)).body.origin).toBe('ui'));
        const sources = (await request(cli.app).get(`${V1}/flows/sources`)).body.map((s: any) => s.id);
        expect(sources).toEqual(['code', 'settings.files', 'settings.directory']);
    });

    it('a bad file named by a setting does not stop the server from starting', async () => {
        const dir = tmp();
        put(dir, 'defs/bad.flow.yaml', 'name: Bad Name!\n');
        const cli = createCliServer({ dataDir: dir, allowAnonymousAdmin: true, configure: (b: any) => b.addPlugin(flowsEntry, { definitionFiles: ['defs/bad.flow.yaml'] }) });
        running.push({ cli });
        await cli.serverPlugins.ready();
        expect(cli.serverPlugins.states()[0]).toMatchObject({ name: 'flows', status: 'loaded' });
        const rows = (await request(cli.app).get(`${V1}/flows/sources`)).body;
        expect(rows.find((r: any) => r.id === 'settings.files').error).toMatch(/^Flows: source settings\.files: defs\/bad\.flow\.yaml: line 1/);
    });

    it('one invalid file does not stop the plugin: the valid files of the source load and run, the fault is reported for that file', async () => {
        const t = await start({
            configure: (b, dir) => {
                put(dir, 'flows/a.flow.yaml', doc('a'));
                put(dir, 'flows/broken.flow.yaml', 'name: Bad Name!\n');
                put(dir, 'flows/b.flow.yaml', doc('b'));
                b.addFlowDirectory('flows', { baseDir: dir, id: 'mine' });
            },
        });
        // the worker and the triggers are up: the valid flows run
        for (const name of ['a', 'b']) {
            expect((await get(t, name)).enabled).toBe(true);
            const run = await t.service.waitForRun(SYSTEM_CALLER, (await t.service.startRun(name, {})).runId, { timeoutMs: 15000 });
            expect(run.status).toBe('completed');
        }
        const row = t.flows.sources.list().find((r) => r.id === 'mine')!;
        expect(row.flows).toBe(2);
        expect(row.error).toMatch(/^Flows: source mine: broken\.flow\.yaml: line 1, column \d+: /);
        // the route's answer carries the faults as { item, message }
        const routed = (t.service.listSources(SYSTEM_CALLER) as Array<{ id: string; faults?: Array<{ item: string; message: string }> }>).find((r) => r.id === 'mine')!;
        expect(routed.faults).toHaveLength(1);
        expect(routed.faults![0].item).toBe('broken.flow.yaml');
        expect(routed.faults![0].message).toMatch(/^Flows: source mine: broken\.flow\.yaml: line 1/);
        expect(t.notifications.notified).toEqual(['flows:source:mine']);
        expect(t.events).toEqual([expect.objectContaining({ source: 'mine', startup: true })]);
        expect(t.flows.attentionProviders[0].getAsync().some((i) => i.id === 'flows.source:mine')).toBe(true);
        // fixing the file clears the fault and adds its flow
        put(t.dir, 'flows/broken.flow.yaml', doc('broken'));
        await t.flows.sources.reload('mine');
        expect(t.flows.sources.list().find((r) => r.id === 'mine')).toMatchObject({ flows: 3 });
        expect(t.flows.sources.list().find((r) => r.id === 'mine')!.error).toBeUndefined();
        expect(t.notifications.active.size).toBe(0);
    });

    it('a reload that brings a bad file in keeps the other flows and the good version of the file that went bad, and reports the fault', async () => {
        const t = await start({
            configure: (b, dir) => {
                put(dir, 'flows/a.flow.yaml', doc('a'));
                put(dir, 'flows/b.flow.yaml', doc('b'));
                b.addFlowDirectory('flows', { baseDir: dir, id: 'mine' });
            },
        });
        put(t.dir, 'flows/a.flow.yaml', doc('a', '2').replace('type: set', 'type: set\n    nope: 1'));
        put(t.dir, 'flows/b.flow.yaml', doc('b', '2'));
        put(t.dir, 'flows/c.flow.yaml', doc('c'));
        const failure = await t.flows.sources.reload('mine').catch((e) => e);
        expect(failure).toMatchObject({ status: 422, code: 'source_error' });
        expect(failure.message).toMatch(/^Flows: source mine: a\.flow\.yaml: /);
        // a stays at its good version, b took its new one, c is new
        expect(await versions(t, 'a')).toEqual([1]);
        expect(await versions(t, 'b')).toEqual([2, 1]);
        expect((await get(t, 'c')).enabled).toBe(true);
        expect((await get(t, 'a')).missing).toBe(false);
        const row = t.flows.sources.list().find((r) => r.id === 'mine')!;
        expect(row.flows).toBe(3);
        expect(row.error).toBe(failure.message);
    });

    it('several bad files: the first is told with the count of the others; a name used twice drops the second file only', async () => {
        const t = await start({
            configure: (b, dir) => {
                put(dir, 'flows/1.flow.yaml', 'name: Bad One!\n');
                put(dir, 'flows/2.flow.yaml', 'name: Bad Two!\n');
                put(dir, 'flows/3.flow.yaml', doc('same'));
                put(dir, 'flows/4.flow.yaml', doc('same', '2'));
                b.addFlowDirectory('flows', { baseDir: dir, id: 'mine' });
            },
        });
        const row = t.flows.sources.list().find((r) => r.id === 'mine')!;
        expect(row.flows).toBe(1);
        expect(row.error).toMatch(/\(and 2 more faulty items\)$/);
        expect((await get(t, 'same')).enabled).toBe(true);
    });
});
