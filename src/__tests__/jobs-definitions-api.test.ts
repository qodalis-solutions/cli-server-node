/** The definitions API, terminal commands and MCP tools: every route and command once for success and once for its permission; answers asserted field by field. */
import { describe, it, expect, afterEach } from 'vitest';
import request from 'supertest';
import { SYSTEM_CALLER } from '../../plugins/flows/index';
import { protect, runCommand } from './command-test-helpers';
import { SYSTEM_JOBS_CALLER } from '../../plugins/jobs/index';
import { D, V1, startJobs, type Harness } from './jobs-test-helpers';

const open: Harness[] = [];
afterEach(async () => {
    for (const h of open.splice(0)) await h.dispose();
});

const USERS = { reader: ['jobs:read', 'commands:execute'], editor: ['jobs:read', 'jobs:manage', 'jobs:edit', 'commands:execute', 'http:request'], manager: ['jobs:read', 'jobs:manage', 'commands:execute'], author: ['jobs:read', 'jobs:edit', 'commands:execute'], none: ['commands:execute'] };

async function start(options: { flows?: boolean } = {}) {
    const h = await startJobs(options);
    open.push(h);
    const { tokens } = await protect(h.cli, USERS);
    const api = (method: 'get' | 'post' | 'put' | 'delete', path: string, who?: string, body?: object, headers: Record<string, string> = {}) => {
        let r = request(h.cli.app)[method](`${D}${path}`);
        if (who) r = r.set({ Authorization: `Bearer ${tokens[who]}`, ...headers });
        return body ? r.send(body) : r;
    };
    return { h, api, tokens };
}

const def = (name: string, extra: Record<string, unknown> = {}) => ({ name, title: `${name} title`, permissions: ['commands:execute'], run: { type: 'command', commands: ['echo hi'] }, ...extra });
const ONE = (name: string, interval = '1m') => `'${JSON.stringify({ name, interval, permissions: ['commands:execute'], run: { type: 'command', commands: ['echo hi'] } })}'`;
const YAML = (name: string) => `name: ${name}\ninterval: 1m\npermissions: [commands:execute]\nrun:\n  type: command\n  commands: [echo hi]\n`;

describe('definitions API', () => {
    it('job:created, job:updated and job:deleted are published by the API, with the ids the catalog describes', async () => {
        const { h, api } = await start();
        const seen: Array<{ type: string; data: any }> = [];
        h.cli.eventBus.subscribe('job:*', (e) => void seen.push({ type: e.type, data: e.data }));
        const created = await api('post', '', 'editor', { definition: def('evented') });
        expect(created.status).toBe(201);
        const updated = await api('put', '/evented', 'editor', { definition: def('evented', { title: 'new title' }), expectedRevision: 1 });
        expect(updated.status).toBe(200);
        expect((await api('delete', '/evented', 'editor')).status).toBe(204);
        const relevant = seen.filter((e) => ['job:created', 'job:updated', 'job:deleted'].includes(e.type));
        expect(relevant.map((e) => e.type)).toEqual(['job:created', 'job:updated', 'job:deleted']);
        expect(relevant.every((e) => e.data.jobId === 'def:evented')).toBe(true);
        const { JOBS_EVENTS, JOB_DEFINITION_EVENTS } = await import('../../plugins/jobs/events');
        const declared = [...JOBS_EVENTS, ...JOB_DEFINITION_EVENTS].map((x) => x.type);
        for (const type of ['job:created', 'job:updated', 'job:deleted', 'job:source-error']) expect(declared).toContain(type);
    });

    it('create, list, get, update, test, versions, restore, delete: the answers of section 17, field by field', async () => {
        const { api } = await start();
        const created = await api('post', '', 'editor', { definition: def('nightly', { schedule: '0 3 * * *', timeZone: 'Europe/Bucharest', enabled: true }) });
        expect(created.status).toBe(201);
        expect(Object.keys(created.body).sort()).toEqual(['definition', 'definitionVersion', 'enabled', 'id', 'kind', 'name', 'origin', 'revision']);
        expect(created.body).toMatchObject({ id: 'def:nightly', name: 'nightly', origin: 'ui', kind: 'command', revision: 1, enabled: true, definitionVersion: 1 });
        expect(created.body.definition).toEqual({ name: 'nightly', title: 'nightly title', enabled: true, schedule: '0 3 * * *', timeZone: 'Europe/Bucharest', permissions: ['commands:execute'], run: { type: 'command', commands: ['echo hi'] } });

        for (const id of ['nightly', 'def:nightly', encodeURIComponent('def:nightly')]) {
            const got = await api('get', `/${id}`, 'reader');
            expect(got.status).toBe(200);
            expect(got.body).toMatchObject({ id: 'def:nightly', revision: 1, origin: 'ui' });
        }
        const list = await api('get', '?size=10', 'reader');
        expect(list.body.total).toBe(1);
        expect(list.body.items[0]).toEqual({ id: 'def:nightly', name: 'nightly', title: 'nightly title', enabled: true, origin: 'ui', kind: 'command', revision: 1, definitionVersion: 1 });
        expect((await api('get', '?q=NIGHT', 'reader')).body.total).toBe(1);
        expect((await api('get', '?q=zzz', 'reader')).body).toEqual({ items: [], total: 0 });

        const updated = await api('put', '/nightly', 'editor', { definition: def('nightly', { title: 'Two' }), expectedRevision: 1 });
        expect(updated.status).toBe(200);
        expect(updated.body).toMatchObject({ revision: 2, definitionVersion: 2, id: 'def:nightly' });
        expect(updated.body.definition.title).toBe('Two');
        const stale = await api('put', '/nightly', 'editor', { definition: def('nightly'), expectedRevision: 1 });
        expect(stale.status).toBe(409);
        expect(stale.body).toEqual({ error: 'conflict', message: expect.any(String), revision: 2 });

        const tested = await api('post', '/nightly/test', 'editor', {});
        expect(tested.status).toBe(200);
        expect(Object.keys(tested.body).sort()).toEqual(['duration', 'logs', 'status']);
        expect(tested.body).toMatchObject({ status: 'completed', duration: expect.any(Number) });
        expect(tested.body.logs).toEqual([expect.objectContaining({ level: 'info', message: '$ echo hi', timestamp: expect.any(String) }), expect.objectContaining({ message: 'hi' })]);
        const failing = await api('post', '', 'editor', { definition: def('failing', { run: { type: 'command', commands: ['boom'] } }) });
        expect(failing.status).toBe(201);
        const failed = await api('post', '/failing/test', 'editor', {});
        expect(failed.body).toMatchObject({ status: 'failed', error: 'command failed: boom (exit code 1)' });

        const versions = await api('get', '/nightly/versions', 'reader');
        expect(versions.body).toEqual({ items: [{ version: 2, savedAt: expect.any(String), savedBy: expect.any(String) }, { version: 1, savedAt: expect.any(String), savedBy: expect.any(String) }], total: 2 });
        const one = await api('get', '/nightly/versions/1', 'reader');
        expect(one.body).toMatchObject({ version: 1, definition: { name: 'nightly', title: 'nightly title' } });
        expect((await api('get', '/nightly/versions/9', 'reader')).status).toBe(404);
        const restored = await api('post', '/nightly/versions/1/restore', 'editor', {});
        expect(restored.status).toBe(200);
        expect(restored.body).toMatchObject({ revision: 3, definitionVersion: 3 });
        expect(restored.body.definition.title).toBe('nightly title');

        expect((await api('delete', '/nightly', 'editor')).status).toBe(204);
        expect((await api('get', '/nightly', 'reader')).status).toBe(404);
        expect((await api('put', '/nightly', 'editor', { definition: def('nightly'), expectedRevision: 1 })).status).toBe(404);
    });

    it('every route answers 403 without its permission (reads need jobs:read, writes of a definition jobs:edit, tests jobs:manage)', async () => {
        const { api } = await start();
        await api('post', '', 'editor', { definition: def('x') });
        const reads: Array<[Parameters<typeof api>[0], string, object?]> = [
            ['get', ''],
            ['get', '/x'],
            ['get', '/x/versions'],
            ['get', '/x/versions/1'],
            ['get', '/schema'],
            ['post', '/yaml/check', { yaml: YAML('y') }],
            ['post', '/yaml', { ids: ['x'] }],
        ];
        for (const [method, path, body] of reads) {
            expect((await api(method, path, 'none', body)).status, `${method} ${path} as none`).toBe(403);
            expect((await api(method, path, 'reader', body)).status, `${method} ${path} as reader`).toBe(200);
        }
        const writes: Array<[Parameters<typeof api>[0], string, object?]> = [
            ['post', '', { definition: def('z') }],
            ['put', '/x', { definition: def('x'), expectedRevision: 1 }],
            ['delete', '/x'],
            ['post', '/x/test', {}],
            ['post', '/x/versions/1/restore', {}],
            ['post', '/import', { yaml: YAML('imp') }],
        ];
        for (const [method, path, body] of writes) {
            const refused = await api(method, path, 'reader', body);
            expect(refused.status, `${method} ${path} as reader`).toBe(403);
            expect(refused.body.error).toContain(path.endsWith('/test') ? 'jobs:manage' : 'jobs:edit');
        }
        // jobs:manage alone cannot write a definition; jobs:edit alone can write but not test
        for (const [method, path, body] of writes.filter(([, p]) => !p.endsWith('/test'))) {
            expect((await api(method, path, 'manager', body)).status, `${method} ${path} as manager`).toBe(403);
        }
        expect((await api('post', '', 'author', { definition: def('by-author') })).status).toBe(201);
        expect((await api('post', '/by-author/test', 'author', {})).status).toBe(403);
        expect((await api('post', '/x/test', 'manager', {})).status).not.toBe(403);
        expect((await api('get', '/x')).status).toBe(401);
    });

    it('a job named test is written with jobs:edit like any other: only POST .../<name>/test is a test run', async () => {
        const { api } = await start();
        expect((await api('post', '', 'author', { definition: def('test') })).status).toBe(201);
        const saved = await api('get', '/test', 'reader');
        expect(saved.status).toBe(200);
        expect((await api('put', '/test', 'author', { definition: def('test'), expectedRevision: saved.body.revision })).status).toBe(200);
        expect((await api('put', '/test', 'manager', { definition: def('test'), expectedRevision: 2 })).status).toBe(403);
        expect((await api('delete', '/test', 'manager')).status).toBe(403);
        expect((await api('delete', '/test', 'author')).status).toBe(204);
    });

    it('answers a body that is not an object, a missing field and an unknown version with the error shape', async () => {
        const { api } = await start();
        const noDefinition = await api('post', '', 'editor', {});
        expect(noDefinition.status).toBe(400);
        expect(noDefinition.body).toMatchObject({ error: 'invalid_field', field: 'definition' });
        const invalid = await api('post', '', 'editor', { definition: { name: 'a', schedule: 'x', run: { type: 'command', commands: [] } } });
        expect(invalid.status).toBe(400);
        expect(invalid.body.error).toBe('invalid_definition');
        expect(invalid.body.issues.map((i: any) => [i.code, i.field])).toEqual([['invalid_field', 'schedule'], ['missing_field', 'run.commands']]);
        expect(invalid.body.issues[0]).toMatchObject({ severity: 'error', message: expect.stringContaining('cron') });
        expect((await api('get', '?page=0', 'reader')).status).toBe(400);
        expect((await request((await start()).h.cli.app).post(D).set('content-type', 'application/json').send('{ nope')).status).toBeGreaterThanOrEqual(400);
    });

    it('permission_escalation: an editor may not grant what they lack (403, with the permissions)', async () => {
        const { api } = await start();
        const refused = await api('post', '', 'editor', { definition: def('e', { permissions: ['commands:execute', 'flows:admin'] }) });
        expect(refused.status).toBe(403);
        expect(refused.body).toMatchObject({ error: 'permission_escalation', permissions: ['flows:admin'], field: 'permissions' });
        const root = await api('post', '', 'root' as never, { definition: def('e', { permissions: ['commands:execute', 'flows:admin'] }) });
        expect(root.status).toBe(201);
    });

    it('GET /schema: the schema of one job, the kinds with their settings, and an ETag that 304s', async () => {
        const { api } = await start();
        const res = await api('get', '/schema', 'reader');
        expect(res.status).toBe(200);
        expect(res.headers.etag).toMatch(/^"[A-Za-z0-9_-]{22}"$/);
        expect(res.body.kinds.map((k: any) => [k.type, k.available])).toEqual([['command', true], ['http', true], ['flow', false]]);
        expect(res.body.kinds[0]).toMatchObject({ title: 'Command', configSchema: { required: ['commands'], properties: { commands: { type: 'array' }, continueOnError: { type: 'boolean' } } } });
        expect(Object.keys(res.body.kinds[1].configSchema.properties)).toEqual(['method', 'url', 'headers', 'body', 'expectStatus']);
        expect(res.body.$schema).toContain('2020-12');
        expect(res.body.required).toEqual(['name', 'run']);
        expect(Object.keys(res.body.properties)).toEqual(['name', 'title', 'description', 'enabled', 'schedule', 'time_zone', 'interval', 'on_event', 'filter', 'permissions', 'params', 'run', 'retry', 'timeout', 'overlap', 'notify_on_failure', 'group', 'tags']);
        expect(res.body.properties.run.oneOf.map((r: any) => r.properties.type.const)).toEqual(['command', 'http']);
        expect(res.body.properties.run.oneOf[0].properties.continue_on_error).toEqual({ type: 'boolean', title: 'Continue when a command fails' });
        const again = await api('get', '/schema', 'reader', undefined, { 'If-None-Match': res.headers.etag });
        expect(again.status).toBe(304);
    });

    it('with flows installed the schema lists flow and every action step type (messaging.send, jobs.trigger, action.publishEvent), not control, trigger, action.command or action.http', async () => {
        const { api, h } = await start({ flows: true });
        const kinds = (await api('get', '/schema', 'reader')).body.kinds as Array<{ type: string; available: boolean; title: string; configSchema: any }>;
        expect(kinds.map((k) => k.type)).toEqual(expect.arrayContaining(['command', 'http', 'flow', 'jobs.trigger']));
        expect(kinds.find((k) => k.type === 'flow')!.available).toBe(true);
        expect(kinds.some((k) => /^(trigger|control)\./.test(k.type) || k.type === 'action.command' || k.type === 'action.http')).toBe(false);
        expect(kinds.find((k) => k.type === 'action.publishEvent')).toMatchObject({ available: true, title: 'Publish an event' });
        expect(kinds.find((k) => k.type === 'jobs.trigger')!.configSchema.properties.job).toBeDefined();
        void h;
    });

    it('YAML: check answers { jobs, errors }, export answers { yaml } for a definition or ids, import answers { definitions }', async () => {
        const { api } = await start();
        const ok = await api('post', '/yaml/check', 'reader', { yaml: YAML('a') });
        expect(ok.body).toEqual({ jobs: [{ name: 'a', definition: { name: 'a', interval: '1m', permissions: ['commands:execute'], run: { type: 'command', commands: ['echo hi'] } }, line: 1, issues: [] }], errors: [] });
        const bad = await api('post', '/yaml/check', 'reader', { yaml: 'name: a\nbogus: 1\n' });
        expect(bad.body.jobs).toEqual([]);
        expect(bad.body.errors).toEqual([{ line: 2, column: 1, code: 'unknown_key', message: 'bogus is not a key of a job' }]);
        expect((await api('post', '/yaml/check', 'reader', { yaml: 5 })).status).toBe(400);

        const exported = await api('post', '/yaml', 'reader', { definition: def('b', { schedule: '0 3 * * *' }) });
        expect(exported.body).toEqual({ yaml: 'name: b\ntitle: b title\nschedule: 0 3 * * *\npermissions: [commands:execute]\nrun:\n  type: command\n  commands: [echo hi]\n' });

        const imported = await api('post', '/import', 'editor', { yaml: `${YAML('i1')}---\n${YAML('i2')}` });
        expect(imported.status).toBe(201);
        expect(imported.body.definitions.map((d: any) => [d.name, d.origin, d.revision, d.kind])).toEqual([['i1', 'ui', 1, 'command'], ['i2', 'ui', 1, 'command']]);
        expect((await api('post', '/yaml', 'reader', { ids: ['i1', 'def:i2'] })).body.yaml).toContain('---\nname: i2');
        const taken = await api('post', '/import', 'editor', { yaml: YAML('i1') });
        expect(taken.status).toBe(409);
        expect(taken.body.error).toBe('name_taken');
        const over = await api('post', '/import', 'editor', { yaml: YAML('i1').replace('1m', '2m'), overwrite: true });
        expect(over.body.definitions[0]).toMatchObject({ revision: 2, definitionVersion: 2 });
        const broken = await api('post', '/import', 'editor', { yaml: 'name: n\nrun:\n  type: nope\n' });
        expect(broken.status).toBe(400);
        expect(broken.body).toMatchObject({ error: 'invalid_yaml', errors: [{ line: 3, column: 9, code: 'invalid_field' }] });
        expect((await api('get', '/n', 'reader')).status).toBe(404);
        const big = await api('post', '/import', 'editor', { yaml: `name: n\n# ${'x'.repeat(300 * 1024)}\n` });
        expect(big.status).toBe(413);
    });

    it('the jobs list and detail answers carry origin, kind and definitionVersion', async () => {
        const { api, h, tokens } = await start();
        h.jobs.scheduler.register({ executeAsync: async () => undefined }, { id: 'code-job', name: 'Code job', interval: '1h' });
        await api('post', '', 'editor', { definition: def('rt') });
        const list = (await request(h.cli.app).get(`${V1}/jobs`).set({ Authorization: `Bearer ${tokens.reader}` })).body as Array<Record<string, unknown>>;
        expect(list.find((j) => j.id === 'def:rt')).toMatchObject({ origin: 'ui', kind: 'command', definitionVersion: 1 });
        const code = list.find((j) => j.id === 'code-job')!;
        expect(code.origin).toBe('code');
        expect(code.kind).toBeUndefined();
        const detail = await request(h.cli.app).get(`${V1}/jobs/${encodeURIComponent('def:rt')}`).set({ Authorization: `Bearer ${tokens.reader}` });
        expect(detail.body).toMatchObject({ id: 'def:rt', origin: 'ui', kind: 'command', definitionVersion: 1 });
    });
});

describe('terminal commands', () => {
    const root = new WeakMap<Harness, string>();
    const run = (h: Harness, line: string) => runCommand(h.cli, line, root.get(h));

    it('jobs list and jobs definitions list, show, create, update, versions, restore, test, check, import, export, delete', async () => {
        const { h, tokens } = await start();
        root.set(h, tokens.root);
        const created = await run(h, `jobs definitions create --definition ${ONE('term')}`);
        expect(created.exitCode).toBe(0);
        expect(created.plain).toContain('term created.');
        const listed = await run(h, 'jobs definitions list');
        expect(listed.plain).toMatch(/term\s*\|\s*\|\s*command\s*\|\s*ui\s*\|\s*enabled/);
        expect((await run(h, 'jobs definitions')).plain).toContain('term');
        const shown = await run(h, 'jobs definitions show term --json');
        expect(JSON.parse(shown.plain)).toMatchObject({ id: 'def:term', origin: 'ui', revision: 1 });
        expect((await run(h, 'jobs definitions show term --yaml')).plain).toContain('interval: 1m');
        expect((await run(h, `jobs definitions update term --definition ${ONE('term', '5m')}`)).plain).toContain('term updated (revision 2, version 2).');
        const versions = await run(h, 'jobs definitions versions term --json');
        expect(JSON.parse(versions.plain).total).toBe(2);
        expect((await run(h, 'jobs definitions restore term 1')).plain).toContain('term restored from version 1 (now version 3).');
        const tested = await run(h, 'jobs definitions test term');
        expect(tested.exitCode).toBe(0);
        expect(tested.plain).toMatch(/\$ echo hi[\s\S]*Test run: completed in \d+ ms/);
        expect((await run(h, `jobs definitions check --definition ${ONE('c')}`)).plain).toContain('1 job(s) read, no problems.');
        const bad = await run(h, `jobs definitions check --definition '{"name":"x","zzz":1}'`);
        expect(bad.exitCode).toBe(1);
        expect(bad.plain).toMatch(/1:\d+ unknown_key zzz is not a key of a job/);
        expect((await run(h, `jobs definitions import --definition ${ONE('imp')}`)).plain).toContain('imp imported (revision 1).');
        expect((await run(h, 'jobs definitions export imp')).plain).toContain('name: imp');
        const noYes = await run(h, 'jobs definitions delete imp');
        expect(noYes.exitCode).toBe(1);
        expect(noYes.plain).toContain('add --yes');
        expect((await run(h, 'jobs definitions delete imp --yes')).plain).toContain('imp deleted.');
        expect(await h.jobs.definitions.get(SYSTEM_JOBS_CALLER, 'imp').then(() => true, () => false)).toBe(false);
        expect((await run(h, 'jobs list')).plain).toContain('def:term');
    });

    it('a command with a missing name or a failing job exits 1 with its message', async () => {
        const { h, tokens } = await start();
        root.set(h, tokens.root);
        expect((await run(h, 'jobs definitions show')).exitCode).toBe(1);
        expect((await run(h, 'jobs definitions show ghost')).plain).toContain('job not found');
        await h.jobs.definitions.create(SYSTEM_JOBS_CALLER, { definition: def('boomer', { run: { type: 'command', commands: ['boom'] } }) });
        const failed = await run(h, 'jobs definitions test boomer');
        expect(failed.exitCode).toBe(1);
        expect(failed.plain).toContain('Test run: failed');
    });

    it('every command needs its permission: jobs:read for reads, jobs:edit for writes, jobs:manage for tests', async () => {
        const { h, tokens } = await start();
        await h.jobs.definitions.create(SYSTEM_JOBS_CALLER, { definition: def('perm') });
        const as = (who: string, line: string) => runCommand(h.cli, line, tokens[who]);
        for (const line of ['jobs definitions list', 'jobs definitions show perm', 'jobs definitions versions perm', 'jobs definitions export perm', `jobs definitions check --definition ${ONE('a')}`]) {
            const refused = await as('none', line);
            expect(refused.status, line).toBe(403);
            expect(refused.body.error, line).toContain('jobs:read');
            expect((await as('reader', line)).status, line).toBe(200);
        }
        const testLine = 'jobs definitions test perm';
        const refusedTest = await as('reader', testLine);
        expect(refusedTest.status).toBe(403);
        expect(refusedTest.body.error).toContain('jobs:manage');
        for (const line of ['jobs definitions delete perm --yes', 'jobs definitions restore perm 1', `jobs definitions create --definition ${ONE('b')}`, `jobs definitions update perm --definition ${ONE('perm')}`, `jobs definitions import --definition ${ONE('c')}`]) {
            const refused = await as('reader', line);
            expect(refused.status, line).toBe(403);
            expect(refused.body.error, line).toContain('jobs:edit');
        }
        expect((await as('editor', 'jobs definitions test perm')).exitCode).toBe(0);
    });
});

describe('MCP tools', () => {
    it('the tools, their permissions and what they answer', async () => {
        const { h } = await start({ flows: true });
        const tools = h.jobs.mcpProviders[0].getTools();
        expect(tools.map((t) => [t.name, t.requiredPermissions[0]])).toEqual([
            ['jobs_definitions_list', 'jobs:read'],
            ['jobs_definitions_get', 'jobs:read'],
            ['jobs_definitions_schema', 'jobs:read'],
            ['jobs_definitions_check_yaml', 'jobs:read'],
            ['jobs_definitions_save', 'jobs:edit'],
            ['jobs_definitions_delete', 'jobs:edit'],
            ['jobs_definitions_test', 'jobs:manage'],
        ]);
        const by = (name: string) => tools.find((t) => t.name === name)!;
        const ctx = { auth: { userId: 'u', userName: 'ann', permissions: ['jobs:read', 'jobs:manage', 'jobs:edit', 'commands:execute'] } };
        const saved = await by('jobs_definitions_save').call({ definition: def('m') }, ctx);
        expect(saved.isError).toBe(false);
        expect(saved.structured).toMatchObject({ id: 'def:m', revision: 1 });
        const yamlSaved = await by('jobs_definitions_save').call({ yaml: YAML('m').replace('1m', '2m') }, ctx);
        expect(yamlSaved.structured).toMatchObject({ revision: 2, definitionVersion: 2 });
        expect((await by('jobs_definitions_save').call({ yaml: 'name: m\nbogus: 1\n' }, ctx)).structured).toMatchObject({ error: 'invalid_yaml' });
        expect((await by('jobs_definitions_list').call({}, ctx)).structured).toMatchObject({ total: 1 });
        expect((await by('jobs_definitions_get').call({ name: 'm', yaml: true }, ctx)).structured).toMatchObject({ name: 'm', yaml: expect.stringContaining('interval: 2m') });
        expect((await by('jobs_definitions_schema').call({}, ctx)).structured!.kinds).toBeDefined();
        expect((await by('jobs_definitions_check_yaml').call({ yaml: YAML('q') }, ctx)).structured).toMatchObject({ errors: [] });
        expect((await by('jobs_definitions_test').call({ name: 'm' }, ctx)).structured).toMatchObject({ status: 'completed' });
        const refused = await by('jobs_definitions_save').call({ definition: def('n', { permissions: ['flows:admin'] }) }, ctx);
        expect(refused.isError).toBe(true);
        expect(refused.structured).toMatchObject({ error: 'permission_escalation' });
        expect((await by('jobs_definitions_delete').call({ name: 'm' }, ctx)).isError).toBe(false);
        expect((await by('jobs_definitions_get').call({ name: 'm' }, ctx)).isError).toBe(true);
        void SYSTEM_CALLER;
    });
});
