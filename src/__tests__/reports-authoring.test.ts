/** The authoring commands of `reports` (create, edit, set, params, datasets, blocks, import, definition, duplicate, rm, preview, schedules add...) and their pure helpers. */
import { describe, it, expect, afterEach } from 'vitest';
import request from 'supertest';
import type { CliPromptAnswer } from '@qodalis/cli-server-abstractions';
import { ADMIN, sampleReport, startReports, type Harness } from './reports/reports-test-helpers';
import { InMemoryFileStorageProvider } from '@qodalis/cli-server-plugin-filesystem';
import { protect, runCommand, runInteractive } from './command-test-helpers';
import {
    flagGroups,
    moveBlock,
    parseColumnSpec,
    parseCondition,
    parseOptions,
    parseOrder,
    parseParamDef,
    scanFlags,
    suggestBlocks,
} from '../../plugins/reports/authoring';
import type { ReportBlock } from '../../plugins/reports/model';

const FAKE_MESSAGING = { send: async () => ({ id: 'm1', status: 'sent' }), supportsAttachments: () => true, registerTemplate: () => undefined } as never;
const harnesses: Harness[] = [];
const disposables: Array<() => void> = [];
afterEach(async () => {
    while (disposables.length) disposables.pop()!();
    while (harnesses.length) await harnesses.pop()!.dispose();
});
async function start(options: Parameters<typeof startReports>[1] = {}) {
    const h = await startReports('memory', options);
    harnesses.push(h);
    return h;
}
/** Runs a command that must succeed; its output is the failure message. */
async function ok(h: Harness, line: string) {
    const r = await runCommand(h.cli, line);
    expect(r.exitCode, r.plain).toBe(0);
    return r;
}
const get = async (h: Harness, id: string) => (await request(h.cli.app).get(`${ADMIN}/${id}`)).body;

type Rule = [RegExp, unknown | ((p: any) => unknown)];
/** Answers prompts by message: the first matching rule, else the default (the first option of a select, no for a confirm). */
function answers(rules: Rule[]): (p: any) => CliPromptAnswer {
    return (p) => {
        for (const [re, v] of rules) {
            if (!re.test(p.message)) continue;
            const value = typeof v === 'function' ? (v as (p: any) => unknown)(p) : v;
            return { value };
        }
        if (p.kind === 'select') return { value: p.default ?? p.options[0].value };
        if (p.kind === 'multiselect') return { value: p.default ?? [] };
        if (p.kind === 'confirm') return { value: p.default ?? false };
        return { value: p.default ?? '' };
    };
}
const byLabel = (re: RegExp) => (p: any) => p.options.find((o: any) => re.test(o.label)).value;

describe('flag scanning and the text forms', () => {
    it('scanFlags: values, =, switches never swallow a word, repeats', () => {
        expect(scanFlags('reports create --id a --yes --param-def x:string --param-def=y:integer:3 --title "A B"')).toEqual([
            { name: 'id', value: 'a' },
            { name: 'yes', value: true },
            { name: 'param-def', value: 'x:string' },
            { name: 'param-def', value: 'y:integer:3' },
            { name: 'title', value: 'A B' },
        ]);
        expect(scanFlags('reports rm sales --yes')).toEqual([{ name: 'yes', value: true }]);
    });

    it('flagGroups: the flags after --dataset belong to it', () => {
        const g = flagGroups(scanFlags('--title T --dataset a --source x --dataset b --source y'), 'dataset');
        expect(g.before).toEqual([{ name: 'title', value: 'T' }]);
        expect(g.groups.map((x) => [x.id, x.flags.map((f) => f.value)])).toEqual([['a', ['x']], ['b', ['y']]]);
    });

    it('parseParamDef: types, defaults, required, enum options; usage errors', () => {
        expect(parseParamDef('range:dateRange:last-30-days')).toMatchObject({ key: 'range', type: 'dateRange', default: 'last-30-days', label: 'Range' });
        expect(parseParamDef('limit*:integer:10')).toMatchObject({ key: 'limit', required: true, default: 10 });
        expect(parseParamDef('status:enum:open', 'open,closed=Done')).toMatchObject({ default: 'open', options: [{ value: 'open', label: 'open' }, { value: 'closed', label: 'Done' }] });
        expect(parseParamDef('tags:multiEnum:a,b', 'a,b,c').default).toEqual(['a', 'b']);
        expect(parseParamDef('since:datetime:2026-12-01T10:00:00Z').default).toBe('2026-12-01T10:00:00Z');
        expect(() => parseParamDef('x')).toThrow(/key:type/);
        expect(() => parseParamDef('x:nope')).toThrow(/type is one of/);
        expect(() => parseParamDef('x:enum')).toThrow(/options/);
        expect(parseOptions('a=Alpha, b')).toEqual([{ value: 'a', label: 'Alpha' }, { value: 'b', label: 'b' }]);
    });

    it('parseColumnSpec, parseOrder and parseCondition', () => {
        expect(parseColumnSpec('total:sum:revenue')).toEqual({ column: 'total', aggregate: 'sum', as: 'revenue' });
        expect(parseColumnSpec('created_at:month')).toEqual({ column: 'created_at', bucket: 'month' });
        expect(() => parseColumnSpec('x:bogus')).toThrow(/aggregate/);
        expect(parseOrder('day:desc')).toEqual({ column: 'day', desc: true });
        const params = [{ key: 'range', label: 'Range', type: 'dateRange' as const }, { key: 'kinds', label: 'Kinds', type: 'multiEnum' as const }];
        expect(parseCondition('created_at inRange @range', params)).toEqual({ column: 'created_at', op: 'inRange', value: { param: 'range' } });
        expect(parseCondition('kind in @kinds', params).value).toEqual({ param: 'kinds' });
        expect(parseCondition('kind in a,b')).toEqual({ column: 'kind', op: 'in', value: ['a', 'b'] });
        expect(parseCondition('amount >= 10')).toEqual({ column: 'amount', op: '>=', value: 10 });
        expect(parseCondition('name contains 12')).toEqual({ column: 'name', op: 'contains', value: '12' });
        expect(parseCondition('deleted_at isNull')).toEqual({ column: 'deleted_at', op: 'isNull' });
        expect(parseCondition('amount between 1,5').value).toEqual([1, 5]);
        expect(() => parseCondition('a ~ 1')).toThrow(/operator/);
        expect(() => parseCondition('a = @missing', params)).toThrow(/no parameter/);
    });

    it('suggestBlocks: a stat for one value, a line for a date and a number, bars for a category, a table for each', () => {
        const blocks = suggestBlocks([
            { id: 'total', columns: [{ key: 'amount', type: 'number' }], rowCount: 1 },
            { id: 'daily', columns: [{ key: 'day', type: 'datetime' }, { key: 'amount', type: 'number' }], rowCount: 30 },
            { id: 'byKind', columns: [{ key: 'kind', type: 'string' }, { key: 'n', type: 'integer' }], rowCount: 4 },
            { id: 'names', columns: [{ key: 'name', type: 'string' }], rowCount: 4 },
        ]);
        expect(blocks.map((b) => `${b.id}:${b.type}`)).toEqual(['total-stat:stat', 'total-table:table', 'daily-chart:chart', 'daily-table:table', 'byKind-chart:chart', 'byKind-table:table', 'names-table:table']);
        expect(blocks[0]).toMatchObject({ value: 'amount', aggregate: 'first' });
        expect((blocks[2] as any).chart).toMatchObject({ kind: 'line', x: 'day', bucket: 'day', series: [{ column: 'amount' }] });
        expect((blocks[4] as any).chart).toMatchObject({ kind: 'bar', x: 'kind' });
        expect(suggestBlocks([{ id: 'a', columns: [], rowCount: 0 }], ['a-table']).map((b) => b.id)).toEqual(['a-table2']);
    });

    it('moveBlock: to, before, after; unknown ids', () => {
        const blocks = ['a', 'b', 'c'].map((id) => ({ id, type: 'text', markdown: id })) as ReportBlock[];
        expect(moveBlock(blocks, 'c', { to: 0 }).map((b) => b.id)).toEqual(['c', 'a', 'b']);
        expect(moveBlock(blocks, 'a', { after: 'b' }).map((b) => b.id)).toEqual(['b', 'a', 'c']);
        expect(moveBlock(blocks, 'a', { before: 'c' }).map((b) => b.id)).toEqual(['b', 'a', 'c']);
        expect(() => moveBlock(blocks, 'x', { to: 0 })).toThrow(/no block/);
        expect(() => moveBlock(blocks, 'a', { before: 'x' })).toThrow(/no block/);
    });
});

describe('reports create without prompts', () => {
    it('saves a full definition from flags (parameter, dataset, suggested blocks) and it runs', async () => {
        const h = await start();
        const res = await runCommand(h.cli, 'reports create --id sales --title Sales --category Finance --param-def range*:dateRange:last-30-days --provider data-explorer --source main --query "select day, amount from sales where day >= @range_from" --yes', undefined, { outputVersion: 2 });
        expect(res.exitCode).toBe(0);
        expect(res.plain).toContain('reports run sales');
        const def = await get(h, 'sales');
        expect(def).toMatchObject({ id: 'sales', title: 'Sales', category: 'Finance', origin: 'ui', version: 1 });
        expect(def.parameters[0]).toMatchObject({ key: 'range', type: 'dateRange', required: true, default: 'last-30-days' });
        expect(def.datasets[0]).toMatchObject({ id: 'data', source: { provider: 'data-explorer', source: 'main' } });
        expect(def.blocks.map((b: any) => b.type)).toEqual(['chart', 'table']);
        expect(res.plain).toContain('the first 2 rows');
        const run = await runCommand(h.cli, 'reports run sales');
        expect(run.exitCode).toBe(0);
        expect(run.plain).toContain('amount');
    });

    it('--dataset groups, --block groups, --no-preview and a visual dataset with every builder flag', async () => {
        const h = await start();
        const line =
            'reports create --id orders --title Orders --param-def range:dateRange:last-7-days --dataset revenue --provider data-explorer --source main --table orders --column created_at:day:day --column total:sum:revenue ' +
            '--where "created_at inRange @range" --where "total > 0" --order day --limit 100 --dataset recent --provider data-explorer --source main --query "select 1 as n" ' +
            '--block rev-line --type chart --on revenue --kind bar --x day --y revenue --block-title Revenue --width 6 --block rows --type table --on recent --columns day --no-preview --yes';
        const res = await ok(h, line);
        expect(res.plain).not.toContain('the first');
        const def = await get(h, 'orders');
        expect(def.datasets[0].source.model).toEqual({
            from: { table: 'orders' },
            columns: [{ column: 'created_at', bucket: 'day', as: 'day' }, { column: 'total', aggregate: 'sum', as: 'revenue' }],
            where: [{ column: 'created_at', op: 'inRange', value: { param: 'range' } }, { column: 'total', op: '>', value: 0 }],
            orderBy: [{ column: 'day' }],
            limit: 100,
        });
        expect(def.datasets[1]).toMatchObject({ id: 'recent', source: { query: 'select 1 as n' } });
        expect(def.blocks).toEqual([
            { id: 'rev-line', type: 'chart', dataset: 'revenue', chart: { kind: 'bar', x: 'day', series: [{ column: 'revenue' }], bucket: 'day' }, title: 'Revenue', width: 6 },
            { id: 'rows', type: 'table', dataset: 'recent', columns: ['day'] },
        ].map((b) => JSON.parse(JSON.stringify(b))));
        const sql = h.explorer.calls[0].query;
        expect(sql).toContain('SUM(');
    });

    it('--no-blocks leaves the report without blocks', async () => {
        const h = await start();
        await ok(h, 'reports create --id plain --title Plain --provider data-explorer --source main --query "select 1" --no-blocks --no-preview --yes');
        expect((await get(h, 'plain')).blocks).toEqual([]);
    });

    it('a missing required value is a usage error naming the flag', async () => {
        const h = await start();
        const run = async (line: string) => runCommand(h.cli, line);
        expect((await run('reports create --title T --yes')).plain).toMatch(/--id is required/);
        expect((await run('reports create --id t --yes')).plain).toMatch(/--title is required/);
        expect((await run('reports create --id t --title T --source main --yes')).plain).toMatch(/--provider is required/);
        expect((await run('reports create --id t --title T --provider data-explorer --yes')).plain).toMatch(/--source is required/);
        expect((await run('reports create --id t --title T --provider data-explorer --source main --yes')).plain).toMatch(/--query .* --table with --column/);
        expect((await run('reports create --id t --title T --provider data-explorer --source main --table orders --yes')).plain).toMatch(/--column is required/);
        // no --yes and nobody to ask: the framework names the flag
        const noYes = await runCommand(h.cli, 'reports create --id t --title T --provider data-explorer --source main --query "select 1" --no-blocks --no-preview');
        expect(noYes.exitCode).toBe(1);
        expect(noYes.plain).toMatch(/--yes/);
        expect((await runCommand(h.cli, 'reports list --json')).text).not.toContain('"id": "t"');
    });

    it('wrong values: bad id, unknown provider, source, column, type, a definition error prints its path', async () => {
        const h = await start();
        const run = (line: string) => runCommand(h.cli, line);
        expect((await run('reports create --id BAD! --title T --yes')).plain).toMatch(/--id: use lower case/);
        expect((await run('reports create --id t --title T --provider nope --yes')).plain).toMatch(/--provider must be one of: data-explorer, code/);
        expect((await run('reports create --id t --title T --provider data-explorer --source zzz --yes')).plain).toMatch(/--source must be one of/);
        expect((await run('reports create --id t --title T --provider data-explorer --source main --table orders --column nope --yes')).plain).toMatch(/no column "nope"/);
        expect((await run('reports create --id t --title T --param-def x:nope --yes')).plain).toMatch(/type is one of/);
        const bad = await run('reports create --id t --title T --provider data-explorer --source main --query "select 1" --block b --type table --on missing --no-preview --yes');
        expect(bad.exitCode).toBe(1);
        expect(bad.plain).toMatch(/--on must be one of: data/);
        const path = await run('reports create --id t --title T --provider data-explorer --source main --query "select 1" --block b --type text --markdown "x" --block-title "" --width 99 --no-preview --yes');
        expect(path.plain).toMatch(/blocks\[0\]\.width: width is a whole number from 1 to 12|--width: a whole number/);
    });

    it('requiredPermission through the flag: any value, none clears; --query-file needs the filesystem storage', async () => {
        const h = await start({ configure: (b) => void b.useFileReader(() => async (path) => (path === '/q.sql' ? 'select 42 as answer' : Promise.reject(new Error('not found'))) ) });
        await ok(h, 'reports create --id q --title Q --required-permission custom:thing --provider data-explorer --source main --query-file /q.sql --no-blocks --no-preview --yes');
        const def = await get(h, 'q');
        expect(def.requiredPermission).toBe('custom:thing');
        expect(def.datasets[0].source.query).toBe('select 42 as answer');
        await ok(h, 'reports set q --required-permission none');
        expect((await get(h, 'q')).requiredPermission).toBeUndefined();
        const h2 = await start();
        expect((await runCommand(h2.cli, 'reports create --id q --title Q --provider data-explorer --source main --query-file /q.sql --yes')).plain).toMatch(/filesystem plugin/);
    });

    it('needs reports:write', async () => {
        const h = await start();
        const { plugin, tokens } = await protect(h.cli, { reader: ['commands:execute', 'reports:read'], writer: ['commands:execute', 'reports:read', 'reports:write', 'data:query'] });
        disposables.push(() => plugin.dispose());
        const line = 'reports create --id t --title T --provider data-explorer --source main --query "select 1" --no-blocks --no-preview --yes';
        const denied = await runCommand(h.cli, line, tokens.reader);
        expect(denied.status === 403 || denied.exitCode === 1).toBe(true);
        const as = async () => (await request(h.cli.app).get(`${ADMIN}/t`).set('Authorization', `Bearer ${tokens.root}`)).body;
        expect((await as()).code).toBe('not_found');
        const made = await runCommand(h.cli, line, tokens.writer);
        expect(made.exitCode, JSON.stringify(made.body)).toBe(0);
        expect((await as()).id).toBe('t');
    });
});

describe('reports create wizard', () => {
    it('asks every step, the permission as a select from the server catalog, and saves what was answered', async () => {
        const h = await start();
        await request(h.cli.app).post(ADMIN).send(sampleReport({ id: 'old', category: 'Ops' }));
        const res = await runInteractive(
            h.cli,
            'reports create',
            answers([
                [/^Report id/, 'orders'],
                [/^Title/, 'Orders'],
                [/^Category/, byLabel(/^Ops$/)],
                [/^Description/, 'All orders'],
                [/^Permission needed/, byLabel(/\(reports:read\)/)],
                [/^Add a parameter/, true],
                [/^Key/, 'range'],
                [/^Type/, 'dateRange'],
                [/^Label/, 'Range'],
                [/^Required\?/, true],
                [/^Default range/, 'last-7-days'],
                [/^Add another parameter/, false],
                [/^Add a dataset/, true],
                [/^Data provider/, 'data-explorer'],
                [/^Source/, 'main'],
                [/^Dataset id/, 'revenue'],
                [/^How do you define/, 'builder'],
                [/^Table/, 'orders'],
                [/^Columns/, ['created_at', 'total']],
                [/^created_at: how/, 'day'],
                [/^total: how/, 'sum'],
                [/^Filter the rows/, true],
                [/^Add another condition/, false],
                [/^Column$/, 'created_at'],
                [/^created_at$/, 'inRange'],
                [/^Compare with/, 'param'],
                [/^Parameter$/, 'range'],
                [/^Order by/, 'created_at'],
                [/^Direction/, 'desc'],
                [/^Row limit/, '50'],
                [/^Add another dataset/, false],
                [/^Block "revenue-chart"/, 'accept'],
                [/^Block "revenue-table"/, 'skip'],
                [/^Create the report/, true],
            ]),
        );
        expect(res.exitCode).toBe(0);
        expect(res.plain).toContain('Created orders');
        const catalogPrompt = res.prompts.find((p) => /^Permission needed/.test(p.message)) as any;
        expect(catalogPrompt.kind).toBe('select');
        expect(catalogPrompt.options.map((o: any) => o.value)).toEqual(expect.arrayContaining(['', 'reports:read', 'reports:write', 'jobs:read', 'files:read']));
        expect(catalogPrompt.options[0].label).toMatch(/none/);
        const categories = res.prompts.find((p) => /^Category/.test(p.message)) as any;
        expect(categories.options.map((o: any) => o.label)).toEqual(expect.arrayContaining(['(none)', 'Ops', 'New category...']));
        const def = await get(h, 'orders');
        expect(def).toMatchObject({ title: 'Orders', description: 'All orders', category: 'Ops', requiredPermission: 'reports:read' });
        expect(def.parameters).toEqual([{ key: 'range', label: 'Range', type: 'dateRange', required: true, default: 'last-7-days' }]);
        expect(def.datasets[0]).toMatchObject({ id: 'revenue', source: { model: { from: { table: 'orders' }, columns: [{ column: 'created_at', bucket: 'day' }, { column: 'total', aggregate: 'sum' }], where: [{ column: 'created_at', op: 'inRange', value: { param: 'range' } }], orderBy: [{ column: 'created_at', desc: true }], limit: 50 } } });
        expect(def.blocks.map((b: any) => b.id)).toEqual(['revenue-chart']);
        expect(res.plain).toContain('the first 2 rows');
    });

    it('a query dataset typed on several lines, a new category, edit a suggested block and replace another', async () => {
        const h = await start();
        const lines = ['select day,', '       amount', 'from sales', ''];
        const types = ['chart', 'stat'];
        const res = await runInteractive(
            h.cli,
            'reports create',
            answers([
                [/^Report id/, 'multi'],
                [/^Title/, 'Multi'],
                [/^Category/, byLabel(/New category/)],
                [/^New category/, 'Fresh'],
                [/^Add a dataset/, true],
                [/^Data provider/, 'data-explorer'],
                [/^Source/, 'main'],
                [/^How do you define/, 'query'],
                [/^Query/, () => lines.shift()],
                [/^Block "main-chart"/, 'edit'],
                [/^Block type/, () => types.shift()],
                [/^Chart kind/, 'bar'],
                [/^X axis/, 'day'],
                [/^Series/, ['amount']],
                [/^Group the X axis/, ''],
                [/^Title/, 'Edited'],
                [/^Block "main-table"/, 'replace'],
                [/^Value column/, 'amount'],
                [/^Aggregate$/, 'sum'],
                [/^Add another block/, false],
                [/^Create the report/, true],
            ]),
        );
        expect(res.exitCode).toBe(0);
        const def = await get(h, 'multi');
        expect(def.category).toBe('Fresh');
        expect(def.datasets[0].source.query).toBe('select day,\n       amount\nfrom sales');
        expect(def.blocks.map((b: any) => [b.type, b.id])).toEqual([['chart', 'main-chart'], ['stat', 'main-stat']]);
        expect(def.blocks[0].chart.kind).toBe('bar');
        expect(def.blocks[1]).toMatchObject({ value: 'amount', aggregate: 'sum' });
    });

    it('declining the confirm saves nothing; cancelling a prompt says Cancelled', async () => {
        const h = await start();
        const declined = await runInteractive(h.cli, 'reports create', answers([[/^Report id/, 'no'], [/^Title/, 'No'], [/^Add a dataset/, false], [/^Create the report/, false]]));
        expect(declined.exitCode).toBe(1);
        expect(declined.plain).toContain('Not created');
        expect((await get(h, 'no')).code).toBe('not_found');
        const cancelled = await runInteractive(h.cli, 'reports create', () => ({ cancelled: true }));
        expect(cancelled.exitCode).toBe(1);
        expect(cancelled.plain).toContain('Cancelled.');
    });

    it('a value in the wizard is checked as it is typed: a bad id is asked again', async () => {
        const h = await start();
        const ids = ['Bad Id', 'good'];
        const res = await runInteractive(h.cli, 'reports create', answers([[/^Report id/, () => ids.shift()], [/^Title/, 'T'], [/^Add a dataset/, false], [/^Create the report/, true]]));
        expect(res.exitCode).toBe(0);
        expect(res.plain).toMatch(/lower case letters/);
        expect((await get(h, 'good')).title).toBe('T');
    });
});

describe('editing from the terminal', () => {
    async function seeded() {
        const h = await start();
        await request(h.cli.app).post(ADMIN).send(sampleReport());
        return h;
    }

    it('set: title, category, description, icon; nothing given is a usage error; stale versions are not an issue (it reads first)', async () => {
        const h = await seeded();
        await ok(h, 'reports set sales --title "Sales 2" --category Ops --description "d" --icon chart');
        expect(await get(h, 'sales')).toMatchObject({ title: 'Sales 2', category: 'Ops', description: 'd', icon: 'chart', version: 2 });
        await ok(h, 'reports set sales --category ""');
        expect((await get(h, 'sales')).category).toBeUndefined();
        expect((await runCommand(h.cli, 'reports set sales')).plain).toMatch(/nothing to change/);
        expect((await runCommand(h.cli, 'reports set nope --title x')).exitCode).toBe(1);
    });

    it('params add and rm', async () => {
        const h = await seeded();
        await ok(h, 'reports params add sales --param-def status:enum:open --param-options status=open,closed --param-def limit:integer:5');
        expect((await get(h, 'sales')).parameters.map((p: any) => p.key)).toEqual(['range', 'status', 'limit']);
        expect((await runCommand(h.cli, 'reports params add sales')).plain).toMatch(/--param-def is required/);
        await ok(h, 'reports params rm sales status');
        expect((await get(h, 'sales')).parameters.map((p: any) => p.key)).toEqual(['range', 'limit']);
        expect((await runCommand(h.cli, 'reports params rm sales nope')).plain).toMatch(/no parameter/);
    });

    it('datasets add, edit and rm (a dataset a block uses cannot go: the definition error has its path)', async () => {
        const h = await seeded();
        await ok(h, 'reports datasets add sales --dataset kinds --provider data-explorer --source main --query "select kind, n from k" --no-preview');
        expect((await get(h, 'sales')).datasets.map((d: any) => d.id)).toEqual(['daily', 'kinds']);
        await ok(h, 'reports datasets edit sales kinds --query "select kind, n from k2" --no-preview');
        expect((await get(h, 'sales')).datasets[1].source.query).toBe('select kind, n from k2');
        // without a query flag the dataset keeps its query and takes the new map
        await ok(h, 'reports datasets edit sales kinds --map a=range --no-preview');
        expect((await get(h, 'sales')).datasets[1]).toMatchObject({ source: { query: 'select kind, n from k2' }, params: { a: 'range' } });
        const used = await runCommand(h.cli, 'reports datasets rm sales daily');
        expect(used.exitCode).toBe(1);
        expect(used.plain).toMatch(/blocks\[\d\]\.dataset|dataset/);
        await ok(h, 'reports datasets rm sales kinds');
        expect((await runCommand(h.cli, 'reports datasets rm sales kinds')).plain).toMatch(/no dataset/);
        expect((await runCommand(h.cli, 'reports datasets add sales')).plain).toMatch(/--provider and --source are required/);
    });

    it('blocks add, edit, move and rm', async () => {
        const h = await seeded();
        await ok(h, 'reports blocks add sales --block notes --type text --markdown "Hello" --width 12');
        await ok(h, 'reports blocks add sales --block by-day --type chart --on daily --kind area --x day --y amount:avg --bucket week --stacked');
        let def = await get(h, 'sales');
        expect(def.blocks.map((b: any) => b.id)).toEqual(['total', 'trend', 'rows', 'notes', 'by-day']);
        expect(def.blocks[4].chart).toMatchObject({ kind: 'area', x: 'day', bucket: 'week', stacked: true, series: [{ column: 'amount', aggregate: 'avg' }] });
        await ok(h, 'reports blocks edit sales by-day --kind bar --block-title Daily');
        def = await get(h, 'sales');
        expect(def.blocks[4]).toMatchObject({ title: 'Daily', chart: { kind: 'bar', x: 'day', stacked: true, bucket: 'week', series: [{ column: 'amount', aggregate: 'avg' }] } });
        await ok(h, 'reports blocks move sales notes --to 1');
        expect((await get(h, 'sales')).blocks.map((b: any) => b.id)).toEqual(['notes', 'total', 'trend', 'rows', 'by-day']);
        await ok(h, 'reports blocks move sales notes --after rows');
        expect((await get(h, 'sales')).blocks.map((b: any) => b.id)).toEqual(['total', 'trend', 'rows', 'notes', 'by-day']);
        expect((await runCommand(h.cli, 'reports blocks move sales notes')).plain).toMatch(/--to, --before or --after/);
        await ok(h, 'reports blocks rm sales notes');
        expect((await runCommand(h.cli, 'reports blocks rm sales notes')).plain).toMatch(/no block/);
        expect((await runCommand(h.cli, 'reports blocks add sales --type chart')).plain).toMatch(/--x is required/);
    });

    it('edit is a menu of selects: details, a parameter, a block width and its order; the report is saved once', async () => {
        const h = await seeded();
        const menu = ['details', 'parameters', 'layout', 'done'];
        const res = await runInteractive(
            h.cli,
            'reports edit sales',
            answers([
                [/^Edit "/, () => menu.shift()],
                [/^Title/, 'Sales menu'],
                [/^Parameters$/, 'add'],
                [/^Key/, 'region'],
                [/^Type/, 'string'],
                [/^Label/, 'Region'],
                [/^Default value/, 'EU'],
                [/^Which block/, 'rows'],
                [/^Layout$/, 'width'],
                [/^Width of rows/, '6'],
            ]),
        );
        expect(res.exitCode).toBe(0);
        expect(res.plain).toContain('Saved sales (version 2)');
        expect(await get(h, 'sales')).toMatchObject({ title: 'Sales menu', version: 2 });
        const def = await get(h, 'sales');
        expect(def.parameters.map((p: any) => p.key)).toEqual(['range', 'region']);
        expect(def.blocks.find((b: any) => b.id === 'rows').width).toBe(6);
        // discarding saves nothing
        const discard = await runInteractive(h.cli, 'reports edit sales', answers([[/^Edit "/, 'discard']]));
        expect(discard.plain).toContain('Nothing saved');
        expect((await get(h, 'sales')).version).toBe(2);
        // without prompts it points at the scriptable forms
        expect((await runCommand(h.cli, 'reports edit sales')).plain).toMatch(/interactive terminal/);
    });

    it('code reports cannot be edited (409 code_report) but can be duplicated', async () => {
        const h = await start({ configure: (b) => void b.addReport({ id: 'coded', title: 'Coded', parameters: [], datasets: [], blocks: [{ id: 't', type: 'text', markdown: 'x' }] }) });
        expect((await runCommand(h.cli, 'reports set coded --title X')).plain).toMatch(/comes from code/);
        await ok(h, 'reports duplicate coded --id mine --title Mine');
        expect(await get(h, 'mine')).toMatchObject({ title: 'Mine', origin: 'ui' });
    });
});

describe('import, definition, duplicate, rm, preview', () => {
    it('definition prints the JSON; import --json round trips; --overwrite; https only; a definition error has its path', async () => {
        const h = await start();
        await request(h.cli.app).post(ADMIN).send(sampleReport());
        const printed = await runCommand(h.cli, 'reports definition sales');
        const def = JSON.parse(printed.text.split('\n').map((l) => (l.startsWith('{"type"') ? JSON.parse(l).value : l)).join('\n') || printed.plain);
        expect(def).toMatchObject({ id: 'sales', title: 'Sales' });
        const copy = JSON.stringify({ ...def, id: 'sales-copy', title: 'Copy' });
        await ok(h, `reports import --json '${copy}'`);
        expect((await get(h, 'sales-copy')).title).toBe('Copy');
        expect((await runCommand(h.cli, `reports import --json '${copy}'`)).plain).toMatch(/taken/);
        await ok(h, `reports import --json '${JSON.stringify({ ...def, id: 'sales-copy', title: 'Copy 2' })}' --overwrite`);
        expect((await get(h, 'sales-copy')).title).toBe('Copy 2');
        expect((await runCommand(h.cli, 'reports import')).plain).toMatch(/--json .*--url .* or --file/);
        expect((await runCommand(h.cli, 'reports import --url http://example.com/r.json')).plain).toMatch(/https/);
        expect((await runCommand(h.cli, 'reports import --url https://localhost/r.json')).plain).toMatch(/local or private/);
        expect((await runCommand(h.cli, 'reports import --json not-json')).plain).toMatch(/not valid JSON/);
        const bad = await runCommand(h.cli, `reports import --json '${JSON.stringify({ ...def, id: 'bad', blocks: [{ id: 'b', type: 'table', dataset: 'zzz' }] })}'`);
        expect(bad.exitCode).toBe(1);
        expect(bad.plain).toMatch(/blocks\[0\]\.dataset/);
    });

    it('duplicate, rm (confirm, --yes) and preview', async () => {
        const h = await start();
        await request(h.cli.app).post(ADMIN).send(sampleReport());
        await ok(h, 'reports duplicate sales --id sales2 --title "Sales 2"');
        expect(await get(h, 'sales2')).toMatchObject({ title: 'Sales 2', origin: 'ui' });
        // asked, and the answer decides
        const no = await runInteractive(h.cli, 'reports rm sales2', answers([[/^Delete the report/, false]]));
        expect(no.plain).toContain('Not deleted');
        expect((await get(h, 'sales2')).id).toBe('sales2');
        // not interactive and no --yes: the flag is named
        expect((await runCommand(h.cli, 'reports rm sales2')).plain).toMatch(/--yes/);
        await ok(h, 'reports rm sales2 --yes');
        expect((await get(h, 'sales2')).code).toBe('not_found');
        const preview = await runCommand(h.cli, 'reports preview sales --param range=last-7-days');
        expect(preview.exitCode).toBe(0);
        expect(preview.plain).toContain('Sales');
        expect((await runCommand(h.cli, 'reports runs sales')).plain).toContain('No runs');
    });
});

describe('reports import --file', () => {
    const files = new InMemoryFileStorageProvider();

    it('reads the definition through the server\'s file storage; a missing file and a server without storage are refused', async () => {
        await files.mkdir('/reports');
        await files.writeFile('/reports/imp.json', JSON.stringify(sampleReport({ id: 'from-file', title: 'From file' })));
        const h = await start({ configure: (b) => b.useFileReader(() => (path) => files.readFile(path)) });
        await ok(h, 'reports import --file /reports/imp.json');
        expect((await get(h, 'from-file')).title).toBe('From file');
        expect((await runCommand(h.cli, 'reports import --file /reports/imp.json')).plain).toMatch(/taken/);
        await ok(h, 'reports import --file /reports/imp.json --overwrite');
        const missing = await runCommand(h.cli, 'reports import --file /reports/none.json');
        expect(missing.exitCode).toBe(1);
        expect(missing.plain).toContain('--file: the file "/reports/none.json" does not exist in the file storage');

        const bare = await start();
        const refused = await runCommand(bare.cli, 'reports import --file /reports/imp.json');
        expect(refused.exitCode).toBe(1);
        expect(refused.plain).toContain("--file needs the server's file storage and there is no file storage");
        expect((await request(bare.cli.app).get(`${ADMIN}/from-file`)).status).toBe(404);
    });
});

describe('reports schedules add and manage', () => {
    it('flags only: cron, time zone, params, formats, delivery with recipients and attach; enable, disable, run, rm', async () => {
        const h = await start({ scheduler: true, messaging: FAKE_MESSAGING });
        await request(h.cli.app).post(ADMIN).send(sampleReport());
        const res = await runCommand(h.cli, 'reports schedules add sales --name Weekly --cron "0 9 * * 1" --tz Europe/Chisinau --param range=last-7-days --formats json,csv --channel email --to a@x.io,user:7 --attach');
        expect(res.exitCode).toBe(0);
        const [s] = (await request(h.cli.app).get(`${ADMIN}/sales/schedules`)).body;
        expect(s).toMatchObject({ name: 'Weekly', cron: '0 9 * * 1', timeZone: 'Europe/Chisinau', params: { range: 'last-7-days' }, formats: ['json', 'csv'], delivery: { kind: 'messaging', channel: 'email', to: ['a@x.io', 'user:7'], attach: true }, enabled: true });
        await ok(h, `reports schedules disable ${s.id}`);
        expect((await request(h.cli.app).get(`${ADMIN}/sales/schedules`)).body[0].enabled).toBe(false);
        await ok(h, `reports schedules enable sales ${s.id}`);
        expect((await request(h.cli.app).get(`${ADMIN}/sales/schedules`)).body[0].enabled).toBe(true);
        expect((await runCommand(h.cli, `reports schedules run ${s.id}`)).plain).toContain('completed');
        expect((await runCommand(h.cli, 'reports schedules sales')).plain).toContain('Weekly');
        expect((await runCommand(h.cli, `reports schedules rm ${s.id}`)).plain).toMatch(/--yes/);
        await ok(h, `reports schedules rm ${s.id} --yes`);
        expect((await request(h.cli.app).get(`${ADMIN}/sales/schedules`)).body).toEqual([]);
        expect((await runCommand(h.cli, 'reports schedules rm nope --yes')).plain).toMatch(/no schedule/);
    });

    it('both forms run a schedule now: reports schedules run <schedule-id> and reports schedule run <report-id> <schedule-id>', async () => {
        const h = await start({ scheduler: true });
        await request(h.cli.app).post(ADMIN).send(sampleReport());
        const s = (await request(h.cli.app).post(`${ADMIN}/sales/schedules`).send({ name: 'Daily', cron: '0 9 * * *', formats: ['json'] })).body;
        for (const line of [`reports schedules run ${s.id}`, `reports schedules run sales ${s.id}`, `reports schedule run sales ${s.id}`]) {
            const r = await runCommand(h.cli, line);
            expect(r.exitCode, line).toBe(0);
            expect(r.plain, line).toContain('completed');
        }
        expect((await runCommand(h.cli, 'reports schedules run nope')).plain).toMatch(/no schedule/);
        expect((await runCommand(h.cli, 'reports schedule run sales nope')).exitCode).toBe(1);
    });

    it('usage errors name the flag; bad cron and time zone are definition errors with their path', async () => {
        const h = await start({ scheduler: true });
        await request(h.cli.app).post(ADMIN).send(sampleReport());
        expect((await runCommand(h.cli, 'reports schedules add sales')).plain).toMatch(/--cron is required/);
        expect((await runCommand(h.cli, 'reports schedules add sales --cron "0 9 * * *" --channel email')).plain).toMatch(/--to is required/);
        expect((await runCommand(h.cli, 'reports schedules add sales --cron "0 9 * * *" --channel fax')).plain).toMatch(/--channel must be one of/);
        expect((await runCommand(h.cli, 'reports schedules add sales --cron "nonsense" --tz UTC')).plain).toMatch(/cron:/);
        expect((await runCommand(h.cli, 'reports schedules add sales --cron "0 9 * * *" --tz Mars/Base')).plain).toMatch(/timeZone:/);
        const noJobs = await start();
        await request(noJobs.cli.app).post(ADMIN).send(sampleReport());
        expect((await runCommand(noJobs.cli, 'reports schedules add sales --cron "0 9 * * *"')).plain).toMatch(/jobs plugin/);
    });

    it('the wizard: cron preset select, time zone select, parameters, formats multiselect, delivery', async () => {
        const h = await start({ scheduler: true, messaging: FAKE_MESSAGING });
        await request(h.cli.app).post(ADMIN).send(sampleReport());
        const res = await runInteractive(
            h.cli,
            'reports schedules add sales',
            answers([
                [/^When/, '0 9 * * 1-5'],
                [/^Time zone/, 'Europe/Chisinau'],
                [/^Name/, 'Weekday morning'],
                [/^Range/, 'last-7-days'],
                [/^Files to produce/, ['csv', 'html']],
                [/^Send the result by/, 'chat'],
                [/^Recipients/, '#reports'],
                [/^Attach the files/, true],
            ]),
        );
        expect(res.exitCode).toBe(0);
        const cronPrompt = res.prompts.find((p: any) => /^When/.test(p.message)) as any;
        expect(cronPrompt.options.map((o: any) => o.label)).toEqual(expect.arrayContaining(['Every hour', 'Weekdays at 09:00', 'Custom cron expression...']));
        const tz = res.prompts.find((p: any) => /^Time zone/.test(p.message)) as any;
        expect(tz.kind).toBe('select');
        expect(tz.options[0].value).toBe('UTC');
        expect(tz.options.some((o: any) => o.value === 'Europe/Chisinau')).toBe(true);
        const formats = res.prompts.find((p: any) => /^Files to produce/.test(p.message)) as any;
        expect(formats.kind).toBe('multiselect');
        expect(formats.options.map((o: any) => o.value)).toEqual(expect.arrayContaining(['csv', 'json', 'html']));
        const [s] = (await request(h.cli.app).get(`${ADMIN}/sales/schedules`)).body;
        expect(s).toMatchObject({ name: 'Weekday morning', cron: '0 9 * * 1-5', timeZone: 'Europe/Chisinau', params: { range: 'last-7-days' }, formats: ['csv', 'html'], delivery: { kind: 'messaging', channel: 'chat', to: ['#reports'], attach: true } });
    });
});
