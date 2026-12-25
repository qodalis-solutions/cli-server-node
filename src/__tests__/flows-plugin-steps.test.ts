/** The flow steps the plugins share (contract section 7d): reports.generate, databases.query, filesystem.*, docker.container, users.notify. */
import { afterEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { CliFlowsBuilder, SYSTEM_CALLER, type CliFlowsPluginResult } from '../../plugins/flows/index';
import { ADMIN, sampleReport, startReports, type Harness } from './reports/reports-test-helpers';

const open: Array<() => Promise<void>> = [];
afterEach(async () => {
    for (const close of open.splice(0)) await close();
});
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const nodes = (...more: object[]) => [{ id: 'trigger', type: 'trigger.manual', config: {} }, ...more];
const single = (type: string, config: object, permissions: string[] = []) => ({
    schema: 1,
    permissions,
    nodes: nodes({ id: 'step', type, config }, { id: 'done', type: 'control.end', config: { output: '{{ steps.step.output }}' } }, { id: 'failed', type: 'control.end', config: { output: { error: '{{ steps.step.error.code }}', message: '{{ steps.step.error.message }}' } } }),
    edges: [{ id: 'e1', from: 'trigger', to: 'step', port: 'out' }, { id: 'e2', from: 'step', to: 'done', port: 'out' }, { id: 'e3', from: 'step', to: 'failed', port: 'error' }],
});
async function runFlow(flows: CliFlowsPluginResult, name: string, definition: object) {
    const flow = await flows.service.create(SYSTEM_CALLER, { name, definition });
    await flows.service.publish(SYSTEM_CALLER, flow.id, {});
    const { runId } = await flows.service.startRun(name, {}, SYSTEM_CALLER);
    for (let i = 0; i < 400; i++) {
        const run = await flows.service.run(SYSTEM_CALLER, runId);
        if (['completed', 'failed', 'cancelled', 'timed_out'].includes(run.status)) return run;
        await wait(15);
    }
    throw new Error('run did not finish');
}
const mountFlows = (cli: Harness['cli']) => {
    const flows = new CliFlowsBuilder().useMemory().setConsoleDir(false).build();
    cli.mountPlugin(flows);
    open.push(async () => void (await flows.dispose()));
    return flows;
};

describe('reports.generate', () => {
    it('is listed with its group and permission, runs a report as the flow, and with a format answers a download link', async () => {
        const h = await startReports('memory');
        open.push(() => h.dispose());
        await request(h.cli.app).post(ADMIN).send(sampleReport());
        const flows = mountFlows(h.cli);
        const entry = flows.service.stepCatalog(SYSTEM_CALLER).find((e) => e.type === 'reports.generate')!;
        expect(entry).toMatchObject({ group: 'Reports', available: true, requiredPermissions: ['reports:run'] });
        expect((entry.configSchema as any).properties.report.format).toBe('report');

        const plain = await runFlow(flows, 'report-run', single('reports.generate', { report: 'sales' }, ['reports:run']));
        expect(plain.status).toBe('completed');
        expect(plain.output).toMatchObject({ status: 'completed' });
        expect((plain.output as any).runId).toMatch(/\S+/);

        const filed = await runFlow(flows, 'report-file', single('reports.generate', { report: 'sales', format: 'csv', parameters: {} }, ['reports:run']));
        expect((filed.output as any).url).toMatch(/\/api\/qcli\/reports\/files\//);
        expect((filed.output as any).runId).toBeTruthy();
    });

    it('a missing report or an unavailable format fails the step with a code the error port can read; the flow must grant reports:run', async () => {
        const h = await startReports('memory');
        open.push(() => h.dispose());
        await request(h.cli.app).post(ADMIN).send(sampleReport());
        const flows = mountFlows(h.cli);
        const missing = await runFlow(flows, 'report-missing', single('reports.generate', { report: 'nope' }, ['reports:run']));
        expect(missing.output).toMatchObject({ error: 'config_error' });
        const noFormat = await runFlow(flows, 'report-format', single('reports.generate', { report: 'sales', format: 'docx' }, ['reports:run']));
        expect(noFormat.output).toMatchObject({ error: 'format_unavailable' });
        expect(JSON.stringify(noFormat.output)).toMatch(/formats that work: .*csv/);
        const flow = await flows.service.create(SYSTEM_CALLER, { name: 'report-noperm', definition: single('reports.generate', { report: 'sales' }) });
        expect(flow.issues.map((i) => i.code)).toContain('missing_permission');
    });
});

describe('databases.query', () => {
    async function start() {
        const { default: Database } = await import('better-sqlite3');
        const { CliDatabasesBuilder, sqliteConnection } = await import('@qodalis/cli-server-plugin-databases');
        const { createCliServer } = await import('../create-cli-server');
        const db = new Database(':memory:');
        db.exec("CREATE TABLE orders (id INTEGER PRIMARY KEY, customer TEXT, total REAL); INSERT INTO orders (customer, total) VALUES ('ann', 10), ('bob', 25), ('ann', 40);");
        const cli = createCliServer({ allowAnonymousAdmin: true });
        cli.mountPlugin(new CliDatabasesBuilder().addDatabase('main', { connection: sqliteConnection(db) }).setConsoleDir(false).build());
        const flows = mountFlows(cli);
        open.push(async () => void db.close());
        return { flows, db };
    }

    it('is listed with its group and permission; reads rows with bound named parameters, caps them, and says when it did', async () => {
        const { flows } = await start();
        const entry = flows.service.stepCatalog(SYSTEM_CALLER).find((e) => e.type === 'databases.query')!;
        expect(entry).toMatchObject({ group: 'Databases', available: true, requiredPermissions: ['databases:query'] });
        expect((entry.configSchema as any).properties.connection.format).toBe('database-connection');
        const perms = ['databases:query'];
        const rows = await runFlow(flows, 'q-rows', single('databases.query', { connection: 'main', sql: 'SELECT customer, total FROM orders WHERE customer = @who ORDER BY total', parameters: { who: 'ann' } }, perms));
        expect(rows.output).toEqual({ rows: [{ customer: 'ann', total: 10 }, { customer: 'ann', total: 40 }], rowCount: 2, truncated: false });
        const capped = await runFlow(flows, 'q-cap', single('databases.query', { connection: 'main', sql: 'SELECT id FROM orders ORDER BY id', maxRows: 2 }, perms));
        expect(capped.output).toEqual({ rows: [{ id: 1 }, { id: 2 }], rowCount: 3, truncated: true });
        // a value that looks like SQL is data, never part of the statement
        const hostile = await runFlow(flows, 'q-hostile', single('databases.query', { connection: 'main', sql: 'SELECT id FROM orders WHERE customer = @who', parameters: { who: "x' OR '1'='1" } }, perms));
        expect((hostile.output as any).rows).toEqual([]);
    });

    it('refuses writes and second statements unless write is on (databases:migrate), unknown databases, missing parameters and a bad maxRows', async () => {
        const { flows, db } = await start();
        const read = ['databases:query'];
        const code = async (name: string, config: object, perms = read) => ((await runFlow(flows, name, single('databases.query', { connection: 'main', ...config }, perms))).output as any)?.error;
        expect(await code('q-del', { sql: 'DELETE FROM orders' })).toBe('config_error');
        expect(await code('q-two', { sql: 'SELECT 1; DELETE FROM orders' })).toBe('config_error');
        expect(await code('q-into', { sql: 'SELECT * INTO copy FROM orders' })).toBe('config_error');
        expect(await code('q-cte', { sql: 'WITH x AS (DELETE FROM orders RETURNING id) SELECT * FROM x' })).toBe('config_error');
        expect(await code('q-miss', { sql: 'SELECT @a', parameters: { b: 1 } })).toBe('config_error');
        expect(await code('q-max', { sql: 'SELECT 1', maxRows: 5000 })).toBe('config_error');
        expect(await code('q-unknown', { connection: 'nope', sql: 'SELECT 1' })).toBe('config_error');
        expect((db.prepare('SELECT COUNT(*) AS n FROM orders').get() as any).n).toBe(3);
        // a keyword inside a string or a comment is fine
        expect(await code('q-text', { sql: "SELECT 'delete; drop' AS s -- delete from orders" })).toBeUndefined();
        // write: true needs databases:migrate (and then runs)
        expect(await code('q-w1', { sql: "DELETE FROM orders WHERE customer = 'bob'", write: true }, ['databases:query', 'databases:migrate'])).toBeUndefined();
        expect((db.prepare('SELECT COUNT(*) AS n FROM orders').get() as any).n).toBe(2);
        const noMigrate = await flows.service.create(SYSTEM_CALLER, { name: 'q-w2', definition: single('databases.query', { connection: 'main', sql: 'DELETE FROM orders', write: true }, read) });
        await flows.service.publish(SYSTEM_CALLER, noMigrate.id, {});
        const { runId } = await flows.service.startRun('q-w2', {}, { ...SYSTEM_CALLER, permissions: read, can: (p) => read.includes(p) || p === 'flows:run' } as never);
        for (let i = 0; i < 400; i++) {
            const run = await flows.service.run(SYSTEM_CALLER, runId);
            if (['completed', 'failed'].includes(run.status)) {
                expect((run.output as any)?.error ?? run.error?.code).toBe('permission_denied');
                break;
            }
            await wait(15);
        }
        expect((db.prepare('SELECT COUNT(*) AS n FROM orders').get() as any).n).toBe(2);
        // write: true is one statement too
        expect(await code('q-w3', { sql: 'DELETE FROM orders; DELETE FROM orders', write: true }, ['databases:query', 'databases:migrate'])).toBe('config_error');
        expect((db.prepare('SELECT COUNT(*) AS n FROM orders').get() as any).n).toBe(2);
    });

    it('the SQL is not a template: a placeholder in it is sql_template when saving, and is text when a draft runs it', async () => {
        const { flows } = await start();
        const def = single('databases.query', { connection: 'main', sql: "SELECT '{{ trigger.input.x }}' AS v" }, ['databases:query']);
        const saved = await flows.service.create(SYSTEM_CALLER, { name: 'q-tpl', definition: def });
        expect(saved.issues.map((i) => [i.code, i.field])).toEqual([['sql_template', 'sql']]);
        const { runId } = await flows.service.startRun('q-tpl', { version: 'draft', input: { x: "1' OR '1'='1" } }, SYSTEM_CALLER);
        for (let i = 0; i < 400; i++) {
            const run = await flows.service.run(SYSTEM_CALLER, runId);
            if (['completed', 'failed'].includes(run.status)) {
                expect(JSON.stringify(run.output ?? run.state)).toContain('{{ trigger.input.x }}');
                return;
            }
            await wait(15);
        }
        throw new Error('the run did not finish');
    });

    it('a read runs where the database itself refuses to write (SQLite query_only), whatever the keyword check let through; the setting is restored', async () => {
        const { default: Database } = await import('better-sqlite3');
        const { sqliteConnection } = await import('@qodalis/cli-server-plugin-databases');
        const { runReadOnly } = await import('../../plugins/databases/flow-steps');
        const db = new Database(':memory:');
        db.exec("CREATE TABLE t (id INTEGER); INSERT INTO t VALUES (1), (2);");
        open.push(async () => void db.close());
        const connection = sqliteConnection(db);
        const attempts = [
            'WITH x AS (SELECT 1) DELETE FROM t',
            '/* SELECT */ INSERT INTO t VALUES (3)',
            'DELETE FROM t -- SELECT',
            'UPDATE t SET id = id + 1',
            'DROP TABLE t',
        ];
        for (const sql of attempts) {
            await expect(connection.session((s) => runReadOnly(s, sql, [])), sql).rejects.toThrow(/readonly|read-only|query_only/i);
        }
        expect((db.prepare('SELECT COUNT(*) AS n FROM t').get() as any).n).toBe(2);
        expect(await connection.session((s) => runReadOnly(s, 'SELECT id FROM t ORDER BY id', []))).toEqual([{ id: 1 }, { id: 2 }]);
        // restored: an ordinary session writes again
        await connection.session((s) => s.exec('INSERT INTO t VALUES (9)'));
        expect((db.prepare('SELECT COUNT(*) AS n FROM t').get() as any).n).toBe(3);
    });

    it.skipIf(!process.env.FLOWS_TEST_PG)('on a real PostgreSQL a write inside the read-only transaction is refused by the server itself, and the connection is clean afterwards', async () => {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const { Pool } = require('pg') as typeof import('pg');
        const { postgresConnection } = await import('@qodalis/cli-server-plugin-databases');
        const { runReadOnly } = await import('../../plugins/databases/flow-steps');
        const pool = new Pool({ connectionString: process.env.FLOWS_TEST_PG, max: 1 });
        const table = `ro_${Math.random().toString(36).slice(2, 8)}`;
        try {
            await pool.query(`CREATE TABLE ${table} (id int)`);
            await pool.query(`INSERT INTO ${table} VALUES (1), (2)`);
            const connection = postgresConnection(pool as never);
            const attempts = [`DELETE FROM ${table}`, `WITH x AS (DELETE FROM ${table} RETURNING id) SELECT * FROM x`, `/* SELECT */ INSERT INTO ${table} VALUES (3)`, `UPDATE ${table} SET id = id + 1`, `DROP TABLE ${table}`, `SELECT 1; DELETE FROM ${table}`, `SELECT $$'$$; COMMIT; DROP TABLE ${table}; --'`, `SELECT E'\\''; COMMIT; DELETE FROM ${table}; --'`];
            for (const sql of attempts) await expect(connection.session((s) => runReadOnly(s, sql, [])), sql).rejects.toThrow(/read-only|multiple commands/i);
            expect((await pool.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n).toBe(2);
            expect(await connection.session((s) => runReadOnly(s, `SELECT id FROM ${table} ORDER BY id`, []))).toEqual([{ id: 1 }, { id: 2 }]);
            // the single connection (max: 1) is out of the transaction: an ordinary write works again
            await connection.session((s) => s.exec(`INSERT INTO ${table} VALUES (9)`));
            expect((await pool.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n).toBe(3);
        } finally {
            await pool.query(`DROP TABLE IF EXISTS ${table}`);
            await pool.end();
        }
    });

    it('PostgreSQL and MySQL reads are wrapped in a read-only transaction that is rolled back; SQL Server has no such mode', async () => {
        const { runReadOnly } = await import('../../plugins/databases/flow-steps');
        const fake = (dialect: 'postgres' | 'mysql' | 'mssql') => {
            const log: string[] = [];
            return { log, session: { dialect, query: async (sql: string) => (log.push(`query ${sql}`), []), exec: async (sql: string) => void log.push(`exec ${sql}`) } as never };
        };
        const pg = fake('postgres');
        await runReadOnly(pg.session, 'SELECT 1', []);
        expect(pg.log).toEqual(['exec BEGIN READ ONLY', 'query SELECT 1', 'exec ROLLBACK']);
        const my = fake('mysql');
        await runReadOnly(my.session, 'SELECT 1', []);
        expect(my.log).toEqual(['exec START TRANSACTION READ ONLY', 'query SELECT 1', 'exec ROLLBACK']);
        const ms = fake('mssql');
        await runReadOnly(ms.session, 'SELECT 1', []);
        expect(ms.log).toEqual(['query SELECT 1']);
    });
});

describe('filesystem.read and filesystem.write', () => {
    async function start(readOnly = false) {
        const fsm = await import('fs');
        const { tmpdir } = await import('os');
        const { join } = await import('path');
        const { OsFileStorageProvider, readOnlyFileStorage } = await import('@qodalis/cli-server-plugin-filesystem');
        const { createCliServer } = await import('../create-cli-server');
        const root = fsm.realpathSync(fsm.mkdtempSync(join(tmpdir(), 'qcli-flows-fs-')));
        const outside = fsm.realpathSync(fsm.mkdtempSync(join(tmpdir(), 'qcli-flows-out-')));
        fsm.writeFileSync(join(root, 'hello.txt'), 'hello é world');
        fsm.writeFileSync(join(outside, 'secret.txt'), 'top secret');
        const storage = new OsFileStorageProvider({ allowedPaths: [root] });
        const cli = createCliServer({ allowAnonymousAdmin: true, configure: (b) => b.setFileStorageProvider(readOnly ? readOnlyFileStorage(storage) : storage) } as never);
        const flows = mountFlows(cli);
        open.push(async () => void (fsm.rmSync(root, { recursive: true, force: true }), fsm.rmSync(outside, { recursive: true, force: true })));
        return { flows, root, outside, join, fsm };
    }
    const err = (run: any) => run.output?.error ?? run.error?.code;

    it('reads a file as utf8 or base64 and reports its size; a directory, a missing file and a path outside the folders fail the step', async () => {
        const { flows, root, outside, join } = await start();
        const entry = flows.service.stepCatalog(SYSTEM_CALLER).find((e) => e.type === 'filesystem.read')!;
        expect(entry).toMatchObject({ group: 'Files', available: true, requiredPermissions: ['files:read'] });
        const perms = ['files:read'];
        expect((await runFlow(flows, 'f-read', single('filesystem.read', { path: join(root, 'hello.txt') }, perms))).output).toEqual({ content: 'hello é world', size: 14 });
        expect((await runFlow(flows, 'f-b64', single('filesystem.read', { path: join(root, 'hello.txt'), encoding: 'base64' }, perms))).output).toEqual({ content: Buffer.from('hello é world').toString('base64'), size: 14 });
        expect(err(await runFlow(flows, 'f-dir', single('filesystem.read', { path: root }, perms)))).toBe('config_error');
        expect(err(await runFlow(flows, 'f-missing', single('filesystem.read', { path: join(root, 'nope.txt') }, perms)))).toBe('step_error');
        expect(err(await runFlow(flows, 'f-out', single('filesystem.read', { path: join(outside, 'secret.txt') }, perms)))).toBe('permission_denied');
        const badEncoding = await flows.service.create(SYSTEM_CALLER, { name: 'f-enc', definition: single('filesystem.read', { path: join(root, 'hello.txt'), encoding: 'rot13' }, perms) });
        expect(badEncoding.issues.map((i) => i.field)).toContain('encoding');
    });

    it('writes a file, keeps an existing one unless overwrite is on, decodes base64, and is refused outside the folders', async () => {
        const { flows, root, outside, join, fsm } = await start();
        const perms = ['files:write'];
        expect((await runFlow(flows, 'f-write', single('filesystem.write', { path: join(root, 'out.txt'), content: 'new text' }, perms))).output).toEqual({ size: 8 });
        expect(fsm.readFileSync(join(root, 'out.txt'), 'utf8')).toBe('new text');
        expect(err(await runFlow(flows, 'f-exists', single('filesystem.write', { path: join(root, 'out.txt'), content: 'again' }, perms)))).toBe('step_error');
        expect(fsm.readFileSync(join(root, 'out.txt'), 'utf8')).toBe('new text');
        await runFlow(flows, 'f-over', single('filesystem.write', { path: join(root, 'out.txt'), content: 'again', overwrite: true }, perms));
        expect(fsm.readFileSync(join(root, 'out.txt'), 'utf8')).toBe('again');
        await runFlow(flows, 'f-b64w', single('filesystem.write', { path: join(root, 'bin.dat'), content: Buffer.from([1, 2, 3]).toString('base64'), encoding: 'base64' }, perms));
        expect([...fsm.readFileSync(join(root, 'bin.dat'))]).toEqual([1, 2, 3]);
        expect(err(await runFlow(flows, 'f-wout', single('filesystem.write', { path: join(outside, 'x.txt'), content: 'x' }, perms)))).toBe('permission_denied');
        expect(fsm.existsSync(join(outside, 'x.txt'))).toBe(false);
    });

    it('a read-only storage refuses writes; the step needs files:read / files:write in the flow permissions', async () => {
        const { flows, root, join } = await start(true);
        expect(err(await runFlow(flows, 'f-ro', single('filesystem.write', { path: join(root, 'x.txt'), content: 'x' }, ['files:write'])))).toBe('permission_denied');
        const flow = await flows.service.create(SYSTEM_CALLER, { name: 'f-noperm', definition: single('filesystem.read', { path: join(root, 'hello.txt') }) });
        expect(flow.issues.map((i) => i.code)).toContain('missing_permission');
    });
});

describe('docker.container', () => {
    async function start(settings: Record<string, unknown> = {}) {
        const { startDocker } = await import('./docker/docker-test-helpers');
        const h = await startDocker({ settings: settings as never });
        open.push(() => h.dispose());
        const flows = mountFlows(h.cli);
        return { h, flows };
    }
    const out = (run: any) => run.output;

    it('is listed with its group and permission; stops, starts and restarts a container as the flow and answers its state', async () => {
        const { h, flows } = await start();
        const entry = flows.service.stepCatalog(SYSTEM_CALLER).find((e) => e.type === 'docker.container')!;
        expect(entry).toMatchObject({ group: 'Docker', available: true, requiredPermissions: ['docker:manage'] });
        expect((entry.configSchema as any).properties.container.format).toBe('docker-container');
        const perms = ['docker:manage'];
        // the fake engine keeps its fixtures' states: the state is what the engine lists after the call, the calls are what happened
        for (const action of ['stop', 'start', 'restart']) expect(out(await runFlow(flows, `d-${action}`, single('docker.container', { container: 'web', action }, perms)))).toEqual({ state: 'running' });
        const posts = h.engine.requests.filter((r) => r.method === 'POST').map((r) => r.path.replace(/[0-9a-f]{64}/, '<id>'));
        expect(posts).toEqual(['/containers/<id>/stop', '/containers/<id>/start', '/containers/<id>/restart']);
    });

    it('an unknown container, a protected or hidden one and a bad action fail the step; the audit log says who', async () => {
        const { h, flows } = await start({ protect: ['db'], hide: ['worker'] });
        const perms = ['docker:manage'];
        const code = async (name: string, config: object) => out(await runFlow(flows, name, single('docker.container', config, perms))).error;
        expect(await code('d-nope', { container: 'nope', action: 'stop' })).toBe('config_error');
        expect(await code('d-protected', { container: 'db', action: 'stop' })).toBeTruthy();
        expect(await code('d-hidden', { container: 'worker', action: 'start' })).toBeTruthy();
        const flow = await flows.service.create(SYSTEM_CALLER, { name: 'd-bad', definition: single('docker.container', { container: 'web', action: 'explode' }, perms) });
        expect(flow.issues.map((i) => i.field)).toContain('action');
        await runFlow(flows, 'd-audited', single('docker.container', { container: 'web', action: 'restart' }, perms));
        expect(h.audit.some((a) => a.event === 'docker.container.restart')).toBe(true);
        const noPerm = await flows.service.create(SYSTEM_CALLER, { name: 'd-noperm', definition: single('docker.container', { container: 'web', action: 'stop' }) });
        expect(noPerm.issues.map((i) => i.code)).toContain('missing_permission');
    });
});

describe('users.notify', () => {
    it('notifies the named users, the members of groups and the holders of a permission, and only they see it', async () => {
        const request = (await import('supertest')).default;
        const { createCliServer } = await import('../create-cli-server');
        const { protect } = await import('./command-test-helpers');
        const cli = createCliServer({ allowAnonymousAdmin: true });
        const { plugin, tokens } = await protect(cli, { ann: ['flows:read'], bob: ['flows:read'], cara: ['flows:read', 'jobs:read'], dave: ['flows:read'] });
        void plugin;
        const flows = mountFlows(cli);
        const entry = flows.service.stepCatalog(SYSTEM_CALLER).find((e) => e.type === 'users.notify');
        expect(entry).toMatchObject({ group: 'Users', available: true, requiredPermissions: ['users:read'] });
        const ours = new Set(['Hello ann', 'To groups', 'To holders']);
        const seen = async (who: string) => ((await request(cli.app).get('/api/v1/qcli/notifications').set('Authorization', `Bearer ${tokens[who]}`)).body.items as Array<{ title: string }>).map((n) => n.title).filter((t) => ours.has(t)).sort();
        const perms = ['users:read'];
        const names = await runFlow(flows, 'n-users', single('users.notify', { actors: { users: ['ann', 'nobody-here'] }, title: 'Hello ann', message: 'Just you', link: '/flows' }, perms));
        expect(names.output).toEqual({ count: 1 });
        expect(await seen('ann')).toEqual(['Hello ann']);
        expect(await seen('bob')).toEqual([]);
        const group = await runFlow(flows, 'n-group', single('users.notify', { actors: { groups: ['bobs', 'caras'] }, title: 'To groups', message: 'm' }, perms));
        expect(group.output).toEqual({ count: 2 });
        expect(await seen('bob')).toEqual(['To groups']);
        expect(await seen('cara')).toEqual(['To groups']);
        expect(await seen('dave')).toEqual([]);
        const holders = await runFlow(flows, 'n-perm', single('users.notify', { actors: { permission: 'jobs:read' }, title: 'To holders', message: 'm' }, perms));
        // cara's group and root's (the administrators hold every permission)
        expect(holders.output).toEqual({ count: 2 });
        expect(await seen('cara')).toEqual(['To groups', 'To holders']);
        expect(await seen('dave')).toEqual([]);
        // nobody matched: nothing is sent, the step still completes
        expect((await runFlow(flows, 'n-none', single('users.notify', { actors: { users: ['ghost'] }, title: 'x', message: 'm' }, perms))).output).toEqual({ count: 0 });
        expect(((await runFlow(flows, 'n-empty', single('users.notify', { actors: {}, title: 'x' }, perms))).output as any).error).toBe('config_error');
    });
});

describe('notifications for named accounts (audienceUsers)', () => {
    it('only the named accounts see it, on top of requiredPermission; a server without sign-in shows it to its one reader; invalid lists are refused', async () => {
        const { CliNotificationService } = await import('../notifications/cli-notification-service');
        const service = new CliNotificationService({ file: false } as never);
        const base = { kind: 'test', severity: 'info' as const, title: 'T', message: 'm' };
        service.notify({ ...base, key: 'a', audienceUsers: ['u1', 'u2'] });
        service.notify({ ...base, key: 'b', audienceUsers: ['u1'], requiredPermission: 'x:y' });
        const viewer = (userId: string, perms: string[] = []) => ({ userId, can: (p: string) => perms.includes(p) });
        expect(service.list(viewer('u1', ['x:y'])).items.map((n) => n.key).sort()).toEqual(['a', 'b']);
        expect(service.list(viewer('u1')).items.map((n) => n.key)).toEqual(['a']);
        expect(service.list(viewer('u3', ['x:y'])).items).toEqual([]);
        expect(service.list({ userId: 'anonymous', can: () => true }).items.length).toBe(2);
        expect(() => service.notify({ ...base, key: 'c', audienceUsers: [] })).toThrow(/audienceUsers/);
        expect(() => service.notify({ ...base, key: 'c', audienceUsers: [1 as never] })).toThrow(/audienceUsers/);
        // changing the audience is a change: unread again
        const first = service.list(viewer('u1')).items[0];
        service.markRead(viewer('u1'), first.id);
        service.notify({ ...base, key: 'a', audienceUsers: ['u1', 'u2', 'u4'] });
        expect(service.list(viewer('u4')).items.map((n) => n.key)).toEqual(['a']);
        expect(service.list(viewer('u1')).items.find((n) => n.key === 'a')!.read).toBe(false);
    });
});
