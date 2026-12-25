/** The shared definition source machinery: file helpers and DefinitionSourceSync (diffing, debounce, errors, failOnError). */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { createHash } from 'crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { join, resolve } from 'path';
import {
    DefinitionReloadError,
    DefinitionSourceError,
    DefinitionSourceNotFoundError,
    DefinitionSourceSync,
    directorySource,
    filesSource,
    globRegExp,
    packageSource,
    sanitizeSourceId,
    type DefinitionDiff,
    type DefinitionSource,
    type FileItem,
} from '@qodalis/cli-server-abstractions';

const dirs: string[] = [];
function temp(): string {
    const base = join(resolve(__dirname, '..', '..'), 'node_modules', '.cache');
    mkdirSync(base, { recursive: true });
    const dir = mkdtempSync(join(base, 'qcli-defsrc-'));
    dirs.push(dir);
    return dir;
}
afterEach(() => {
    vi.useRealTimers();
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const put = (dir: string, rel: string, text: string) => {
    const file = join(dir, rel);
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(file, text);
};
const EXT = ['.flow.yaml', '.flow.yml', '.flow.json'];
const sha = (s: string) => createHash('sha256').update(s).digest('hex');

describe('file sources', () => {
    it('filesSource reads paths and globs (* and **), by extension, sorted, BOM removed, detail relative to baseDir', async () => {
        const dir = temp();
        put(dir, 'a.flow.yaml', '﻿name: a');
        put(dir, 'sub/b.flow.json', '{"name":"b"}');
        put(dir, 'sub/deep/c.flow.yml', 'name: c');
        put(dir, 'sub/skip.txt', 'no');
        put(dir, 'sub/other.yaml', 'no');
        const read = async (patterns: string[]) => (await filesSource(patterns, { baseDir: dir, extensions: EXT }).load({ logger: { warn() {} } })).map((i) => i.detail);
        expect(await read(['a.flow.yaml'])).toEqual(['a.flow.yaml']);
        expect(await read(['sub/*'])).toEqual(['sub/b.flow.json']);
        expect(await read(['**/*'])).toEqual(['a.flow.yaml', 'sub/b.flow.json', 'sub/deep/c.flow.yml']);
        expect(await read(['sub/**'])).toEqual(['sub/b.flow.json', 'sub/deep/c.flow.yml']);
        expect(await read(['nothing/*.flow.yaml'])).toEqual([]);
        const first = (await filesSource(['a.flow.yaml'], { baseDir: dir, extensions: EXT }).load({ logger: { warn() {} } }))[0];
        expect(first.text).toBe('name: a');
        await expect(filesSource(['missing.flow.yaml'], { baseDir: dir, extensions: EXT }).load({ logger: { warn() {} } })).rejects.toMatchObject({ detail: 'missing.flow.yaml', reason: 'file not found' });
        await expect(filesSource(['sub'], { baseDir: dir, extensions: EXT }).load({ logger: { warn() {} } })).rejects.toBeInstanceOf(DefinitionSourceError);
    });

    it('directorySource reads one level or recursively; the directory must exist; detail is relative to it', async () => {
        const dir = temp();
        put(dir, 'flows/a.flow.yaml', 'a');
        put(dir, 'flows/more/b.flow.yaml', 'b');
        const load = async (recursive: boolean) => (await directorySource('flows', { baseDir: dir, extensions: EXT, recursive }).load({ logger: { warn() {} } })).map((i) => i.detail);
        expect(await load(false)).toEqual(['a.flow.yaml']);
        expect(await load(true)).toEqual(['a.flow.yaml', 'more/b.flow.yaml']);
        await expect(directorySource('nope', { baseDir: dir, extensions: EXT }).load({ logger: { warn() {} } })).rejects.toMatchObject({ reason: 'directory not found' });
    });

    it('packageSource reads the folder of a directory (its sub-folder when there is one) and fails on a missing package', async () => {
        const dir = temp();
        put(dir, 'pkg/flows/a.flow.yaml', 'a');
        put(dir, 'plain/b.flow.yaml', 'b');
        const load = async (target: string) => (await packageSource(target, 'flows', { extensions: EXT }).load({ logger: { warn() {} } })).map((i) => i.detail);
        expect(await load(join(dir, 'pkg'))).toEqual(['a.flow.yaml']);
        expect(await load(join(dir, 'plain'))).toEqual(['b.flow.yaml']);
        await expect(packageSource('no-such-package-xyz', 'flows', { extensions: EXT }).load({ logger: { warn() {} } })).rejects.toMatchObject({ reason: 'the package is not installed' });
        expect(packageSource(join(dir, 'pkg'), 'flows', { extensions: EXT }).id).toBe('embedded.pkg');
        expect(packageSource('@scope/pkg', 'flows', { extensions: EXT }).id).toBe('embedded.scope-pkg');
    });

    it('ids, titles and options; sanitizeSourceId and globRegExp', () => {
        expect(filesSource(['x'], { extensions: EXT }).id).toBe('files');
        expect(filesSource(['x'], { extensions: EXT, id: 'mine', title: 'Mine', mode: 'seed', failOnError: false })).toMatchObject({ id: 'mine', title: 'Mine', mode: 'seed', failOnError: false });
        expect(sanitizeSourceId('@A/B c')).toBe('a-b-c');
        expect(sanitizeSourceId('###')).toBe('source');
        expect(globRegExp('/a/**/b/*.x').test('/a/b/c.x')).toBe(true);
        expect(globRegExp('/a/**/b/*.x').test('/a/q/r/b/c.x')).toBe(true);
        expect(globRegExp('/a/*.x').test('/a/q/c.x')).toBe(false);
    });
});

// ---------------------------------------------------------------------------------------------------------------------

type Item = { key: string; body: string; detail: string };

function listSource(id: string, state: { items: Item[]; fail?: Error }, over: Partial<DefinitionSource<Item>> = {}): DefinitionSource<Item> & { emit(): void; watching(): number } {
    let handlers: Array<() => void> = [];
    return {
        id,
        async load() {
            if (state.fail) throw state.fail;
            return state.items;
        },
        watch(onChange) {
            handlers.push(onChange);
            return () => (handlers = handlers.filter((h) => h !== onChange));
        },
        emit: () => handlers.forEach((h) => h()),
        watching: () => handlers.length,
        ...over,
    };
}

function harness(options: { debounce?: number } = {}) {
    const applied: Array<{ source: string; startup: boolean; diff: DefinitionDiff<string> }> = [];
    const errors: Array<{ source: string; message: string; startup: boolean }> = [];
    const recovered: string[] = [];
    const warnings: string[] = [];
    const sync = new DefinitionSourceSync<Item, string>({
        label: 'Flows',
        reservedIds: ['code'],
        watchDebounceMs: options.debounce,
        logger: { warn: (m) => warnings.push(m) },
        resolve: ({ source, items, ownerOf }) =>
            items.map((i) => {
                if (i.body === 'BAD') throw new DefinitionSourceError(i.detail, 'line 3, column 1', 'bad content');
                const other = ownerOf(i.key);
                if (other && source.mode === 'code') throw new DefinitionSourceError(i.detail, '', `"${i.key}" is also defined by source ${other.source}${other.detail ? ` (${other.detail})` : ''}`);
                return { key: i.key, hash: sha(i.body), value: i.body, detail: i.detail };
            }),
        apply: ({ source, diff, startup }) => void applied.push({ source: source.id, startup, diff }),
        onError: (e) => void errors.push(e),
        onRecovered: (e) => void recovered.push(e.source),
    });
    return { sync, applied, errors, recovered, warnings };
}

describe('DefinitionSourceSync', () => {
    it('diffs each load against the previous one by key and content hash: added, changed, removed, unchanged', async () => {
        const { sync, applied } = harness();
        const state = { items: [{ key: 'a', body: '1', detail: 'a.yaml' }, { key: 'b', body: '1', detail: 'b.yaml' }] };
        sync.add(listSource('s', state));
        await sync.start();
        expect(applied[0].diff.added.map((d) => d.key)).toEqual(['a', 'b']);
        expect(applied[0].startup).toBe(true);
        state.items = [{ key: 'a', body: '1', detail: 'a.yaml' }, { key: 'b', body: '2', detail: 'b.yaml' }, { key: 'c', body: '1', detail: 'c.yaml' }];
        await sync.reload('s');
        expect(applied[1].diff).toMatchObject({ unchanged: 1 });
        expect(applied[1].diff.changed.map((d) => d.key)).toEqual(['b']);
        expect(applied[1].diff.added.map((d) => d.key)).toEqual(['c']);
        expect(applied[1].startup).toBe(false);
        state.items = [{ key: 'c', body: '1', detail: 'c.yaml' }];
        await sync.reload('s');
        expect(applied[2].diff.removed.map((d) => d.key)).toEqual(['a', 'b']);
        expect(sync.get('s')).toMatchObject({ id: 's', title: 's', kind: 'custom', mode: 'code', count: 1, reloadable: true });
        expect(sync.get('s')!.lastLoadedAt).toBeTruthy();
        expect(sync.definitionsOf('s').map((d) => d.key)).toEqual(['c']);
        sync.dispose();
    });

    it('a reload error keeps the previous set, is reported once per distinct message, and the next good load recovers', async () => {
        const { sync, applied, errors, recovered, warnings } = harness();
        const state: { items: Item[]; fail?: Error } = { items: [{ key: 'a', body: '1', detail: 'a.yaml' }] };
        sync.add(listSource('s', state));
        await sync.start();
        state.items = [{ key: 'a', body: 'BAD', detail: 'a.yaml' }];
        const failure = await sync.reload('s').catch((e) => e);
        expect(failure).toBeInstanceOf(DefinitionReloadError);
        expect(failure.message).toBe('Flows: source s: a.yaml: line 3, column 1: bad content');
        await sync.reload('s').catch(() => undefined);
        expect(errors).toEqual([{ source: 's', message: 'Flows: source s: a.yaml: line 3, column 1: bad content', startup: false }]);
        expect(warnings).toEqual(['Flows: source s: a.yaml: line 3, column 1: bad content']);
        expect(sync.definitionsOf('s').map((d) => d.value)).toEqual(['1']);
        expect(sync.get('s')!.error).toContain('bad content');
        expect(sync.errors()).toEqual([expect.objectContaining({ source: 's' })]);
        expect(applied).toHaveLength(1);
        state.items = [{ key: 'a', body: '2', detail: 'a.yaml' }];
        await sync.reload('s');
        expect(recovered).toEqual(['s']);
        expect(sync.get('s')!.error).toBeUndefined();
        expect(sync.errors()).toEqual([]);
        // a source whose load throws, and a message with no detail
        state.fail = new Error('disk gone');
        await expect(sync.reload('s')).rejects.toThrow('Flows: source s: disk gone');
    });

    it('failOnError at startup: true (the default) throws the message, false records it and goes on; a late source never throws', async () => {
        const strict = harness();
        strict.sync.add(listSource('s', { items: [], fail: new DefinitionSourceError('x.yaml', '', 'unreadable') }));
        await expect(strict.sync.start()).rejects.toThrow('Flows: source s: x.yaml: unreadable');
        const lax = harness();
        lax.sync.add(listSource('s', { items: [], fail: new DefinitionSourceError('x.yaml', '', 'unreadable') }, { failOnError: false }));
        lax.sync.add(listSource('ok', { items: [{ key: 'a', body: '1', detail: 'a' }] }));
        await lax.sync.start();
        expect(lax.errors).toEqual([{ source: 's', message: 'Flows: source s: x.yaml: unreadable', startup: true }]);
        expect(lax.sync.get('ok')!.count).toBe(1);
        await lax.sync.addLate(listSource('late', { items: [], fail: new Error('nope') }));
        expect(lax.sync.get('late')!.error).toContain('nope');
        lax.sync.dispose();
    });

    it('two sources with one key: the first added wins even when a watcher reload of the second runs while the first is still loading its first time', async () => {
        const { sync, errors } = harness({ debounce: 1 });
        let release!: () => void;
        const gate = new Promise<void>((resolve) => (release = resolve));
        const one = listSource('one', { items: [{ key: 'same', body: '1', detail: 'one.yaml' }] }, {
            async load() {
                await gate;
                return [{ key: 'same', body: '1', detail: 'one.yaml' }];
            },
        });
        const two = listSource('two', { items: [{ key: 'same', body: '2', detail: 'two.yaml' }] }, { failOnError: false });
        sync.add(one);
        sync.add(two);
        const started = sync.start();
        two.emit();
        await new Promise((resolve) => setTimeout(resolve, 30));
        release();
        await started;
        await new Promise((resolve) => setTimeout(resolve, 30));
        expect(sync.definitionsOf('one').map((d) => d.key)).toEqual(['same']);
        expect(sync.definitionsOf('two')).toEqual([]);
        expect(errors.map((e) => e.source)).toEqual(['two']);
        expect(errors[0].message).toContain('is also defined by source one');
        sync.dispose();
    });

    it('conflicts: a key owned by another code source is a fault naming it; a seed source is not a code owner; reserved and duplicate ids are refused', async () => {
        const { sync, errors } = harness();
        sync.add(listSource('one', { items: [{ key: 'a', body: '1', detail: 'one.yaml' }] }));
        sync.add(listSource('two', { items: [{ key: 'a', body: '2', detail: 'two.yaml' }] }, { failOnError: false }));
        sync.add(listSource('seeds', { items: [{ key: 'a', body: '3', detail: 'seed.yaml' }] }, { mode: 'seed' }));
        await sync.start();
        expect(errors).toEqual([{ source: 'two', message: 'Flows: source two: two.yaml: "a" is also defined by source one (one.yaml)', startup: true }]);
        expect(sync.get('seeds')!.count).toBe(1);
        expect(sync.ownerOf('a')).toEqual({ source: 'one', detail: 'one.yaml' });
        expect(sync.ownerOf('a', 'one')).toBeUndefined();
        expect(() => sync.add(listSource('one', { items: [] }))).toThrow(/already taken/);
        expect(() => sync.add(listSource('code', { items: [] }))).toThrow(/already taken/);
        expect(() => sync.add(listSource('Bad Id', { items: [] }))).toThrow(/needs an id/);
        expect(() => sync.add({ id: 'x', mode: 'nope' as never, load: async () => [] })).toThrow(/unknown mode/);
        await expect(sync.reload('ghost')).rejects.toBeInstanceOf(DefinitionSourceNotFoundError);
        // two items with one key in one source
        const dup = harness();
        dup.sync.add(listSource('d', { items: [{ key: 'a', body: '1', detail: 'x.yaml' }, { key: 'a', body: '2', detail: 'y.yaml' }] }));
        await expect(dup.sync.start()).rejects.toThrow('Flows: source d: y.yaml: duplicate "a" (also in x.yaml)');
    });

    it('a failing apply is a failed load: the previous set stays', async () => {
        let fail = false;
        const sync = new DefinitionSourceSync<Item, string>({
            label: 'Flows',
            resolve: ({ items }) => items.map((i) => ({ key: i.key, hash: sha(i.body), value: i.body, detail: i.detail })),
            apply: () => {
                if (fail) throw new Error('store is down');
            },
        });
        const state = { items: [{ key: 'a', body: '1', detail: 'a' }] };
        sync.add(listSource('s', state));
        await sync.start();
        state.items = [{ key: 'a', body: '2', detail: 'a' }];
        fail = true;
        await expect(sync.reload('s')).rejects.toThrow('store is down');
        expect(sync.definitionsOf('s')[0].value).toBe('1');
    });

    it('the debounce collapses a burst of change signals into one load; dispose and removeGroup stop watching', async () => {
        vi.useFakeTimers();
        const { sync, applied } = harness({ debounce: 500 });
        const state = { items: [{ key: 'a', body: '1', detail: 'a' }] };
        const source = listSource('s', state);
        sync.add(source);
        await sync.start();
        expect(applied).toHaveLength(1);
        state.items = [{ key: 'a', body: '2', detail: 'a' }];
        source.emit();
        await vi.advanceTimersByTimeAsync(300);
        source.emit();
        await vi.advanceTimersByTimeAsync(300);
        source.emit();
        await vi.advanceTimersByTimeAsync(499);
        expect(applied).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(2);
        expect(applied).toHaveLength(2);
        expect(applied[1].diff.changed.map((d) => d.key)).toEqual(['a']);
        const grouped = listSource('g', { items: [{ key: 'z', body: '1', detail: 'z' }] });
        await sync.addLate(grouped, 'plugin-x');
        expect(grouped.watching()).toBe(1);
        await sync.removeGroup('plugin-x');
        expect(grouped.watching()).toBe(0);
        expect(sync.has('g')).toBe(false);
        sync.dispose();
        expect(source.watching()).toBe(0);
    });

    it('a change signalled during the first load is not missed: exactly one extra load, and it sees the change', async () => {
        vi.useFakeTimers();
        const { sync, applied } = harness({ debounce: 500 });
        const state = { items: [{ key: 'a', body: '1', detail: 'a' }] };
        let loads = 0;
        let release!: () => void;
        const gate = new Promise<void>((resolve) => (release = resolve));
        const source = listSource('s', state, {
            async load() {
                loads++;
                const seen = state.items;
                // The first load is slow and has read the old content when the file changes under it
                if (loads === 1) await gate;
                return seen;
            },
        });
        sync.add(source);
        const started = sync.start();
        await vi.advanceTimersByTimeAsync(0);
        // The watcher is already armed while the first load runs
        expect(source.watching()).toBe(1);
        state.items = [{ key: 'a', body: '2', detail: 'a' }];
        source.emit();
        source.emit();
        release();
        await started;
        expect(loads).toBe(1);
        expect(sync.definitionsOf('s')[0].value).toBe('1');
        await vi.advanceTimersByTimeAsync(499);
        expect(loads).toBe(1);
        await vi.advanceTimersByTimeAsync(2);
        expect(loads).toBe(2);
        expect(sync.definitionsOf('s')[0].value).toBe('2');
        expect(applied).toHaveLength(2);
        expect(applied[1].diff.changed.map((d) => d.key)).toEqual(['a']);
        // Nothing else is scheduled
        await vi.advanceTimersByTimeAsync(5000);
        expect(loads).toBe(2);
        sync.dispose();
    });

    it('a failing first load (failOnError) leaves no watcher armed', async () => {
        const { sync } = harness();
        const source = listSource('s', { items: [], fail: new Error('boom') });
        sync.add(source);
        await expect(sync.start()).rejects.toThrow();
        expect(source.watching()).toBe(0);
    });

    it('loads of one source never overlap: signals during a slow load run after it', async () => {
        const { sync, applied } = harness();
        let release!: () => void;
        const gate = new Promise<void>((r) => (release = r));
        let calls = 0;
        sync.add({
            id: 's',
            async load() {
                calls++;
                if (calls === 2) await gate;
                return [{ key: 'a', body: String(calls), detail: 'a' } satisfies Item];
            },
        });
        await sync.start();
        const first = sync.reload('s');
        const second = sync.reload('s');
        await new Promise((r) => setTimeout(r, 10));
        expect(calls).toBe(2);
        release();
        await Promise.all([first, second]);
        expect(calls).toBe(3);
        expect(applied).toHaveLength(3);
    });

    it('works with file items end to end (temp folder): add, edit, remove', async () => {
        const dir = temp();
        put(dir, 'a.flow.yaml', 'one');
        const applied: Array<DefinitionDiff<string>> = [];
        const sync = new DefinitionSourceSync<FileItem, string>({
            label: 'Flows',
            resolve: ({ items }) => items.map((i) => ({ key: i.detail, hash: sha(i.text), value: i.text, detail: i.detail })),
            apply: ({ diff }) => void applied.push(diff),
        });
        sync.add(filesSource(['*.flow.yaml'], { baseDir: dir, extensions: EXT, id: 'f' }));
        await sync.start();
        put(dir, 'b.flow.yaml', 'two');
        put(dir, 'a.flow.yaml', 'uno');
        await sync.reload('f');
        rmSync(join(dir, 'a.flow.yaml'));
        await sync.reload('f');
        expect(applied.map((d) => [d.added.map((x) => x.key), d.changed.map((x) => x.key), d.removed.map((x) => x.key)])).toEqual([[['a.flow.yaml'], [], []], [['b.flow.yaml'], ['a.flow.yaml'], []], [[], [], ['a.flow.yaml']]]);
        sync.dispose();
    });
});
