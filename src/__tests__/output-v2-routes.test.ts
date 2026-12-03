/**
 * Output v2 over HTTP: negotiation (`outputVersion`, `interactive`), capabilities, `/execute` collecting,
 * `/execute/stream` with `event: prompt` and `POST /execute/stream/answer`, and `demo output`, whose streams must
 * stay equal to `demo/output-v2.expected.jsonl` and `demo/output-v1.expected.jsonl` (the Python and .NET servers
 * compare theirs with the same files). `UPDATE_OUTPUT_EXPECTED=1 npx vitest run output-v2-routes` rewrites them.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import * as http from 'http';
import { readFileSync, writeFileSync } from 'fs';
import path from 'path';
import type { AddressInfo } from 'net';
import { createCliServer } from '../create-cli-server';
import { CliCommandProcessor, CliProcessCommand, ICliOutput } from '@qodalis/cli-server-abstractions';
import { CliDemoCommandProcessor } from '../../demo/src/processors/cli-demo-command-processor';

const DEMO_DIR = path.resolve(__dirname, '../../demo');
const EXPECTED_V2 = path.join(DEMO_DIR, 'output-v2.expected.jsonl');
const EXPECTED_V1 = path.join(DEMO_DIR, 'output-v1.expected.jsonl');

function parseSse(text: string): Array<{ event: string; data: any }> {
    return text
        .split('\n\n')
        .filter((b) => b.trim())
        .map((block) => {
            let event = 'message';
            let data = '';
            for (const line of block.split('\n')) {
                if (line.startsWith('event: ')) event = line.slice(7);
                else if (line.startsWith('data: ')) data = line.slice(6);
            }
            return { event, data: data ? JSON.parse(data) : null };
        });
}

/** The `data:` lines of the output events, as sent (byte for byte). */
function outputLines(text: string): string[] {
    return text
        .split('\n\n')
        .filter((b) => b.startsWith('event: output\n'))
        .map((b) => b.split('\n').find((l) => l.startsWith('data: '))!.slice(6));
}

const demoCommand = (extra: Record<string, unknown> = {}, args: Record<string, unknown> = {}) => ({
    command: 'demo',
    chainCommands: ['output'],
    rawCommand: 'demo output',
    args,
    ...extra,
});

class AskProcessor extends CliCommandProcessor {
    command = 'ask';
    description = 'Asks every kind of prompt';

    async handleOutputAsync(_command: CliProcessCommand, out: ICliOutput): Promise<number> {
        const sure = await out.confirm('Sure?');
        const env = await out.select('Where?', [{ label: 'Staging', value: 'stg' }, 'prod']);
        const many = await out.multiSelect('Which?', ['a', 'b']);
        const name = await out.input('Name?', { placeholder: 'name' });
        const secret = await out.password('Secret?');
        out.json({ sure, env, many, name, secret: secret ? secret.length : null });
        return sure ? 0 : 3;
    }
}

class LimitProcessor extends CliCommandProcessor {
    command = 'many';
    description = 'A typed table of 5 rows with ids';

    async handleOutputAsync(_command: CliProcessCommand, out: ICliOutput): Promise<void> {
        out.text('first', 'info');
        out.update('x', { type: 'text', value: 'one' });
        out.update('x', { type: 'text', value: 'two' });
        out.table(
            [1, 2, 3, 4, 5].map((n) => ({ n, size: n * 1024 })),
            [
                { key: 'n', title: 'N', type: 'number' },
                { key: 'size', title: 'Size', type: 'bytes' },
            ],
            { rowCommand: (row) => `show ${row.n}` },
        );
    }
}

describe('output v2 routes', () => {
    let httpServer: http.Server;
    let base: string;
    let app: any;

    beforeAll(async () => {
        const server = createCliServer({
            maxTableRows: 3,
            promptTimeoutSeconds: 2,
            configure: (builder) => {
                builder.addProcessor(new CliDemoCommandProcessor());
                builder.addProcessor(new AskProcessor());
                builder.addProcessor(new LimitProcessor());
            },
        });
        app = server.app;
        httpServer = http.createServer(app);
        await new Promise<void>((r) => httpServer.listen(0, '127.0.0.1', r));
        base = `http://127.0.0.1:${(httpServer.address() as AddressInfo).port}/api/v1/qcli`;
    });

    afterAll(async () => {
        await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    });

    it('capabilities: outputVersion 2 and prompts', async () => {
        const res = await request(app).get('/api/v1/qcli/capabilities').expect(200);
        expect(res.body.outputVersion).toBe(2);
        expect(res.body.prompts).toBe(true);
    });

    describe('demo output', () => {
        for (const [version, file] of [
            [2, EXPECTED_V2],
            [1, EXPECTED_V1],
        ] as const) {
            it(`stream for a v${version} request equals ${path.basename(file)}`, async () => {
                const res = await request(app)
                    .post('/api/v1/qcli/execute/stream')
                    .send(demoCommand(version === 2 ? { outputVersion: 2 } : {}))
                    .buffer(true)
                    .parse((r, cb) => {
                        let data = '';
                        r.on('data', (c: Buffer) => (data += c.toString()));
                        r.on('end', () => cb(null, data));
                    })
                    .expect(200);
                const lines = outputLines(res.body as string);
                expect(parseSse(res.body as string).at(-1)).toEqual({ event: 'done', data: { exitCode: 0 } });
                const text = `${lines.join('\n')}\n`;
                if (process.env.UPDATE_OUTPUT_EXPECTED) writeFileSync(file, text);
                expect(text).toBe(readFileSync(file, 'utf8'));
            });
        }

        it('/execute (v2) holds the last version of each id', async () => {
            const res = await request(app).post('/api/v1/qcli/execute').send(demoCommand({ outputVersion: 2 })).expect(200);
            const progress = res.body.outputs.filter((o: any) => o.type === 'progress');
            expect(progress).toEqual([{ type: 'progress', id: 'g1', label: 'Finished', value: 2, total: 2, done: true }]);
            expect(res.body.outputs).toHaveLength(14);
        });

        it('/execute (v1) equals the v1 stream', async () => {
            const res = await request(app).post('/api/v1/qcli/execute').send(demoCommand()).expect(200);
            const expected = readFileSync(EXPECTED_V1, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
            expect(res.body).toEqual({ exitCode: 0, outputs: expected });
        });

        it('--prompt on /execute: not interactive, the default (yes) is taken', async () => {
            const res = await request(app).post('/api/v1/qcli/execute').send(demoCommand({ outputVersion: 2 }, { prompt: true })).expect(200);
            expect(res.body.outputs.at(-2)).toEqual({ type: 'text', value: 'Answer: yes' });
        });
    });

    it('ids and the table limit on /execute v2: last version at the first position; rows and row commands cut', async () => {
        const res = await request(app).post('/api/v1/qcli/execute').send({ command: 'many', chainCommands: [], rawCommand: 'many', args: {}, outputVersion: 2 }).expect(200);
        expect(res.body.outputs[1]).toEqual({ type: 'text', id: 'x', value: 'two' });
        const table = res.body.outputs[2];
        expect(table.rows).toEqual([
            [1, 1024],
            [2, 2048],
            [3, 3072],
        ]);
        expect(table.rowCommands).toEqual(['show 1', 'show 2', 'show 3']);
        expect(table.page).toEqual({ skip: 0, take: 3, total: 5, hasMore: true, truncated: true });
        expect(Object.keys(table)).toEqual(['type', 'headers', 'rows', 'page', 'columns', 'rowCommands']);
    });

    it('the same on v1: first version of an id, the table downgraded after the limit', async () => {
        const res = await request(app).post('/api/v1/qcli/execute').send({ command: 'many', chainCommands: [], rawCommand: 'many', args: {} }).expect(200);
        expect(res.body.outputs).toEqual([
            { type: 'text', value: 'first', style: 'info' },
            { type: 'text', value: 'one' },
            {
                type: 'table',
                headers: ['N', 'Size'],
                rows: [
                    ['1', '1.0 KB'],
                    ['2', '2.0 KB'],
                    ['3', '3.0 KB'],
                ],
                page: { skip: 0, take: 3, total: 5, hasMore: true, truncated: true },
            },
        ]);
    });

    it('a prompt without default on a non-interactive request: exit 1 and one error text', async () => {
        const res = await request(app).post('/api/v1/qcli/execute').send({ command: 'ask', chainCommands: [], rawCommand: 'ask', args: {}, outputVersion: 2 }).expect(200);
        expect(res.body).toEqual({
            exitCode: 1,
            outputs: [{ type: 'text', value: 'This command needs an answer (Sure?). Run it in an interactive terminal, or pass --yes', style: 'error' }],
        });
    });

    it('the confirm flag answers yes without asking', async () => {
        const res = await request(app).post('/api/v1/qcli/execute').send(demoCommand({ outputVersion: 2 }, { prompt: true, yes: true })).expect(200);
        expect(res.body.outputs.at(-2)).toEqual({ type: 'text', value: 'Answer: yes' });
    });

    /** Streams `body`, answering each prompt with `answer(prompt)` (or nothing); the events. */
    async function streamWithAnswers(body: unknown, answer: (prompt: any) => Record<string, unknown> | undefined, answerAs?: (p: any) => Promise<number>) {
        const res = await fetch(`${base}/execute/stream`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
        const reader = res.body!.getReader();
        const decoder = new TextDecoder();
        let text = '';
        const statuses: number[] = [];
        let seen = 0;
        for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            text += decoder.decode(value, { stream: true });
            const events = parseSse(text.slice(0, text.lastIndexOf('\n\n') + 2));
            for (const e of events.slice(seen)) {
                if (e.event !== 'prompt') continue;
                if (answerAs) statuses.push(await answerAs(e.data));
                const a = answer(e.data);
                if (a) {
                    const r = await fetch(`${base}/execute/stream/answer`, {
                        method: 'POST',
                        headers: { 'content-type': 'application/json' },
                        body: JSON.stringify({ streamId: e.data.streamId, id: e.data.id, ...a }),
                    });
                    statuses.push(r.status);
                }
            }
            seen = events.length;
        }
        return { events: parseSse(text), statuses };
    }

    it('interactive stream: event prompt, answers by kind, ids count up, one stream id', async () => {
        const answers: Record<string, unknown> = { p1: true, p2: 'stg', p3: ['a', 'b'], p4: 'Ana', p5: 'hunter2' };
        const { events, statuses } = await streamWithAnswers({ command: 'ask', chainCommands: [], rawCommand: 'ask', args: {}, outputVersion: 2, interactive: true }, (p) => ({
            value: answers[p.id],
        }));
        const prompts = events.filter((e) => e.event === 'prompt').map((e) => e.data);
        expect(prompts.map((p) => [p.id, p.kind])).toEqual([
            ['p1', 'confirm'],
            ['p2', 'select'],
            ['p3', 'multiselect'],
            ['p4', 'input'],
            ['p5', 'password'],
        ]);
        expect(new Set(prompts.map((p) => p.streamId)).size).toBe(1);
        expect(prompts[0].streamId).toMatch(/^[A-Za-z0-9_-]{22}$/);
        expect(prompts[1]).toEqual({
            streamId: prompts[0].streamId,
            id: 'p2',
            kind: 'select',
            message: 'Where?',
            options: [
                { label: 'Staging', value: 'stg' },
                { label: 'prod', value: 'prod' },
            ],
        });
        expect(prompts[3].placeholder).toBe('name');
        expect(statuses).toEqual([204, 204, 204, 204, 204]);
        expect(events.find((e) => e.event === 'output')!.data).toEqual({ type: 'json', value: { sure: true, env: 'stg', many: ['a', 'b'], name: 'Ana', secret: 7 } });
        expect(events.at(-1)).toEqual({ event: 'done', data: { exitCode: 0 } });
    });

    it('cancelled: confirm is false, the others undefined', async () => {
        const { events } = await streamWithAnswers({ command: 'ask', chainCommands: [], rawCommand: 'ask', args: {}, outputVersion: 2, interactive: true }, () => ({ cancelled: true }));
        expect(events.find((e) => e.event === 'output')!.data.value).toEqual({ sure: false, secret: null });
        expect(events.at(-1)).toEqual({ event: 'done', data: { exitCode: 3 } });
    });

    it('404 for a wrong prompt id, an unknown stream, and after the stream ended', async () => {
        let streamId = '';
        const { statuses } = await streamWithAnswers(
            demoCommand({ outputVersion: 2, interactive: true }, { prompt: true }),
            () => ({ value: false }),
            async (p) => {
                streamId = p.streamId;
                const r = await fetch(`${base}/execute/stream/answer`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ streamId: p.streamId, id: 'p9', value: true }) });
                return r.status;
            },
        );
        expect(statuses).toEqual([404, 204]);
        const unknown = await request(app).post('/api/v1/qcli/execute/stream/answer').send({ streamId: 'nope', id: 'p1', value: true });
        expect(unknown.status).toBe(404);
        expect(unknown.body.error).toBeTruthy();
        const after = await request(app).post('/api/v1/qcli/execute/stream/answer').send({ streamId, id: 'p1', value: true });
        expect(after.status).toBe(404);
    });

    it('a prompt left unanswered is cancelled after promptTimeoutSeconds', async () => {
        const started = Date.now();
        const { events } = await streamWithAnswers(demoCommand({ outputVersion: 2, interactive: true }, { prompt: true }), () => undefined);
        expect(Date.now() - started).toBeGreaterThanOrEqual(1900);
        expect(events.filter((e) => e.event === 'output').map((e) => e.data).find((b) => b.value?.startsWith?.('Answer'))).toEqual({ type: 'text', value: 'Answer: no' });
    }, 10_000);

    it('v1 stream with interactive: still prompts are only sent when asked for (here: answered)', async () => {
        const { events } = await streamWithAnswers(demoCommand({ interactive: true }, { prompt: true }), () => ({ value: true }));
        const outputs = events.filter((e) => e.event === 'output').map((e) => e.data);
        expect(outputs.at(-2)).toEqual({ type: 'text', value: 'Answer: yes' });
        expect(outputs.every((o) => !('id' in o))).toBe(true);
    });
});
