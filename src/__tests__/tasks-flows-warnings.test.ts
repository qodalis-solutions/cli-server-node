/** Every answer that carries `issues` carries the same guard warnings (tasks_use_missing, not_a_member) for the same definition. */
import { afterEach, describe, expect, it } from 'vitest';
import { ORDERS, disposeBoth, newProject, startBoth, type Both } from './tasks-flows-helpers';

afterEach(disposeBoth);

const def = (permissions: string[], project = 'DEMO') => ({
    schema: 1,
    permissions,
    nodes: [{ id: 'trigger', type: 'trigger.task', config: { on: ['created'], project } }, { id: 'finish', type: 'control.end', config: {} }],
    edges: [{ id: 'e1', from: 'trigger', to: 'finish', port: 'out' }],
});
const codes = (issues: Array<{ code: string; severity: string }>) => issues.filter((i) => i.severity === 'warning').map((i) => i.code).sort();
const BOTH = ['not_a_member', 'tasks_use_missing'];

describe.each(ORDERS)('guard warnings on every answer (%s)', (order) => {
    async function world(): Promise<Both> {
        const w = await startBoth({ order, users: { ann: ['tasks:use', 'flows:read'] } });
        await newProject(w, 'ann', 'DEMO');
        return w;
    }

    it('create answers the warnings: no grant and no membership, and tasks:use without membership', async () => {
        const w = await world();
        const a = await w.flowApi('post', '', 'root', { name: 'no-grant', definition: def([]) });
        expect(a.status).toBe(201);
        expect(codes(a.body.issues)).toEqual(BOTH);
        const b = await w.flowApi('post', '', 'root', { name: 'no-member', definition: def(['tasks:use']) });
        expect(codes(b.body.issues)).toEqual(['not_a_member']);
    });

    it('save draft, get, validate, publish, restore and duplicate carry the same warnings', async () => {
        const w = await world();
        const made = (await w.flowApi('post', '', 'root', { name: 'w1', definition: def(['tasks:use']) })).body;
        const saved = await w.flowApi('put', `/${made.id}`, 'root', { definition: def([]), expectedRevision: made.draftRevision });
        expect(saved.status).toBe(200);
        expect(codes(saved.body.issues)).toEqual(BOTH);
        expect(codes((await w.flowApi('get', `/${made.id}`, 'root')).body.issues)).toEqual(BOTH);
        expect(codes((await w.flowApi('post', `/${made.id}/validate`, 'root', {})).body.issues)).toEqual(BOTH);
        const published = await w.flowApi('post', `/${made.id}/publish`, 'root', {});
        expect(published.status).toBe(200);
        expect(codes(published.body.issues)).toEqual(BOTH);
        const restored = await w.flowApi('post', `/${made.id}/versions/${published.body.version}/restore`, 'root');
        expect(codes(restored.body.issues)).toEqual(BOTH);
        const copy = await w.flowApi('post', `/${made.id}/duplicate`, 'root', { name: 'w1-copy' });
        expect(codes(copy.body.issues)).toEqual(BOTH);
    });

    it('YAML check and import carry them too', async () => {
        const w = await world();
        const yaml = (await w.flowApi('post', '/yaml', 'root', { name: 'fromyaml', definition: def([]) })).body.yaml as string;
        const checked = await w.flowApi('post', '/yaml/check', 'root', { yaml });
        expect(checked.status).toBe(200);
        // not stored yet: no id, so only the grant can be judged
        expect(codes(checked.body.flows[0].issues)).toEqual(['tasks_use_missing']);
        const imported = await w.flowApi('post', '/import', 'root', { yaml });
        expect(imported.status).toBe(200);
        expect(codes(imported.body.flows[0].issues)).toEqual(BOTH);
        // stored now: the check knows the flow by name and judges the membership too
        expect(codes((await w.flowApi('post', '/yaml/check', 'root', { yaml })).body.flows[0].issues)).toEqual(BOTH);
    });
});
