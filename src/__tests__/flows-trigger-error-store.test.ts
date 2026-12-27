/**
 * The last trigger error is kept with the flow (a nullable JSON column `LastTriggerErrorJson`), not in memory: it survives a restart, every copy sees it, and a
 * write never counts as an edit (no `updatedAt`, no draft revision, the published version untouched, no audit entry).
 */
import express from 'express';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { sqliteConnection } from '@qodalis/cli-server-plugin-databases';
import type { FlowStepType } from '@qodalis/cli-server-abstractions';
import { createCliServer, type CliServerResult } from '../create-cli-server';
import { CliFlowsBuilder, SYSTEM_CALLER, type CliFlowsPluginResult } from '../../plugins/flows/index';
import { CliMigrationRunner } from '@qodalis/cli-server-plugin-databases';
import { MemoryFlowsStore } from '../../plugins/flows/memory-store';
import { FLOWS_TABLES, SqlFlowsStore, flowsMigrations } from '../../plugins/flows/sql-store';
import { REAL_KINDS, openPool } from './tasks-test-helpers';
import type { FlowsStore } from '../../plugins/flows/store';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(read: () => Promise<T | undefined | false> | T | undefined | false, ms = 8000): Promise<T> {
    const end = Date.now() + ms;
    for (;;) {
        const v = await read();
        if (v) return v as T;
        if (Date.now() > end) throw new Error('timed out waiting');
        await sleep(20);
    }
}

const trigger: FlowStepType = {
    type: 'trigger.demo',
    title: 'Demo',
    group: 'trigger',
    ports: ['out'],
    configSchema: { type: 'object', properties: { refuse: { type: 'boolean' } } },
    eventTrigger: {
        events: () => ['demo:changed'],
        accept: (_event, config) => (config.refuse === true ? { refused: { code: 'forbidden', message: 'the flow is not granted demo:use' } } : { input: {} }),
    },
};

interface Rig {
    cli: CliServerResult;
    flows: CliFlowsPluginResult;
    audit: string[];
}
const rigs: Rig[] = [];
const closers: Array<() => void | Promise<void>> = [];
afterEach(async () => {
    for (const r of rigs.splice(0)) {
        await r.flows.dispose();
        r.cli.eventSocketManager.dispose();
        r.cli.logSocketManager.dispose();
    }
    for (const c of closers.splice(0)) await c();
});

/** A server with the flows plugin on `store`; a second one on the same store is "another copy" or "after a restart". */
async function start(store: FlowsStore, clock: () => Date = () => new Date()): Promise<Rig> {
    const cli = createCliServer({ allowAnonymousAdmin: true });
    const audit: string[] = [];
    const flows = new CliFlowsBuilder().useStore(store).setConsoleDir(false).setClock(clock).setAudit((e) => void audit.push(String(e.event))).build();
    cli.mountPlugin({ prefix: '/api/v1/qcli/demo', router: express.Router(), flowSteps: { plugin: 'demo', steps: [trigger] } });
    cli.mountPlugin(flows as never);
    await flows.ready;
    await cli.startEvents();
    const rig = { cli, flows, audit };
    rigs.push(rig);
    return rig;
}

/** A SQLite store, or a store on a real database (QCLI_TEST_POSTGRES, QCLI_TEST_MYSQL, QCLI_TEST_MSSQL) in tables of its own that are dropped afterwards. */
async function realStore(kind: (typeof REAL_KINDS)[number]) {
    const { connection, close } = await openPool(kind);
    const prefix = `T${Math.random().toString(36).slice(2, 8)}`;
    const quote = (n: string) => (kind === 'mysql' ? `\`${n}\`` : `"${n}"`);
    closers.push(async () => {
        for (const table of [...FLOWS_TABLES].reverse().concat(['MigrationRuns', 'Migrations'] as never)) await connection.session((x) => x.exec(`DROP TABLE IF EXISTS ${quote(`${prefix}${table}`)}`)).catch(() => undefined);
        await close();
    });
    return { connection, prefix, store: new SqlFlowsStore({ connection, tablePrefix: prefix }) as FlowsStore };
}

const KINDS = {
    memory: async () => ({ store: new MemoryFlowsStore() as FlowsStore }),
    sql: async () => {
        const db = new Database(':memory:');
        closers.push(() => db.close());
        return { store: new SqlFlowsStore({ connection: sqliteConnection(db) }) as FlowsStore };
    },
    postgres: () => realStore('postgres'),
    mysql: () => realStore('mysql'),
    mssql: () => realStore('mssql'),
};

describe.each(['memory', 'sql', ...REAL_KINDS] as const)('the last trigger error in the store (%s)', (kind) => {
    async function publishRefusing(r: Rig, name = 'refuser'): Promise<string> {
        const flow = await r.flows.service.create(SYSTEM_CALLER, { name, definition: { schema: 1, nodes: [{ id: 'trigger', type: 'trigger.demo', config: { refuse: true } }, { id: 'finish', type: 'control.end', config: {} }], edges: [{ id: 'e1', from: 'trigger', to: 'finish', port: 'out' }] } });
        await r.flows.service.publish(SYSTEM_CALLER, flow.id, {});
        await r.flows.service.setEnabled(SYSTEM_CALLER, flow.id, true);
        return flow.id;
    }

    it('store contract: written once a minute judged against the stored at, cleared, and a write is no edit', async () => {
        const { store } = await KINDS[kind]();
        const r = await start(store);
        const id = await publishRefusing(r);
        const before = (await store.getFlow(id))!;
        expect(before.lastTriggerError ?? null).toBeNull();
        const t0 = '2026-12-28T10:00:00.000Z';
        expect(await store.recordTriggerError(id, { message: 'one', code: 'forbidden', at: t0 }, 60_000)).toBe(true);
        // within the minute: nothing is written, whatever the message
        expect(await store.recordTriggerError(id, { message: 'two', code: 'not_member', at: '2026-12-28T10:00:30.000Z' }, 60_000)).toBe(false);
        expect((await store.getFlow(id))!.lastTriggerError).toEqual({ message: 'one', code: 'forbidden', at: t0 });
        // a minute later: written again
        expect(await store.recordTriggerError(id, { message: 'two', at: '2026-12-28T10:01:00.000Z' }, 60_000)).toBe(true);
        const after = (await store.getFlow(id))!;
        expect(after.lastTriggerError).toEqual({ message: 'two', at: '2026-12-28T10:01:00.000Z' });
        // no edit: the stamp, the revision, the published version and the draft are as they were
        expect(after.updatedAt).toBe(before.updatedAt);
        expect(after.updatedBy).toBe(before.updatedBy);
        expect(after.draftRevision).toBe(before.draftRevision);
        expect(after.publishedVersion).toBe(before.publishedVersion);
        expect(after.hasDraftChanges).toBe(before.hasDraftChanges);
        expect(after.draft).toEqual(before.draft);
        // lists carry it
        expect((await store.listFlows({ paging: { page: 1, size: 20, skip: 0 } } as never)).items[0].lastTriggerError).toMatchObject({ message: 'two' });
        expect((await store.listTriggerFlows())[0]).toMatchObject({ hasTriggerError: true });
        // a draft save keeps it
        const view = await r.flows.service.get(SYSTEM_CALLER, id);
        await r.flows.service.saveDraft(SYSTEM_CALLER, id, { title: 'Renamed', expectedRevision: view.draftRevision });
        expect((await store.getFlow(id))!.lastTriggerError).toMatchObject({ message: 'two' });
        // clear: true once, false when there was none
        expect(await store.clearTriggerError([id])).toBe(1);
        expect(await store.clearTriggerError([id])).toBe(0);
        expect((await store.getFlow(id))!.lastTriggerError ?? null).toBeNull();
        expect(r.audit.filter((e) => /trigger/.test(e))).toEqual([]);
    });

    it('survives a restart of the service on the same store; a second service sees it and does not write within the minute', async () => {
        const { store } = await KINDS[kind]();
        let writes = 0;
        const real = store.recordTriggerError.bind(store);
        store.recordTriggerError = async (...args) => {
            const written = await real(...args);
            if (written) writes++;
            return written;
        };
        const a = await start(store);
        const id = await publishRefusing(a);
        await until(() => a.flows.triggers.index.match('demo:changed').length === 1 || undefined);
        await a.cli.eventBus.publish('demo:changed', {}, {} as never);
        const first = (await until(async () => (await a.flows.service.get(SYSTEM_CALLER, id)).lastTriggerError)) as { message: string; at: string; code: string };
        expect(first).toMatchObject({ code: 'forbidden', message: 'the flow is not granted demo:use' });
        await a.flows.dispose();
        const b = await start(store);
        expect((await b.flows.service.get(SYSTEM_CALLER, id)).lastTriggerError).toEqual(first);
        const row = ((await b.flows.service.list(SYSTEM_CALLER, {})).items as Array<{ name: string; lastTriggerError?: unknown }>).find((f) => f.name === 'refuser');
        expect(row?.lastTriggerError).toEqual(first);
        await until(() => b.flows.triggers.index.match('demo:changed').length === 1 || undefined);
        const written = writes;
        await b.cli.eventBus.publish('demo:changed', {}, {} as never);
        await sleep(500);
        await b.flows.triggers.flush();
        expect(writes).toBe(written);
        expect((await b.flows.service.get(SYSTEM_CALLER, id)).lastTriggerError).toEqual(first);
    });

    it('publish clears it for both services, and so does a run the trigger starts', async () => {
        const { store } = await KINDS[kind]();
        const a = await start(store);
        const b = await start(store);
        const id = await publishRefusing(a);
        await a.flows.triggers.sync();
        await b.flows.triggers.sync();
        await a.cli.eventBus.publish('demo:changed', {}, {} as never);
        await until(async () => (await b.flows.service.get(SYSTEM_CALLER, id)).lastTriggerError);
        // the draft changes to accept; publishing clears it
        const view = await a.flows.service.get(SYSTEM_CALLER, id);
        await a.flows.service.saveDraft(SYSTEM_CALLER, id, { definition: { ...view.definition, nodes: view.definition.nodes.map((n: any) => (n.id === 'trigger' ? { ...n, config: {} } : n)) }, expectedRevision: view.draftRevision });
        await a.flows.service.publish(SYSTEM_CALLER, id, {});
        expect((await a.flows.service.get(SYSTEM_CALLER, id)).lastTriggerError).toBeUndefined();
        expect((await b.flows.service.get(SYSTEM_CALLER, id)).lastTriggerError).toBeUndefined();
        // an error stored by one copy is cleared by the other copy's started run
        await store.recordTriggerError(id, { message: 'stale', code: 'error', at: new Date().toISOString() }, 60_000);
        await b.flows.triggers.sync();
        await a.flows.triggers.sync();
        await b.cli.eventBus.publish('demo:changed', {}, {} as never);
        await until(async () => !(await a.flows.service.get(SYSTEM_CALLER, id)).lastTriggerError);
        expect((await store.listFlows({ paging: { page: 1, size: 20, skip: 0 } } as never)).items[0].lastTriggerError ?? null).toBeNull();
    });
});

/** A database made by the previous migration (10: no `LastTriggerErrorJson`) gains the column when the store opens, and keeps its rows. */
describe.each(['sql', ...REAL_KINDS] as const)('flows migration 11: a database of the previous version gains the last trigger error (%s)', (kind) => {
    it('keeps the flows, takes the column and stores an error', async () => {
        const { connection, prefix, store } = await (async () => {
            if (kind === 'sql') {
                const db = new Database(':memory:');
                closers.push(() => db.close());
                const connection = sqliteConnection(db);
                return { connection, prefix: undefined, store: new SqlFlowsStore({ connection }) };
            }
            const real = await realStore(kind);
            return { ...real, store: real.store as SqlFlowsStore };
        })();
        await store.ready();
        const record = (id: string, name: string) => ({
            id, name, title: name, description: '', enabled: false, publishedVersion: null, hasDraftChanges: true, trigger: { type: 'trigger.manual' }, limits: { maxConcurrentRuns: 10, overlap: 'queue', maxQueued: 1000 },
            runners: null, origin: 'ui', originSource: null, originDetail: null, contentHash: null, missing: false, enabledBySource: false, lastRun: null, createdAt: '2026-12-28T09:00:00.000Z', createdBy: 'root',
            updatedAt: '2026-12-28T09:00:00.000Z', updatedBy: 'root', draft: { schema: 1, nodes: [{ id: 'trigger', type: 'trigger.manual', config: {} }], edges: [] }, draftRevision: 1,
        });
        const flows = [record('m1', 'one'), record('m2', 'two')];
        for (const f of flows) await store.insertFlow(f as never);
        // Back to migration 10: the column is gone, the rows stay
        const options = prefix ? { tablePrefix: prefix } : {};
        const runner = new CliMigrationRunner('flows', { connection, ...options }).addSource(flowsMigrations(options));
        const down = await runner.down({ to: '10', trigger: 'startup', wait: true });
        expect('status' in down && down.status).toBe('succeeded');
        const q = kind === 'mysql' ? '`' : '"';
        const columns = async () => (await connection.session((x) => x.query(`SELECT * FROM ${q}${prefix ?? 'Qcli'}Flows${q} WHERE ${q}Id${q} = ?`, ['m1'])))[0] as Record<string, unknown>;
        expect(Object.keys(await columns())).not.toContain('LastTriggerErrorJson');
        expect(Object.keys(await columns())).toContain('Name');
        // A store opened on that database migrates it up
        const upgraded = new SqlFlowsStore({ connection, ...options });
        await upgraded.ready();
        expect(Object.keys(await columns())).toContain('LastTriggerErrorJson');
        expect((await upgraded.getFlow('m1'))?.name).toBe('one');
        expect((await upgraded.getFlow('m2'))?.name).toBe('two');
        expect((await upgraded.getFlow('m1'))?.lastTriggerError ?? null).toBeNull();
        const error = { message: 'refused', code: 'forbidden', at: '2026-12-28T10:00:00.000Z' };
        expect(await upgraded.recordTriggerError('m1', error, 60_000)).toBe(true);
        expect((await upgraded.getFlow('m1'))?.lastTriggerError).toEqual(error);
        expect((await upgraded.getFlow('m2'))?.lastTriggerError ?? null).toBeNull();
        expect(await upgraded.clearTriggerError(['m1', 'm2'])).toBe(1);
    });
});
