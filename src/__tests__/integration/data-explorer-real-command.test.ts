/**
 * The `data` server command against a real PostgreSQL, through `POST /api/v1/qcli/execute`: `data query` (typed exact
 * parameters, the confirmation of a write), `data browse`, `data relations` and `data access`. Runs only when
 * `DX_IT_POSTGRES` holds a connection string. Creates `it_cmd_*` objects and drops them at the end.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { Client } from 'pg';
import { DataExplorerLanguage, DataExplorerOutputFormat } from '@qodalis/cli-server-abstractions';
import { PostgresDataExplorerProvider } from '../../../plugins/data-explorer-postgres/postgres-data-explorer-provider';
import * as dataExplorerEntry from '../../../plugins/data-explorer/plugin';
import { createCliServer, CliServerResult } from '../../create-cli-server';
import { runCommand } from '../command-test-helpers';

const URL_ = process.env.DX_IT_POSTGRES;
vi.setConfig({ testTimeout: 40_000, hookTimeout: 40_000 });

describe.skipIf(!URL_)('the data command against a real PostgreSQL', () => {
    let admin: Client;
    let cli: CliServerResult;

    const run = (line: string) => runCommand(cli, line, undefined, { outputVersion: 2 });
    const json = async (line: string) => JSON.parse((await runCommand(cli, line)).text);
    const tables = (r: { body: any }) => (r.body.outputs as any[]).filter((o) => o.type === 'table');
    const text = (r: { body: any }) => JSON.stringify(r.body.outputs);

    beforeAll(async () => {
        admin = new Client({ connectionString: URL_ });
        await admin.connect();
        await admin.query('DROP TABLE IF EXISTS public.it_cmd_items; DROP TABLE IF EXISTS public.it_cmd_owners');
        await admin.query('CREATE TABLE public.it_cmd_owners (id serial PRIMARY KEY, name text NOT NULL)');
        await admin.query('CREATE TABLE public.it_cmd_items (id serial PRIMARY KEY, owner_id int REFERENCES public.it_cmd_owners(id), big bigint, price numeric(30,2))');
        await admin.query("INSERT INTO public.it_cmd_owners (name) VALUES ('ann'), ('bob')");
        await admin.query("INSERT INTO public.it_cmd_items (owner_id, big, price) VALUES (1, 9007199254740992, 12345678901234567890.12), (1, 9007199254740993, 12345678901234567890.13), (2, 9007199254740994, 1.50)");
        cli = createCliServer({
            configure: (b) => {
                b.addPlugin(dataExplorerEntry);
                b.addDataExplorerProvider(new PostgresDataExplorerProvider({ connectionString: URL_! }), {
                    name: 'pg', description: 'pg', language: DataExplorerLanguage.Sql, dialect: 'postgres', defaultOutputFormat: DataExplorerOutputFormat.Json, timeout: 20000, maxRows: 1000, readOnly: false,
                });
            },
        });
        await cli.serverPlugins.ready();
    });

    afterAll(async () => {
        cli?.eventSocketManager.dispose();
        cli?.logSocketManager.dispose();
        if (admin) {
            await admin.query('DROP TABLE IF EXISTS public.it_cmd_items; DROP TABLE IF EXISTS public.it_cmd_owners').catch(() => undefined);
            await admin.end();
        }
    });

    it('data query: typed parameters match only the exact row', async () => {
        const exact = await json('data query pg "SELECT big::text AS big, price::text AS price FROM public.it_cmd_items WHERE big = @big AND price = @price" --param big:integer=9007199254740993 --param price:decimal=12345678901234567890.13 --json');
        expect(exact.success, JSON.stringify(exact)).toBe(true);
        expect(exact.rows).toEqual([['9007199254740993', '12345678901234567890.13']]);
        const neighbour = await json('data query pg "SELECT id FROM public.it_cmd_items WHERE big = @big AND price = @price" --param big:integer=9007199254740993 --param price:decimal=12345678901234567890.12 --json');
        expect(neighbour.rows).toEqual([]);
        const table = await run('data query pg "SELECT id, big FROM public.it_cmd_items ORDER BY id"');
        expect(table.exitCode).toBe(0);
        expect(tables(table)[0].headers[0]).toMatch(/^id/);
    });

    it('data query: a write needs its token (exit code 2), then runs once with --confirm', async () => {
        const sql = "UPDATE public.it_cmd_items SET price = 2 WHERE owner_id = 2";
        const first = await runCommand(cli, `data query pg "${sql}" --json`);
        expect(first.exitCode).toBe(2);
        const token = JSON.parse(first.text).confirmation.token as string;
        expect((await admin.query('SELECT price::text FROM public.it_cmd_items WHERE owner_id = 2')).rows[0].price).toBe('1.50');
        const ran = await run(`data query pg "${sql}" --confirm ${token}`);
        expect(ran.exitCode).toBe(0);
        expect(text(ran)).toContain('1 row affected');
        expect((await admin.query('SELECT price::text FROM public.it_cmd_items WHERE owner_id = 2')).rows[0].price).toBe('2.00');
        expect((await run(`data query pg "${sql}" --confirm ${token}`)).exitCode).not.toBe(0);
    });

    it('data browse: a page sorted by a field, equal to the REST answer', async () => {
        const r = await run('data browse pg it_cmd_items --sort id --desc --size 2');
        expect(r.exitCode).toBe(0);
        expect(tables(r)[0].rows.map((row: unknown[]) => row[0])).toEqual([3, 2]);
        const asJson = await json('data browse pg it_cmd_items --sort id --size 2 --json');
        expect(asJson.rows.map((row: unknown[]) => row[0])).toEqual([1, 2]);
        expect(asJson.size).toBe(2);
    });

    it('data relations: the foreign key between the two objects', async () => {
        const body = await json('data relations pg --search it_cmd_ --json');
        expect(body.objects.map((o: { name: string }) => o.name).sort()).toEqual(['it_cmd_items', 'it_cmd_owners']);
        expect(body.relations).toEqual(expect.arrayContaining([expect.objectContaining({ from: expect.objectContaining({ object: expect.stringContaining('it_cmd_items'), fields: ['owner_id'] }), to: expect.objectContaining({ object: expect.stringContaining('it_cmd_owners'), fields: ['id'] }) })]));
        const shown = await run('data relations pg --search it_cmd_');
        expect(shown.exitCode).toBe(0);
        expect(text(shown)).toContain('Relations');
    });

    it('data access: who the source connects as and what it may do', async () => {
        const body = await json('data access pg --search it_cmd_ --json');
        expect(body.account.name).toBeTruthy();
        expect(body.summary).toMatchObject({ read: expect.any(String), write: expect.any(String) });
        expect(JSON.stringify(body)).not.toContain('postgres://');
        const shown = await run('data access pg --search it_cmd_');
        expect(shown.exitCode).toBe(0);
        expect(text(shown)).toContain('Account');
    });
});
