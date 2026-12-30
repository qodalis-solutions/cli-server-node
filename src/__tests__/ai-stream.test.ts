/** The event stream of a conversation (spec 4.6): server-sent events with the sequence as id, reconnection with `after`, comments, the turn without a client. */
import { afterEach, describe, expect, it } from 'vitest';
import type { AiChatEvent } from '../../plugins/ai/model';
import { apiServer, openStream, stopServers } from './ai-api-helpers';

afterEach(stopServers);

const END_STOP: AiChatEvent = { type: 'end', reason: 'stop' };
const END_CALLS: AiChatEvent = { type: 'end', reason: 'tool-calls' };
const text = (t: string): AiChatEvent => ({ type: 'text', delta: t });
const call = (callId: string, name: string, args: Record<string, unknown> = {}): AiChatEvent => ({ type: 'tool-call', callId, name, args });

describe('the event stream', () => {
    it('writes each event with event: the type, id: the seq and data: JSON', async () => {
        const s = await apiServer({ script: [[text('Hel'), text('lo'), END_STOP]], sse: { pollMs: 20, commentMs: 5000 } });
        const base = await s.listen();
        const id = await s.conversation('ann');
        await s.say('ann', id, 'hi');
        const stream = await openStream(`${base}/conversations/${id}/events?after=0`, s.as('ann'));
        expect(stream.status).toBe(200);
        expect(stream.contentType).toContain('text/event-stream');
        const seen: Array<{ event?: string; id?: string; data?: any }> = [];
        for (let e = await stream.event(); e; e = await stream.event()) {
            seen.push(e);
            if (e.event === 'done') break;
        }
        await stream.close();
        expect(seen.map((e) => e.event)).toEqual(['turn', 'text', 'text', 'done']);
        const stored = await s.store.events.after(id, 0, 100);
        expect(seen.map((e) => Number(e.id))).toEqual(stored.map((e) => e.seq));
        expect(seen[1].data).toMatchObject({ delta: 'Hel' });
        expect(seen[3].data).toEqual({ status: 'completed' });
    });

    it('Review Focus 4: a client that reads three events, leaves and comes back with after=3 gets exactly the later ones, once', async () => {
        const s = await apiServer({ script: [[text('a'), text('b'), text('c'), text('d'), END_STOP]], sse: { pollMs: 20, commentMs: 5000 } });
        const base = await s.listen();
        const id = await s.conversation('ann');
        await s.say('ann', id, 'hi');
        const first = await openStream(`${base}/conversations/${id}/events`, s.as('ann'));
        const got: number[] = [];
        for (let i = 0; i < 3; i++) got.push(Number((await first.event())!.id));
        await first.close();
        expect(got).toEqual([1, 2, 3]);
        const second = await openStream(`${base}/conversations/${id}/events?after=3`, s.as('ann'));
        const later: Array<{ event?: string; id?: string }> = [];
        for (let e = await second.event(); e; e = await second.event()) {
            later.push(e);
            if (e.event === 'done') break;
        }
        await second.close();
        const all = await s.store.events.after(id, 0, 100);
        expect(later.map((e) => Number(e.id))).toEqual(all.filter((e) => e.seq > 3).map((e) => e.seq));
        expect(new Set(later.map((e) => e.id)).size).toBe(later.length);
        // Last-Event-ID does the same for a browser's own reconnect
        const third = await openStream(`${base}/conversations/${id}/events`, { ...s.as('ann'), 'Last-Event-ID': '3' });
        expect(Number((await third.event())!.id)).toBe(4);
        await third.close();
    });

    it('after beyond the last seq waits, then gets the next event once it is written', async () => {
        const s = await apiServer({ sse: { pollMs: 20, commentMs: 5000 } });
        const base = await s.listen();
        const id = await s.conversation('ann');
        const stream = await openStream(`${base}/conversations/${id}/events?after=2`, s.as('ann'));
        const waiting = stream.event(5000);
        await s.store.events.append(id, 'turn', { turnId: 't' });
        await s.store.events.append(id, 'text', { messageId: 'm', delta: 'a' });
        await new Promise((r) => setTimeout(r, 100));
        await s.store.events.append(id, 'text', { messageId: 'm', delta: 'b' });
        const next = await waiting;
        expect(Number(next!.id)).toBe(3);
        expect(next!.data).toMatchObject({ delta: 'b' });
        await stream.close();
    });

    it('sends a comment line when nothing happens', async () => {
        const s = await apiServer({ sse: { commentMs: 30, pollMs: 20 } });
        const base = await s.listen();
        const id = await s.conversation('ann');
        const stream = await openStream(`${base}/conversations/${id}/events`, s.as('ann'));
        const item = await stream.next(2000);
        expect(item).toBeDefined();
        expect(item!.comment).toBeDefined();
        expect(item!.event).toBeUndefined();
        await stream.close();
    });

    it('another person is refused (404), an auditor may read, and a bad after is 400', async () => {
        const s = await apiServer({ sse: { pollMs: 20, commentMs: 5000 } });
        const base = await s.listen();
        const id = await s.conversation('ann');
        expect((await fetch(`${base}/conversations/${id}/events`, { headers: s.as('dan') })).status).toBe(404);
        expect((await fetch(`${base}/conversations/${id}/events?after=-1`, { headers: s.as('ann') })).status).toBe(400);
        expect((await fetch(`${base}/conversations/${id}/events?after=x`, { headers: s.as('ann') })).status).toBe(400);
        const audit = await openStream(`${base}/conversations/${id}/events`, s.as('bob'));
        expect(audit.status).toBe(200);
        await audit.close();
    });

    it('the turn completes with no client connected', async () => {
        const s = await apiServer({ script: [[text('quiet'), END_STOP]], sse: { pollMs: 20, commentMs: 5000 } });
        const id = await s.conversation('ann');
        await s.send('post', 'ann', `/conversations/${id}/messages`, { text: 'hi' }).expect(202);
        await s.untilSettled(id);
        expect((await s.store.conversations.get(id))?.status).toBe('idle');
        const events = await s.store.events.after(id, 0, 100);
        expect(events.map((e) => e.type)).toEqual(['turn', 'text', 'done']);
        // a client that arrives later reads all of it
        const base = await s.listen();
        const stream = await openStream(`${base}/conversations/${id}/events`, s.as('ann'));
        const seen: string[] = [];
        for (let e = await stream.event(); e; e = await stream.event()) {
            seen.push(e.event!);
            if (e.event === 'done') break;
        }
        await stream.close();
        expect(seen).toEqual(['turn', 'text', 'done']);
    });

    it('a message during a turn is 409 turn_running; the second decision on one approval is 409 approval_stale', async () => {
        const s = await apiServer({ script: [[call('c1', 't_slow'), END_CALLS], [call('c2', 't_change', { v: '1' }), END_CALLS], [text('ok'), END_STOP]] });
        const id = await s.conversation('ann');
        await s.send('post', 'ann', `/conversations/${id}/messages`, { text: 'go' }).expect(202);
        await s.log.slowStarted;
        const busy = await s.send('post', 'ann', `/conversations/${id}/messages`, { text: 'again' });
        expect(busy.status).toBe(409);
        expect(busy.body.error).toBe('turn_running');
        await s.send('post', 'ann', `/conversations/${id}/stop`).expect(202);
        await s.untilSettled(id);
        // a fresh turn that waits for an approval
        await s.say('ann', id, 'change');
        const approval = (await s.get('ann', `/conversations/${id}`)).body.approvals[0];
        await s.send('post', 'ann', `/conversations/${id}/approvals/${approval.id}`, { decision: 'approve' }).expect(202);
        const again = await s.send('post', 'ann', `/conversations/${id}/approvals/${approval.id}`, { decision: 'approve' });
        expect(again.status).toBe(409);
        expect(again.body.error).toBe('approval_stale');
        await s.untilSettled(id);
    });

    it('lists the events the API contract names, including restarting, approval-decided expired and done interrupted, as the stream carries them', async () => {
        const s = await apiServer({ sse: { pollMs: 20, commentMs: 5000 } });
        const base = await s.listen();
        const id = await s.conversation('ann');
        await s.store.events.append(id, 'restarting', {});
        await s.store.events.append(id, 'approval-decided', { approvalId: 'a', status: 'expired' });
        await s.store.events.append(id, 'done', { status: 'error', code: 'interrupted' });
        const stream = await openStream(`${base}/conversations/${id}/events`, s.as('ann'));
        const seen = [await stream.event(), await stream.event(), await stream.event()];
        await stream.close();
        expect(seen.map((e) => e!.event)).toEqual(['restarting', 'approval-decided', 'done']);
        expect(seen[1]!.data).toEqual({ approvalId: 'a', status: 'expired' });
        expect(seen[2]!.data).toMatchObject({ code: 'interrupted' });
    });
});
