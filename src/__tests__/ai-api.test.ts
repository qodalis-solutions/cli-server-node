/** The HTTP API of the AI assistant (spec 4.6, 6.3, 6.4, 10): permissions, ownership, paging, attachments, usage, models, audit. */
import { afterEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { AiChatEvent, AiChatRequest } from '../../plugins/ai/model';
import { apiServer, stopServers, AI, V1 } from './ai-api-helpers';
import { SECRET_VALUE } from './ai-test-helpers';

afterEach(stopServers);

const END_STOP: AiChatEvent = { type: 'end', reason: 'stop' };
const END_CALLS: AiChatEvent = { type: 'end', reason: 'tool-calls' };
const text = (t: string): AiChatEvent => ({ type: 'text', delta: t });
const call = (callId: string, name: string, args: Record<string, unknown> = {}): AiChatEvent => ({ type: 'tool-call', callId, name, args });
const caps = (over: Record<string, unknown> = {}) => ({ tools: true, parallelTools: true, streaming: true, images: false, files: false, reasoning: false, structuredOutput: false, promptCaching: false, contextWindow: 100000, maxOutput: 4000, ...over });
const png = Buffer.from('not really a png').toString('base64');

describe('permissions', () => {
    it('without ai:use every route is 403', async () => {
        const s = await apiServer({ script: [] });
        const id = await s.conversation('ann');
        const routes: Array<[string, string]> = [
            ['get', '/status'], ['get', '/models'], ['get', '/conversations'], ['post', '/conversations'], ['get', `/conversations/${id}`], ['get', `/conversations/${id}/messages`],
            ['patch', `/conversations/${id}`], ['delete', `/conversations/${id}`], ['post', `/conversations/${id}/messages`], ['get', `/conversations/${id}/events`],
            ['post', `/conversations/${id}/approvals/x`], ['post', `/conversations/${id}/stop`], ['post', `/conversations/${id}/continue`], ['get', '/usage'], ['get', '/usage/all'],
        ];
        for (const [method, path] of routes) {
            const res = await (request(s.cli.app) as any)[method](`${AI}${path}`).set(s.as('cleo')).send({});
            expect([method, path, res.status]).toEqual([method, path, 403]);
        }
    });

    it('a server without sign-in serves everything to its anonymous administrator, whose conversations are its own', async () => {
        const s = await apiServer({ open: true, script: [[text('hi'), END_STOP]] });
        const made = await request(s.cli.app).post(`${AI}/conversations`).send({}).expect(201);
        await request(s.cli.app).post(`${AI}/conversations/${made.body.id}/messages`).send({ text: 'hello' }).expect(202);
        await s.untilSettled(made.body.id);
        const stored = await s.store.conversations.get(made.body.id);
        expect(stored).toMatchObject({ userId: 'anonymous', userName: 'Anonymous administrator' });
        expect((await request(s.cli.app).get(`${AI}/status`).expect(200)).body).toMatchObject({ configured: true, canAdmin: true });
    });
});

describe('a server without sign-in and without allowAnonymousAdmin', () => {
    it('the assistant\'s synthetic anonymous administrator does not get around the refusal of config:write', async () => {
        const s = await apiServer({
            open: true,
            allowAnonymousAdmin: false,
            config: { tools: ['config_*', 'server_info'] },
            script: [[call('c1', 'config_set', { provider: 'custom', section: 'general', changes: { a: 'b' } }), END_CALLS], [text('done'), END_STOP]],
        });
        const made = await request(s.cli.app).post(`${AI}/conversations`).send({ title: 'x' }).expect(201);
        await request(s.cli.app).post(`${AI}/conversations/${made.body.id}/messages`).send({ text: 'change it' }).expect(202);
        await s.untilSettled(made.body.id);
        const approval = (await request(s.cli.app).get(`${AI}/conversations/${made.body.id}`)).body.approvals[0];
        await request(s.cli.app).post(`${AI}/conversations/${made.body.id}/approvals/${approval.id}`).send({ decision: 'approve' }).expect(202);
        await s.untilSettled(made.body.id);
        const result = (await s.store.messages.all(made.body.id)).find((m) => m.role === 'tool')!.result!;
        expect(result.isError).toBe(true);
        expect(result.text).toMatch(/allowAnonymousAdmin|sign-in|anonymous/i);
    });
});

describe('a server with the users plugin that protects nothing (guard-only)', () => {
    it('every request is the anonymous administrator, a turn has no person behind it: the tools get no caller, the origin reaches the audit, the identity does not end', async () => {
        let clock = Date.parse('2026-12-30T10:00:00Z');
        const s = await apiServer({
            unprotected: true,
            allowAnonymousAdmin: false,
            now: () => new Date(clock),
            script: [[call('c1', 't_audited', { v: 'a' }), call('c2', 'config_set', { provider: 'custom', section: 'general', changes: { a: 'b' } }), END_CALLS], [text('done'), END_STOP]],
            config: { tools: ['t_*', 'config_*', 'server_info'] },
        });
        const id = await s.conversation('ann', 'Guard');
        // the signed-in person is not known to an open route: the conversation is the anonymous administrator's
        const stored = await s.store.conversations.get(id);
        expect((stored!.auth as { context: { userId: string; sessionId?: string } }).context).toMatchObject({ userId: 'anonymous' });
        expect((stored!.auth as { context: { sessionId?: string } }).context.sessionId).toBeUndefined();
        await s.say('ann', id, 'go');
        await s.untilSettled(id);
        // 30 minutes later (the stored identity of a request-less caller used to expire after 15) the person decides
        clock += 30 * 60_000;
        const pending = (await s.get('ann', `/conversations/${id}`)).body.approvals as Array<{ id: string }>;
        expect(pending).toHaveLength(2);
        for (const approval of pending) await s.send('post', 'ann', `/conversations/${id}/approvals/${approval.id}`, { decision: 'approve' }).then((r) => expect(r.status).toBe(202));
        await s.untilSettled(id);
        expect((await s.store.conversations.get(id))!.status).toBe('idle');
        expect((await s.store.messages.all(id)).some((m) => JSON.stringify(m).includes('identity_ended'))).toBe(false);
        // the tool ran with no ambient caller, but with its origin
        const audited = s.log.calls.find((c) => c.tool === 't_audited')!;
        expect(audited.hasCaller).toBe(false);
        expect(audited.toolOrigin).toEqual({ kind: 'ai', id });
        const entry = (await s.audit.getEntries()).find((e) => e.event === 't_audited')!;
        expect(entry.metadata).toMatchObject({ via: 'ai', viaId: id });
        // and a call that needs the anonymous administrator's opt-in is refused
        const refused = (await s.store.messages.all(id)).filter((m) => m.role === 'tool').map((m) => m.result!).find((r) => r.callId === 'c2')!;
        expect(refused.isError).toBe(true);
        expect(refused.text).toMatch(/allowAnonymousAdmin|sign-in|anonymous/i);
    });
});

describe('a protected server', () => {
    it('an unauthenticated request is refused, and a person without ai:use too', async () => {
        const s = await apiServer();
        await request(s.cli.app).post(`${AI}/conversations`).send({}).expect(401);
        await request(s.cli.app).get(`${AI}/conversations`).expect(401);
        await s.send('post', 'cleo', '/conversations', {}).then((r) => expect(r.status).toBe(403));
    });
});

describe('GET /status', () => {
    it('shows no provider type, model id, URL or key without ai:admin; with it the provider type, model and small model', async () => {
        const s = await apiServer({ config: { smallModel: 'tiny-model' } });
        const plain = await s.get('ann', '/status').expect(200);
        expect(plain.body).toMatchObject({ configured: true, shell: false, canAdmin: false, budget: { usedToday: 0, dailyLimit: 2000000 } });
        expect(plain.body.assistant.capabilities).toMatchObject({ tools: true });
        const flat = plain.text;
        for (const secret of ['test-model', 'tiny-model', '"test"', 'ai-test', 'providerType', 'main']) expect(flat).not.toContain(secret);
        const admin = await s.get('bob', '/status').expect(200);
        expect(admin.body).toMatchObject({ canAdmin: true, providerType: 'test', model: 'test-model', smallModel: 'tiny-model' });
    });

    it('not configured: configured false and nothing else about the model', async () => {
        const s = await apiServer({ noProvider: true });
        const res = await s.get('ann', '/status').expect(200);
        expect(res.body.configured).toBe(false);
        expect(res.body.assistant).toBeUndefined();
        expect(res.text).not.toContain('test-model');
    });
});

describe('GET /models', () => {
    it('needs ai:admin and lists each model with its capabilities and where it was listed, paged', async () => {
        const s = await apiServer({ config: { models: [{ id: 'manual-one', capabilities: caps(), listed: 'manual' }] } });
        await s.get('ann', '/models').expect(403);
        const res = await s.get('bob', '/models').expect(200);
        expect(res.body.total).toBe(2);
        expect(res.body.items.map((m: { id: string }) => m.id).sort()).toEqual(['manual-one', 'test-model']);
        expect(res.body.items.find((m: { id: string }) => m.id === 'manual-one')).toMatchObject({ listed: 'manual', capabilities: { tools: true } });
        expect((await s.get('bob', '/models?size=1')).body.items).toHaveLength(1);
        await s.get('bob', '/models?size=101').expect(400);
    });
});

describe('conversations: ownership, paging, titles, deletion', () => {
    it("another person's conversation is 404 on every route; ai:audit reads it but cannot write", async () => {
        const s = await apiServer({ script: [[text('hello'), END_STOP]] });
        const id = await s.conversation('ann', 'Mine');
        await s.say('ann', id, 'hi');
        const reads = ['', '/messages', '/events?after=0'];
        for (const r of reads) await s.get('dan', `/conversations/${id}${r}`).expect(404);
        const writes: Array<['post' | 'patch' | 'delete', string, unknown?]> = [
            ['patch', '', { title: 'x' }], ['delete', ''], ['post', '/messages', { text: 'hi' }], ['post', '/approvals/a1', { decision: 'approve' }], ['post', '/stop'], ['post', '/continue'],
        ];
        for (const [method, path, body] of writes) expect([method, path, (await s.send(method, 'dan', `/conversations/${id}${path}`, body ?? {})).status]).toEqual([method, path, 404]);
        // an unknown id looks the same
        await s.get('ann', '/conversations/nope').expect(404);
        // with ai:audit the reads work, the writes do not
        expect((await s.get('bob', `/conversations/${id}`).expect(200)).body.title).toBe('Mine');
        expect((await s.get('bob', `/conversations/${id}/messages`).expect(200)).body.total).toBe(2);
        for (const [method, path, body] of writes) expect([method, path, (await s.send(method, 'bob', `/conversations/${id}${path}`, body ?? {})).status]).toEqual([method, path, 404]);
        expect((await s.store.conversations.get(id))?.title).toBe('Mine');
    });

    it('lists the caller\'s conversations newest first with q on the title; user=<id> needs ai:audit', async () => {
        const s = await apiServer();
        for (const title of ['alpha', 'beta', 'alphabet']) {
            await s.conversation('ann', title);
            // different milliseconds: the order is by creation time
            await new Promise((r) => setTimeout(r, 5));
        }
        await s.conversation('dan', 'dan-one');
        const all = await s.get('ann', '/conversations').expect(200);
        expect(all.body.total).toBe(3);
        expect(all.body.items.map((c: { title: string }) => c.title)).toEqual(['alphabet', 'beta', 'alpha']);
        expect((await s.get('ann', '/conversations?q=ALPHA')).body.total).toBe(2);
        const annId = (await s.get('ann', '/conversations')).body.items[0].userId;
        await s.get('ann', `/conversations?user=${annId}`).expect(200);
        const danId = (await s.get('dan', '/conversations')).body.items[0].userId;
        await s.get('ann', `/conversations?user=${danId}`).expect(403);
        const audited = await s.get('bob', `/conversations?user=${danId}`).expect(200);
        expect(audited.body.items.map((c: { title: string }) => c.title)).toEqual(['dan-one']);
    });

    it('lists reject size 0 and 101 with 400 and answer { items, total }', async () => {
        const s = await apiServer();
        const id = await s.conversation('ann');
        for (const path of ['/conversations', `/conversations/${id}/messages`, '/usage', '/usage/all']) {
            const who = path === '/usage/all' ? 'bob' : 'ann';
            for (const size of [0, 101]) expect([path, size, (await s.get(who, `${path}?size=${size}`)).status]).toEqual([path, size, 400]);
            const ok = await s.get(who, `${path}?page=1&size=5`).expect(200);
            expect(ok.body).toMatchObject({ items: expect.any(Array), total: expect.any(Number) });
        }
    });

    it('PATCH sets the title; an empty one is 400', async () => {
        const s = await apiServer();
        const id = await s.conversation('ann', 'Old');
        const res = await s.send('patch', 'ann', `/conversations/${id}`, { title: '  New title ' }).expect(200);
        expect(res.body.title).toBe('New title');
        await s.send('patch', 'ann', `/conversations/${id}`, { title: '   ' }).expect(400);
        await s.send('patch', 'ann', `/conversations/${id}`, {}).expect(400);
    });

    it('DELETE while a turn runs is 409 turn_running; afterwards it is 204 and audited', async () => {
        const s = await apiServer({ script: [[call('c1', 't_slow'), END_CALLS], [text('done'), END_STOP]] });
        const id = await s.conversation('ann');
        await s.send('post', 'ann', `/conversations/${id}/messages`, { text: 'go' }).expect(202);
        await s.log.slowStarted;
        const busy = await s.send('delete', 'ann', `/conversations/${id}`);
        expect(busy.status).toBe(409);
        expect(busy.body.error).toBe('turn_running');
        await s.send('post', 'ann', `/conversations/${id}/stop`).expect(202);
        await s.untilSettled(id);
        await s.send('delete', 'ann', `/conversations/${id}`).expect(204);
        await s.get('ann', `/conversations/${id}`).expect(404);
        const entry = (await s.audit.getEntries()).find((e) => e.event === 'ai.conversation.deleted');
        expect(entry).toBeDefined();
        expect(JSON.stringify(entry)).toContain(id);
        expect(JSON.stringify(entry)).not.toContain('"auth"');
    });

    it('a pending approval of a conversation carries canGrant and the same keys as the stream\'s approval event', async () => {
        const s = await apiServer({ config: { shell: true, tools: ['t_*', 'shell_*'] }, script: [[call('c1', 't_change', { v: '1' }), call('c2', 't_delete', { id: 'x' }), call('c3', 'shell_run', { command: 'ls' }), END_CALLS]] });
        const id = await s.conversation('ann');
        await s.say('ann', id, 'do things');
        const approvals = (await s.get('ann', `/conversations/${id}`).expect(200)).body.approvals as Array<Record<string, unknown>>;
        const byTool = (t: string) => approvals.find((a) => a.tool === t)!;
        expect(byTool('t_change').canGrant).toBe(true);
        expect(byTool('t_delete').canGrant).toBe(false);
        expect(byTool('shell_run').canGrant).toBe(false);
        const events = (await s.store.events.after(id, 0, 100)).filter((e) => e.type === 'approval');
        expect(events).toHaveLength(3);
        for (const e of events) {
            const view = approvals.find((a) => a.id === (e.data as { id: string }).id)!;
            expect(Object.keys(view).sort()).toEqual(Object.keys(e.data as object).sort());
            expect(view.canGrant).toBe((e.data as { canGrant: boolean }).canGrant);
        }
    });

    it('answers a conversation with its pending approvals, and never the stored identity or the owner internals', async () => {
        const s = await apiServer({ script: [[call('c1', 't_change', { v: '1' }), END_CALLS]] });
        const id = await s.conversation('ann');
        await s.say('ann', id, 'change it');
        const res = await s.get('ann', `/conversations/${id}`).expect(200);
        expect(res.body).toMatchObject({ id, status: 'waiting_approval', approvals: [{ tool: 't_change', status: 'pending' }] });
        const stored = await s.store.conversations.get(id);
        expect(Object.keys(stored!.auth).length).toBeGreaterThan(0);
        const createdNew = await s.send('post', 'ann', '/conversations', {});
        for (const body of [res.text, createdNew.text, (await s.get('ann', '/conversations')).text, (await s.send('patch', 'ann', `/conversations/${id}`, { title: 't' })).text, (await s.get('ann', `/conversations/${id}/messages`)).text]) {
            expect(body).not.toContain('"auth"');
            expect(body).not.toContain('providerType');
            expect(body).not.toContain('test-model');
        }
        // with ai:admin the provider type and model are there
        expect((await s.get('bob', `/conversations/${id}`)).body).toMatchObject({ providerType: 'test', model: 'test-model' });
        for (const body of [(await s.get('bob', `/conversations/${id}`)).text]) {
            expect(body).not.toContain('"auth"');
            expect(body).not.toContain('"permissions"');
            expect(body).not.toContain('ownerId');
            expect(body).not.toContain('leaseUntil');
        }
        const created = await s.send('post', 'ann', '/conversations', {}).expect(201);
        expect(created.text).not.toContain('"auth"');
    });
});

describe('messages: attachments and context', () => {
    it('refuses five attachments, an oversize one, an unknown kind, and a context over 2 KiB', async () => {
        const s = await apiServer({ config: { models: [{ id: 'test-model', capabilities: caps({ images: true, files: true }), listed: 'manual' }] } });
        const id = await s.conversation('ann');
        const img = { kind: 'image', name: 'a.png', mediaType: 'image/png', data: png };
        const five = await s.send('post', 'ann', `/conversations/${id}/messages`, { text: 'x', attachments: [img, img, img, img, img] });
        expect(five.status).toBe(400);
        const big = await s.send('post', 'ann', `/conversations/${id}/messages`, { text: 'x', attachments: [{ ...img, data: Buffer.alloc(5 * 1024 * 1024 + 1).toString('base64') }] });
        expect(big.status).toBe(400);
        expect(big.body.error).toBe('attachment_refused');
        const exe = await s.send('post', 'ann', `/conversations/${id}/messages`, { text: 'x', attachments: [{ kind: 'file', name: 'a.exe', mediaType: 'application/x-msdownload', data: png }] });
        expect(exe.body.error).toBe('attachment_refused');
        const svg = await s.send('post', 'ann', `/conversations/${id}/messages`, { text: 'x', attachments: [{ ...img, mediaType: 'image/svg+xml' }] });
        expect(svg.body.error).toBe('attachment_refused');
        const ctx = await s.send('post', 'ann', `/conversations/${id}/messages`, { text: 'x', context: { route: '/' + 'a'.repeat(2100) } });
        expect(ctx.status).toBe(400);
        expect((await s.store.messages.all(id)).length).toBe(0);
    });

    it('the exact limit passes: four attachments of 5 MiB', async () => {
        const s = await apiServer({ script: [[text('seen'), END_STOP]], config: { models: [{ id: 'test-model', capabilities: caps({ images: true }), listed: 'manual' }] } });
        const id = await s.conversation('ann');
        const data = Buffer.alloc(5 * 1024 * 1024, 1).toString('base64');
        const img = { kind: 'image', name: 'a.png', mediaType: 'image/png', data };
        await s.say('ann', id, 'look', { attachments: [img, img, img, img] }).then((r) => expect(r.status).toBe(202));
    });

    it('an image for a model without images is 400 capability_missing naming images; a pdf for one without files likewise', async () => {
        const s = await apiServer({ config: { models: [{ id: 'test-model', capabilities: caps(), listed: 'manual' }] } });
        const id = await s.conversation('ann');
        const res = await s.send('post', 'ann', `/conversations/${id}/messages`, { text: 'x', attachments: [{ kind: 'image', name: 'a.png', mediaType: 'image/png', data: png }] });
        expect(res.status).toBe(400);
        expect(res.body).toMatchObject({ error: 'capability_missing', capability: 'images' });
        const pdf = await s.send('post', 'ann', `/conversations/${id}/messages`, { text: 'x', attachments: [{ kind: 'file', name: 'a.pdf', mediaType: 'application/pdf', data: png }] });
        expect(pdf.body).toMatchObject({ error: 'capability_missing', capability: 'files' });
    });

    it('a text file for a model without files reaches the provider as a text part; with files it stays a file part', async () => {
        const without = await apiServer({ script: [[text('ok'), END_STOP]], config: { models: [{ id: 'test-model', capabilities: caps(), listed: 'manual' }] } });
        const id = await without.conversation('ann');
        const data = Buffer.from('line one\nline two').toString('base64');
        await without.say('ann', id, 'read this', { attachments: [{ kind: 'file', name: 'notes.txt', mediaType: 'text/plain', data }] }).then((r) => expect(r.status).toBe(202));
        const sent = (without.provider.requests[0] as AiChatRequest).messages[0] as { parts: Array<{ kind: string; text?: string }> };
        expect(sent.parts.map((p) => p.kind)).toEqual(['text', 'text']);
        expect(sent.parts[1].text).toContain('line one\nline two');
        expect(sent.parts[1].text).toContain('notes.txt');
        await stopServers();
        const withFiles = await apiServer({ script: [[text('ok'), END_STOP]], config: { models: [{ id: 'test-model', capabilities: caps({ files: true }), listed: 'manual' }] } });
        const id2 = await withFiles.conversation('ann');
        await withFiles.say('ann', id2, 'read this', { attachments: [{ kind: 'file', name: 'notes.txt', mediaType: 'text/plain', data }] });
        const parts = ((withFiles.provider.requests[0] as AiChatRequest).messages[0] as { parts: Array<{ kind: string }> }).parts;
        expect(parts.map((p) => p.kind)).toEqual(['text', 'file']);
    });

    it('the message answers 202 { turnId, seq } and the page context reaches the instructions of that turn', async () => {
        const s = await apiServer({ script: [[text('ok'), END_STOP]] });
        const id = await s.conversation('ann');
        const res = await s.send('post', 'ann', `/conversations/${id}/messages`, { text: 'hi', context: { route: '/flows/f1', page: { plugin: 'flows', kind: 'flow', id: 'f1', title: 'Nightly' } } });
        expect(res.status).toBe(202);
        expect(res.body).toMatchObject({ turnId: expect.any(String), seq: expect.any(Number) });
        await s.untilSettled(id);
        expect((s.provider.requests[0] as AiChatRequest).system).toContain('Nightly');
    });
});

describe('approvals over the API', () => {
    it('approve runs the call; the audit has ai.approval.approved and ai.approval.denied, and the tool\'s own entry says via ai with the conversation id', async () => {
        const s = await apiServer({
            script: [[call('c1', 't_audited', { v: 'a' }), call('c2', 't_change', { v: 'b' }), END_CALLS], [text('done'), END_STOP]],
        });
        const id = await s.conversation('ann');
        await s.say('ann', id, 'do both');
        const approvals = (await s.get('ann', `/conversations/${id}`)).body.approvals as Array<{ id: string; tool: string }>;
        expect(approvals.map((a) => a.tool).sort()).toEqual(['t_audited', 't_change']);
        const a1 = approvals.find((a) => a.tool === 't_audited')!;
        const a2 = approvals.find((a) => a.tool === 't_change')!;
        await s.send('post', 'ann', `/conversations/${id}/approvals/${a2.id}`, { decision: 'deny', reason: 'no' }).expect(202);
        await s.send('post', 'ann', `/conversations/${id}/approvals/${a1.id}`, { decision: 'approve' }).expect(202);
        await s.untilSettled(id);
        await new Promise((r) => setTimeout(r, 50));
        const entries = await s.audit.getEntries();
        expect(entries.map((e) => e.event)).toEqual(expect.arrayContaining(['ai.approval.approved', 'ai.approval.denied']));
        const own = entries.find((e) => e.event === 't_audited')!;
        expect(own.metadata).toMatchObject({ via: 'ai', viaId: id });
        const approved = entries.find((e) => e.event === 'ai.approval.approved')!;
        expect(JSON.stringify(approved)).toContain('t_audited');
        expect(JSON.stringify(approved)).not.toContain(SECRET_VALUE);
    });

    it('a bad body is 400 and a decision on a missing approval 404', async () => {
        const s = await apiServer({ script: [[call('c1', 't_change', { v: '1' }), END_CALLS]] });
        const id = await s.conversation('ann');
        await s.say('ann', id, 'x');
        const approval = (await s.get('ann', `/conversations/${id}`)).body.approvals[0];
        await s.send('post', 'ann', `/conversations/${id}/approvals/${approval.id}`, { decision: 'maybe' }).expect(400);
        await s.send('post', 'ann', `/conversations/${id}/approvals/${approval.id}`, { decision: 'approve', scope: 'forever' }).expect(400);
        await s.send('post', 'ann', `/conversations/${id}/approvals/missing`, { decision: 'approve' }).expect(404);
    });
});

describe('usage', () => {
    it('GET /usage returns the caller\'s rows by day and model; /usage/all needs ai:audit and shows everyone by person with totals by model and by day', async () => {
        const s = await apiServer({
            script: [
                [text('a'), { type: 'usage', input: 100, output: 20 }, END_STOP],
                [text('b'), { type: 'usage', input: 7, output: 3 }, END_STOP],
                [text('c'), { type: 'usage', input: 1, output: 1 }, END_STOP],
            ],
        });
        // titled already, so that no model call is made for a title
        await s.say('ann', await s.conversation('ann', 'Ann'), 'one');
        await s.say('dan', await s.conversation('dan', 'Dan'), 'two');
        await s.say('bob', await s.conversation('bob', 'Bob'), 'three');
        const mine = await s.get('ann', '/usage').expect(200);
        expect(mine.body.total).toBe(1);
        expect(mine.body.items[0]).toMatchObject({ input: 100, output: 20, billable: 120 });
        expect(mine.body.items[0].day).toMatch(/^\d{4}-\d{2}-\d{2}$/);
        await s.get('ann', '/usage/all').expect(403);
        const all = await s.get('bob', '/usage/all').expect(200);
        expect(all.body.total).toBe(3);
        expect(all.body.items.map((r: { billable: number }) => r.billable)).toEqual([120, 10, 2]);
        expect(all.body.byModel).toEqual([expect.objectContaining({ model: 'test-model', input: 108, output: 24, billable: 132 })]);
        expect(all.body.byDay).toHaveLength(1);
        expect(all.body.byDay[0]).toMatchObject({ billable: 132 });
        // without ai:admin no model id anywhere: the rows are merged per day
        const modelFree = [mine.text, (await s.get('eve', '/usage/all')).text, (await s.get('eve', '/usage')).text];
        // ann has no usage under the name eve, so also read ann's own and the audit view after both people used the model
        modelFree.push((await s.get('ann', '/usage')).text);
        for (const body of modelFree) {
            expect(body).not.toContain('test-model');
            expect(body).not.toContain('"model"');
        }
        const annRows = (await s.get('ann', '/usage')).body;
        expect(annRows.items).toHaveLength(1);
        expect(annRows.items[0]).toMatchObject({ input: 100, output: 20, billable: 120 });
        const auditor = (await s.get('eve', '/usage/all')).body;
        expect(auditor.byDay[0]).toMatchObject({ billable: 132 });
        expect(auditor.byModel).toBeUndefined();
        // with ai:admin: by day and model
        expect((await s.get('bob', '/usage')).body.items[0]).toMatchObject({ model: 'test-model', billable: 2 });
        const ranged = await s.get('ann', '/usage?from=2001-01-01&to=2001-01-02').expect(200);
        expect(ranged.body.total).toBe(0);
        await s.get('ann', '/usage?from=yesterday').expect(400);
    });

    it('/usage/all names each person (the name of the latest conversation) and every sum has a cost: null when no row has one', async () => {
        const s = await apiServer({
            script: [
                [text('a'), { type: 'usage', input: 100, output: 20 }, END_STOP],
                [text('b'), { type: 'usage', input: 7, output: 3 }, END_STOP],
            ],
        });
        await s.say('ann', await s.conversation('ann', 'Ann'), 'one');
        await s.say('dan', await s.conversation('dan', 'Dan'), 'two');
        const before = (await s.get('bob', '/usage/all').expect(200)).body;
        expect(before.items.map((r: { userId: string; userName?: string }) => r.userName)).toEqual(expect.arrayContaining([expect.any(String)]));
        expect(before.items.every((r: { cost: number | null }) => r.cost === null)).toBe(true);
        expect(before.byDay[0].cost).toBeNull();
        expect(before.byModel[0].cost).toBeNull();
        expect((await s.get('ann', '/usage')).body.items[0].cost).toBeNull();
        const at = new Date().toISOString();
        const row = { userId: 'ghost', purpose: 'assistant', providerType: 'test', model: 'test-model', input: 1, output: 1, cacheRead: 0, cacheWrite: 0, at };
        await s.store.usage.add({ ...row, cost: 0.25 });
        await s.store.usage.add({ ...row, cost: 0.5 });
        const after = (await s.get('bob', '/usage/all').expect(200)).body;
        const ghost = after.items.find((r: { userId: string }) => r.userId === 'ghost');
        expect(ghost.cost).toBeCloseTo(0.75);
        expect('userName' in ghost).toBe(false);
        expect(after.items.find((r: { userId: string }) => r.userId !== 'ghost').cost).toBeNull();
        expect(after.byDay[0].cost).toBeCloseTo(0.75);
        expect(after.byModel[0].cost).toBeCloseTo(0.75);
    });
});

describe('accounts', () => {
    it('deleting an account deletes its conversations; its usage rows stay', async () => {
        const s = await apiServer({ script: [[text('a'), { type: 'usage', input: 5, output: 5 }, END_STOP]] });
        const id = await s.conversation('dan', 'Dan');
        await s.say('dan', id, 'hi');
        const users = (await request(s.cli.app).get(`${V1}/users?page=1&size=100`).set(s.as('root'))).body.items as Array<{ id: string; name: string }>;
        const dan = users.find((u) => u.name === 'dan')!;
        expect((await s.store.conversations.list(dan.id, { page: 1, size: 10, skip: 0 })).total).toBe(1);
        await request(s.cli.app).delete(`${V1}/users/${dan.id}`).set(s.as('root')).expect((r) => expect([200, 204]).toContain(r.status));
        for (let i = 0; i < 100 && (await s.store.conversations.get(id)); i++) await new Promise((r) => setTimeout(r, 20));
        expect(await s.store.conversations.get(id)).toBeUndefined();
        expect(await s.store.usage.sumBillable(dan.id, '2000-01-01', '2100-01-01')).toBe(10);
    });
});

describe('what the model and the events never carry', () => {
    it('no response contains the provider connection details of a person without ai:admin', async () => {
        const s = await apiServer({ script: [[call('c1', 't_secret'), END_CALLS], [text('ok'), END_STOP]] });
        const id = await s.conversation('ann');
        await s.say('ann', id, 'x');
        const bodies = [(await s.get('ann', '/status')).text, (await s.get('ann', `/conversations/${id}`)).text, (await s.get('ann', `/conversations/${id}/messages`)).text];
        for (const body of bodies) {
            expect(body).not.toContain(SECRET_VALUE);
            expect(body).not.toContain('test-model');
        }
    });
});
