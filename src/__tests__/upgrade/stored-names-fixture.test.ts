import { describe, expect, it } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import Database from 'better-sqlite3';
import { previousConfigProvider, previousEventType, previousOriginSource, previousPermission, previousSource, rewriteDocument } from '@qodalis/server-abstractions';
import { rewriteStoredNamesFrom300, sqliteConnection } from '@qodalis/server-plugin-databases';

interface Case {
    input: string;
    expected: string;
}
const fixture = JSON.parse(readFileSync(join(__dirname, '..', '..', '..', 'fixtures', 'upgrade', 'stored-names.json'), 'utf8')) as {
    source: Case[];
    originSource: Case[];
    eventType: Case[];
    permission: Case[];
    configProvider: Case[];
    document: Array<{ name: string; input: unknown; expected: unknown }>;
    untouched: { values: string[] };
};

describe('the stored-names fixture shared by the three servers', () => {
    const maps: Array<[string, (v: string) => string, Case[]]> = [
        ['source', previousSource, fixture.source],
        ['originSource', previousOriginSource, fixture.originSource],
        ['eventType', previousEventType, fixture.eventType],
        ['permission', previousPermission, fixture.permission],
        ['configProvider', previousConfigProvider, fixture.configProvider],
    ];
    for (const [name, map, cases] of maps) {
        it(`${name}: every case`, () => {
            for (const c of cases) expect(map(c.input), `${name} ${c.input}`).toBe(c.expected);
        });
    }

    it('document: every case, only event, permission and permissions change', () => {
        for (const c of fixture.document) {
            const copy = structuredClone(c.input);
            rewriteDocument(copy);
            expect(copy, c.name).toEqual(c.expected);
        }
    });

    it('untouched: the values stay exactly as stored through the real row rewrite (payloads, options, a trigger filter)', async () => {
        const db = new Database(':memory:');
        db.exec(`
CREATE TABLE "QdScheduledEvents" ("Id" TEXT, "Source" TEXT, "DataJson" TEXT);
CREATE TABLE "QdEventOutbox" ("Id" TEXT, "OptionsJson" TEXT, "DataJson" TEXT);
CREATE TABLE "QdFlows" ("Id" TEXT, "TriggerFilter" TEXT);`);
        fixture.untouched.values.forEach((v, i) => {
            db.prepare('INSERT INTO "QdScheduledEvents" VALUES (?, ?, ?)').run(`s${i}`, 'qcli/orders', v);
            db.prepare('INSERT INTO "QdEventOutbox" VALUES (?, ?, ?)').run(`o${i}`, v, v);
            db.prepare('INSERT INTO "QdFlows" VALUES (?, ?)').run(`f${i}`, v);
        });
        await sqliteConnection(db).session((s) => rewriteStoredNamesFrom300(s));
        const col = (sql: string) => (db.prepare(sql).all() as Array<Record<string, string>>).map((r) => Object.values(r)[0]);
        expect(col('SELECT "DataJson" FROM "QdScheduledEvents" ORDER BY "Id"')).toEqual(fixture.untouched.values);
        expect(col('SELECT "OptionsJson" FROM "QdEventOutbox" ORDER BY "Id"')).toEqual(fixture.untouched.values);
        expect(col('SELECT "DataJson" FROM "QdEventOutbox" ORDER BY "Id"')).toEqual(fixture.untouched.values);
        expect(col('SELECT "TriggerFilter" FROM "QdFlows" ORDER BY "Id"')).toEqual(fixture.untouched.values);
        // the source column of the same rows was rewritten
        expect(new Set(col('SELECT "Source" FROM "QdScheduledEvents"'))).toEqual(new Set(['qd/orders']));
    });
});
