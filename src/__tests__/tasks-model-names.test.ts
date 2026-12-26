/** The names of the model are the ones of the spec (section 16): `Tasks.DeletedAt` and the table `Mentions` with `ById`. */
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { SqlTasksStore } from '../../plugins/tasks/sql-store';
import { disposeWorlds, makeProject, makeTask, startWorld } from './tasks-api-helpers';
import { countingConnection } from './tasks-test-helpers';

afterEach(disposeWorlds);

describe('the model of the SQL store', () => {
    it('Tasks has DeletedAt and Mentions holds id, taskId, commentId, userId, byId, at and readAt', async () => {
        const db = new Database(':memory:');
        const store = new SqlTasksStore({ connection: countingConnection(db).connection });
        await store.ready();
        const columns = (table: string) => (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name);
        expect(columns('QcliTasksTasks')).toContain('DeletedAt');
        expect(columns('QcliTasksMentions')).toEqual(expect.arrayContaining(['Id', 'TaskId', 'CommentId', 'UserId', 'ById', 'At', 'ReadAt']));
        expect(columns('QcliTasksMentions')).not.toContain('ActorId');
        db.close();
    });

    it('a mention is written with the person who wrote it in ById', async () => {
        const w = await startWorld({ store: 'sql', users: { ann: ['tasks:use'], bob: ['tasks:use'] } });
        await makeProject(w, 'ann');
        await makeTask(w, 'ann', 'RB', { description: 'ask @bob' });
        const store = w.tasks.store as SqlTasksStore;
        const rows = await store.connection.session((db) => db.query<{ ById: string; UserId: string }>('SELECT "ById", "UserId" FROM "QcliTasksMentions"'));
        expect(rows).toEqual([{ ById: w.ids.ann, UserId: w.ids.bob }]);
    });
});
