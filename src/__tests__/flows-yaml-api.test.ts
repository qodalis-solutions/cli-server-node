/** The YAML routes of the flows API: schema, check, export, import (all or none, overwrite, code flows, enabled, escalation, size). */
import { describe, it, expect, afterEach } from 'vitest';
import request from 'supertest';
import { createCliServer, type CliServerResult } from '../create-cli-server';
import { CliFlowsBuilder, SYSTEM_CALLER, type CliFlowsPluginResult } from '../../plugins/flows/index';
import { protect } from './command-test-helpers';

const V1 = '/api/v1/qcli';
const F = `${V1}/flows`;

const HELLO = `name: hello
title: Say hello
trigger:
  type: manual
steps:
  - id: greeting
    type: set
    values:
      text: "Hello, {{ coalesce(trigger.input.name, 'world') }}!"
  - id: done
    type: end
    output:
      greeting: "{{ vars.text }}"
`;
const second = (name: string, extra = '') => `name: ${name}
trigger:
  type: manual
${extra}steps:
  - id: done
    type: end
`;

const running: Array<{ cli: CliServerResult; flows: CliFlowsPluginResult }> = [];
afterEach(async () => {
    for (const { cli, flows } of running.splice(0)) {
        await flows.dispose();
        cli.eventSocketManager.dispose();
        cli.logSocketManager.dispose();
    }
});

async function start(users?: Record<string, string[]>) {
    const cli = createCliServer({ allowAnonymousAdmin: true });
    const audits: Array<Record<string, any>> = [];
    const flows = new CliFlowsBuilder()
        .useMemory()
        .setConsoleDir(false)
        .setAudit(async (e) => void audits.push(e))
        .build();
    cli.mountPlugin(flows);
    running.push({ cli, flows });
    const auth = users ? await protect(cli, users) : undefined;
    const tokens = auth?.tokens ?? {};
    const api = (method: 'get' | 'post', path: string, who?: string, body?: object) => {
        let r = request(cli.app)[method](`${F}${path}`);
        if (who) r = r.set({ Authorization: `Bearer ${tokens[who]}` });
        return body ? r.send(body) : r;
    };
    const names = async () => ((await flows.service.list(SYSTEM_CALLER, { size: 100 })).items as Array<{ name: string }>).map((f) => f.name).sort();
    return { cli, flows, api, tokens, audits, names };
}

describe('flows YAML API', () => {
    it('POST /yaml/check reads and never writes: flows on success, errors with line and column otherwise', async () => {
        const { api, names } = await start();
        const ok = (await api('post', '/yaml/check', undefined, { yaml: HELLO })).body;
        expect(ok.errors).toEqual([]);
        expect(ok.flows[0]).toMatchObject({ name: 'hello', title: 'Say hello', line: 1 });
        expect(ok.flows[0].definition.nodes.map((n: any) => n.id)).toEqual(['trigger', 'greeting', 'done']);
        const bad = (await api('post', '/yaml/check', undefined, { yaml: 'name: x\ntrigger:\n  type: manual\n  foo: 1\nsteps:\n  - id: a\n    type: end\n' })).body;
        expect(bad.flows).toEqual([]);
        expect(bad.errors).toEqual([expect.objectContaining({ line: 4, column: 3, code: 'unknown_key' })]);
        const defaults = (await api('post', '/yaml/check', undefined, { yaml: 'trigger:\n  type: manual\nsteps:\n  - id: a\n    type: end\n', defaults: { name: 'kept', title: 'Kept title' } })).body;
        expect(defaults.flows[0]).toMatchObject({ name: 'kept', title: 'Kept title' });
        expect((await api('post', '/yaml/check', undefined, {})).status).toBe(400);
        expect(await names()).toEqual([]);
    });

    it('POST /yaml writes a definition or stored flows as YAML', async () => {
        const { api, flows } = await start();
        await api('post', '/import', undefined, { yaml: HELLO });
        const stored = (await api('post', '/yaml', undefined, { ids: ['hello'] })).body.yaml as string;
        expect(stored).toContain('name: hello\ntitle: Say hello\nenabled: false\ntrigger:');
        const view = await flows.service.get(SYSTEM_CALLER, 'hello');
        const given = (await api('post', '/yaml', undefined, { name: 'copy', title: 'Copy', definition: view.definition })).body.yaml as string;
        expect(given).toBe(stored.replace('name: hello\ntitle: Say hello\nenabled: false\n', 'name: copy\ntitle: Copy\n'));
        expect((await api('post', '/yaml', undefined, { ids: ['nope'] })).status).toBe(404);
        expect((await api('post', '/yaml', undefined, {})).status).toBe(400);
        // what /yaml writes, /import reads back as the same flow
        const again = await api('post', '/import', undefined, { yaml: given });
        expect(again.status).toBe(200);
        expect((await flows.service.get(SYSTEM_CALLER, 'copy')).definition).toEqual(view.definition);
    });

    it('POST /import: drafts, disabled, unpublished; the audit entry and the events', async () => {
        const { api, flows, audits, cli } = await start();
        const seen: string[] = [];
        cli.eventBus.subscribe('flow:*', (e) => void seen.push(e.type));
        const res = await api('post', '/import', undefined, { yaml: `${HELLO}---\n${second('other')}` });
        expect(res.status).toBe(200);
        expect(res.body.flows).toEqual([expect.objectContaining({ name: 'hello', created: true }), expect.objectContaining({ name: 'other', created: true })]);
        expect(await flows.service.get(SYSTEM_CALLER, 'hello')).toMatchObject({ enabled: false, publishedVersion: null, draftRevision: 1, title: 'Say hello' });
        expect(audits.filter((a) => a.event === 'flows.import').map((a) => a.target)).toEqual(['flow:hello', 'flow:other']);
        expect(seen.filter((t) => t === 'flow:created')).toHaveLength(2);
    });

    it('import is all or none: a problem in the second flow, a taken name, a duplicate in the text', async () => {
        const { api, names } = await start();
        const broken = await api('post', '/import', undefined, { yaml: `${HELLO}---\nname: bad\ntrigger:\n  type: manual\nsteps:\n  - id: a\n    type: end\n    foo: 1\n` });
        expect(broken.status).toBe(400);
        expect(broken.body.error).toBe('invalid_yaml');
        expect(broken.body.errors).toEqual([expect.objectContaining({ line: 21, column: 5, code: 'unknown_key' })]);
        expect(await names()).toEqual([]);
        await api('post', '/import', undefined, { yaml: second('taken') });
        const clash = await api('post', '/import', undefined, { yaml: `${second('fresh')}---\n${second('taken')}` });
        expect(clash.status).toBe(409);
        expect(clash.body).toMatchObject({ error: 'name_taken' });
        expect(clash.body.message).toContain('taken');
        expect(await names()).toEqual(['taken']);
        expect((await api('post', '/import', undefined, { yaml: `${second('twice')}---\n${second('twice')}` })).status).toBe(409);
        expect((await api('post', '/import', undefined, { yaml: '# nothing\n' })).status).toBe(400);
        expect(await names()).toEqual(['taken']);
    });

    it('overwrite replaces the draft of a flow of the Console with a new revision; a code flow is never overwritten', async () => {
        const { api, flows, names } = await start();
        await api('post', '/import', undefined, { yaml: second('mine') });
        const before = await flows.service.get(SYSTEM_CALLER, 'mine');
        const changed = `name: mine
title: Changed
trigger:
  type: event
  event: app:thing
steps:
  - id: a
    type: set
    values: {n: 1}
  - id: done
    type: end
`;
        expect((await api('post', '/import', undefined, { yaml: changed })).status).toBe(409);
        const res = await api('post', '/import', undefined, { yaml: changed, overwrite: true });
        expect(res.status).toBe(200);
        expect(res.body.flows).toEqual([expect.objectContaining({ id: before.id, name: 'mine', created: false })]);
        const after = await flows.service.get(SYSTEM_CALLER, 'mine');
        expect(after).toMatchObject({ id: before.id, title: 'Changed', draftRevision: before.draftRevision + 1 });
        expect(after.definition.nodes.map((n) => n.id)).toEqual(['trigger', 'a', 'done']);
        // a flow of a file or of code
        const record = (await flows.store.getFlow('mine'))!;
        await flows.store.deleteFlow(record.id);
        await flows.store.insertFlow({ ...record, origin: 'code', originSource: 'files' });
        const refused = await api('post', '/import', undefined, { yaml: `${second('fresh')}---\n${changed}`, overwrite: true });
        expect(refused.status).toBe(409);
        expect(refused.body.error).toBe('code_flow');
        expect(await names()).toEqual(['mine']);
        expect((await flows.service.get(SYSTEM_CALLER, 'mine')).title).toBe('Changed');
    });

    it('enabled: true publishes and enables the flow; the publisher must hold its permissions (permission_escalation, nothing imported)', async () => {
        const { api, flows, names } = await start({
            publisher: ['commands:execute', 'flows:read', 'flows:edit', 'flows:publish'],
            editor: ['commands:execute', 'flows:read', 'flows:edit'],
            full: ['commands:execute', 'flows:read', 'flows:edit', 'flows:publish', 'events:publish'],
        });
        const live = `name: live
title: Live
enabled: true
permissions: [events:publish]
trigger:
  type: manual
steps:
  - id: tell
    type: publish_event
    event: app:thing
`;
        const escalation = await api('post', '/import', 'publisher', { yaml: `${second('first')}---\n${live}` });
        expect(escalation.status).toBe(403);
        expect(escalation.body.error).toBe('permission_escalation');
        expect(escalation.body.message).toContain('events:publish');
        expect(await names()).toEqual([]);
        expect((await api('post', '/import', 'editor', { yaml: live })).status).toBe(403);
        expect(await names()).toEqual([]);
        const ok = await api('post', '/import', 'full', { yaml: live });
        expect(ok.status).toBe(200);
        expect(await flows.service.get(SYSTEM_CALLER, 'live')).toMatchObject({ enabled: true, publishedVersion: 1, hasDraftChanges: false });
        // without enabled: true the flow stays a draft even for a publisher
        await api('post', '/import', 'full', { yaml: second('quiet') });
        expect(await flows.service.get(SYSTEM_CALLER, 'quiet')).toMatchObject({ enabled: false, publishedVersion: null });
    });

    it('permissions: schema, check and export need flows:read, import flows:edit', async () => {
        const { api } = await start({ reader: ['flows:read'], editor: ['flows:read', 'flows:edit'], nobody: [] });
        const routes: Array<[string, string, object | undefined, string, string]> = [
            ['get', '/schema', undefined, 'reader', 'nobody'],
            ['post', '/yaml/check', { yaml: HELLO }, 'reader', 'nobody'],
            ['post', '/yaml', { definition: { schema: 1, nodes: [{ id: 'trigger', type: 'trigger.manual', config: {} }], edges: [] } }, 'reader', 'nobody'],
            ['post', '/import', { yaml: HELLO }, 'editor', 'reader'],
        ];
        for (const [method, path, body, ok, denied] of routes) {
            expect([path, (await api(method as never, path, denied, body)).status]).toEqual([path, 403]);
            expect([path, (await api(method as never, path, ok, body)).status]).toEqual([path, 200]);
        }
    });

    it('a body over 256 KB is 413 too_large on the YAML routes; GET /schema has an ETag that changes with the steps', async () => {
        const { api, flows, cli } = await start();
        const big = await api('post', '/yaml/check', undefined, { yaml: `name: big\n# ${'x'.repeat(300 * 1024)}\n` });
        expect(big.status).toBe(413);
        expect(big.body.error).toBe('too_large');
        const first = await api('get', '/schema');
        expect(first.status).toBe(200);
        expect(first.body.$schema).toBe('https://json-schema.org/draft/2020-12/schema');
        const etag = first.headers.etag as string;
        expect((await request(cli.app).get(`${F}/schema`).set('If-None-Match', etag)).status).toBe(304);
        flows.registry.register({ type: 'demo.shout', title: 'Shout', group: 'demo', ports: ['out'], configSchema: { type: 'object', properties: { text: { type: 'string' } } } }, 'demo');
        const changed = await request(cli.app).get(`${F}/schema`).set('If-None-Match', etag);
        expect(changed.status).toBe(200);
        expect(changed.headers.etag).not.toBe(etag);
        expect(JSON.stringify(changed.body)).toContain('demo.shout');
    });
});
