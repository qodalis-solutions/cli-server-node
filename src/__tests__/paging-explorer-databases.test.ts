/** Paging of the data explorer schema (tables, q) and of a database's migrations (status, q; by id). */
import { describe, it, expect, afterEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import Database from 'better-sqlite3';
import { DataExplorerLanguage, DataExplorerOutputFormat } from '@qodalis/cli-server-abstractions';
import { DataExplorerExecutor, DataExplorerRegistry } from '@qodalis/cli-server-plugin-data-explorer';
import { createDataExplorerController } from '../../plugins/data-explorer/data-explorer-controller';
import { CliDatabasesBuilder, sqliteConnection, type CliMigration } from '@qodalis/cli-server-plugin-databases';
import { createCliServer } from '../create-cli-server';
import { expectPaged } from './paging-checks';

const disposables: Array<() => unknown> = [];
afterEach(() => {
    for (const d of disposables.splice(0)) d();
});

describe('data explorer schema pages', () => {
    it('tables with their columns, q over the table name, by name; without page the schema as before', async () => {
        const registry = new DataExplorerRegistry();
        const names = ['zeta', 'Alpha', 'orders', 'order_items', 'users'];
        registry.register(
            {
                executeAsync: async () => ({ success: true } as never),
                getSchemaAsync: async () => ({ source: 'db', tables: names.map((name) => ({ name, type: 'table', columns: [{ name: 'Id', type: 'int', nullable: false }] })) }),
            },
            { name: 'db', description: 'Test', language: DataExplorerLanguage.Sql, defaultOutputFormat: DataExplorerOutputFormat.Table },
        );
        const app = express();
        app.use('/de', createDataExplorerController(registry, new DataExplorerExecutor(registry)));
        const url = '/de/schema?source=db';
        await expectPaged({ app, url, total: 5, idOf: (t) => t.name, compat: (body) => expect([body.source, body.tables.length]).toEqual(['db', 5]) });
        const page = (await request(app).get(`${url}&page=1&size=100`)).body;
        expect(page.items.map((t: any) => t.name)).toEqual(['Alpha', 'order_items', 'orders', 'users', 'zeta']);
        expect(page.items[0].columns).toHaveLength(1);
        await expectPaged({ app, url: `${url}&q=ORDER`, total: 2, idOf: (t) => t.name });
        expect((await request(app).get('/de/schema?page=1')).status).toBe(400); // source still required
    });
});

describe('database migrations page', () => {
    it('status and q filters, by id; without page the migrations as before', async () => {
        const list: CliMigration[] = Array.from({ length: 5 }, (_, i) => ({ id: String(i + 1).padStart(3, '0'), name: `step ${i + 1}`, up: `CREATE TABLE "T${i}" ("Id" INTEGER PRIMARY KEY)`, down: `DROP TABLE "T${i}"` }));
        const db = new Database(':memory:');
        const cli = createCliServer();
        disposables.push(() => {
            cli.eventSocketManager.dispose();
            cli.logSocketManager.dispose();
            db.close();
        });
        const plugin = new CliDatabasesBuilder().addDatabase('main', { connection: sqliteConnection(db) }).addMigrations('main', 'app', list).build();
        cli.mountPlugin(plugin);
        const url = '/api/v1/qcli/databases/main/migrations';
        await expectPaged({ app: cli.app, url, total: 5, idOf: (m) => m.id, compat: (body) => expect([body.name, body.migrations.length]).toEqual(['main', 5]) });
        expect((await request(cli.app).get(`${url}?page=1&size=100`)).body.items.map((m: any) => m.id)).toEqual(['001', '002', '003', '004', '005']);
        await expectPaged({ app: cli.app, url: `${url}?status=pending`, total: 5, idOf: (m) => m.id });
        await expectPaged({ app: cli.app, url: `${url}?q=step%204`, total: 1, idOf: (m) => m.id });
        expect((await request(cli.app).get(`${url}?page=1&status=applied`)).body).toMatchObject({ items: [], total: 0 });
        expect((await request(cli.app).get(`${url}?page=1&status=nope`)).status).toBe(400);
        expect((await request(cli.app).get('/api/v1/qcli/databases/none/migrations?page=1')).status).toBe(404);
    });
});
