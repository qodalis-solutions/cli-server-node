/**
 * Statements and time per authenticated request, with and without the principal cache (users plugin on PostgreSQL).
 *   QCLI_TEST_POSTGRES=postgres://... npx tsx scripts/auth-bench.ts [requests]
 */
import { Pool } from 'pg';
import request from 'supertest';
import { createCliServer } from '../src/create-cli-server';
import { CliUsersBuilder } from '../plugins/users/index';
import { createPostgresUsersStores } from '../plugins/users-postgres/index';

const url = process.env.QCLI_TEST_POSTGRES;
if (!url) throw new Error('set QCLI_TEST_POSTGRES');
const N = Number(process.argv[2] ?? 1000);
const PREFIX = 'authbench_';

async function dropTables(pool: Pool) {
    const { rows } = await pool.query(`SELECT tablename FROM pg_tables WHERE tablename LIKE '${PREFIX}%' OR tablename LIKE '%qcli_migration%'`);
    for (const r of rows) await pool.query(`DROP TABLE IF EXISTS "${r.tablename}" CASCADE`);
}

async function run(label: string, principalCacheSeconds: number) {
    const pool = new Pool({ connectionString: url });
    await dropTables(pool);
    let statements = 0;
    const query = pool.query.bind(pool) as (...a: unknown[]) => unknown;
    (pool as unknown as { query: unknown }).query = (...a: unknown[]) => {
        statements++;
        return query(...a);
    };
    const stores = createPostgresUsersStores(pool, { tablePrefix: PREFIX });
    await stores.init();
    const cli = createCliServer({});
    const users = new CliUsersBuilder()
        .setUserStore(stores.userStore)
        .setGroupStore(stores.groupStore)
        .setCredentialStore(stores.credentialStore)
        .setSessionStore(stores.sessionStore)
        .setApiTokenStore(stores.apiTokenStore)
        .setAuditStore(stores.auditStore)
        .setOptions({ defaultAdminPassword: 'admin123', minPasswordLength: 4, ipRateLimit: 100_000, principalCacheSeconds })
        .build();
    cli.mountPlugin(users);
    await users.ready;
    const server = cli.app.listen(0);
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const login = await request(cli.app).post('/api/v1/qcli/sessions').send({ username: 'root', password: 'admin123' });
    const session = login.body.token as string;
    const created = await request(cli.app).post('/api/v1/qcli/tokens').set('Authorization', `Bearer ${session}`).send({ name: 'bench', expiresInDays: 1 });
    if (created.status !== 201) throw new Error(`token: ${created.status} ${JSON.stringify(created.body)}`);
    const token = created.body.token as string;
    for (const [name, bearer] of [['session', session], ['API token', token]] as const) {
        await fetch(`${base}/api/v1/qcli/permissions`, { headers: { Authorization: `Bearer ${bearer}` } }); // warm up
        statements = 0;
        const start = process.hrtime.bigint();
        for (let i = 0; i < N; i++) {
            const res = await fetch(`${base}/api/v1/qcli/permissions`, { headers: { Authorization: `Bearer ${bearer}` } });
            await res.arrayBuffer();
            if (res.status !== 200) throw new Error(`status ${res.status}`);
        }
        const ms = Number(process.hrtime.bigint() - start) / 1e6;
        console.log(`${label.padEnd(14)} ${name.padEnd(9)} ${N} requests: ${(statements / N).toFixed(2)} statements/request (${statements} in all), ${(ms / N).toFixed(2)} ms/request`);
    }
    server.close();
    users.dispose();
    cli.eventSocketManager.dispose();
    cli.logSocketManager.dispose();
    await dropTables(pool);
    await pool.end();
}

(async () => {
    await run('cache off', 0);
    await run('cache on (10 s)', 10);
    process.exit(0);
})();
