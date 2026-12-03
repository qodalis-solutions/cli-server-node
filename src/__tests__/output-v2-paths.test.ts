/**
 * Output v2 off the streaming route: MCP renders the downgraded blocks as text and never prompts; the base class's
 * handleAsync comes from the output method; a prompt stream answers only its own caller; the output object itself.
 */
import { describe, it, expect } from 'vitest';
import request from 'supertest';
import {
    CliCollectingOutput,
    CliCommandProcessor,
    CliProcessCommand,
    CliPromptUnavailableError,
    CliStreamingOutput,
    col,
    columnKey,
    ICliOutput,
    span,
} from '@qodalis/cli-server-abstractions';
import { createCliServer } from '../create-cli-server';
import { CliPromptStreams } from '../services/cli-prompt-streams';
import { CliDemoCommandProcessor } from '../../demo/src/processors/cli-demo-command-processor';

class TypedProcessor extends CliCommandProcessor {
    command = 'typed';
    description = 'A typed table and a confirm with a default';
    structuredCalled = false;

    async handleOutputAsync(_command: CliProcessCommand, out: ICliOutput): Promise<number> {
        out.heading('Jobs');
        out.table([{ name: 'backup', size: 1536, took: 1500 }], [col.text('Name'), col.bytes('Size'), col.duration('Took')]);
        const ok = await out.confirm('Go?', { default: false });
        out.text(`go: ${ok}`);
        return 2;
    }

    async handleStructuredAsync() {
        this.structuredCalled = true;
        return { exitCode: 0, outputs: [{ type: 'text' as const, value: 'structured' }] };
    }
}

describe('output v2 on the other paths', () => {
    it('MCP: text from the downgraded blocks, not interactive (the default), the output method wins', async () => {
        const typed = new TypedProcessor();
        const { app } = createCliServer({ mcp: true, configure: (b) => b.addProcessor(typed) });
        const res = await request(app)
            .post('/api/qcli/mcp')
            .set('Content-Type', 'application/json')
            .set('Accept', 'application/json, text/event-stream')
            .send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'typed', arguments: {} } });
        expect(res.body.result).toEqual({ content: [{ type: 'text', text: 'Jobs\nName | Size | Took\nbackup | 1.5 KB | 1.5 s\ngo: false' }], isError: true });
        expect(typed.structuredCalled).toBe(false);
    });

    it('MCP: demo output as plain text', async () => {
        const { app } = createCliServer({ mcp: true, configure: (b) => b.addProcessor(new CliDemoCommandProcessor()) });
        const res = await request(app)
            .post('/api/qcli/mcp')
            .set('Content-Type', 'application/json')
            .set('Accept', 'application/json, text/event-stream')
            .send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'demo_output', arguments: {} } });
        const text: string = res.body.result.content[0].text;
        expect(text.startsWith('Output v2\n2 jobs failed\nName | State | Size | Took | Last run | On | Tags\nbackup | running | 1.0 MB | 1.5 s |')).toBe(true);
        expect(text).toContain('(rows 1-2 of 5; next: skip=2)');
        expect(text.endsWith('Finished\nRestart: admin restart\nLogs: server logs')).toBe(true);
    });

    it('handleAsync of the base class: the plain text of the v1 blocks', async () => {
        const text = await new TypedProcessor().handleAsync({ command: 'typed', chainCommands: [], rawCommand: 'typed', args: {} });
        expect(text).toBe('Jobs\nName | Size | Took\nbackup | 1.5 KB | 1.5 s\ngo: false');
    });

    it('a prompt stream answers only the caller that started it; one prompt at a time', async () => {
        const streams = new CliPromptStreams(5);
        const stream = streams.open('alice');
        const sent: any[] = [];
        const answer = stream.ask({ id: 'p1', kind: 'confirm', message: 'Sure?' }, (d) => sent.push(d));
        expect(sent).toEqual([{ streamId: stream.streamId, id: 'p1', kind: 'confirm', message: 'Sure?' }]);
        expect(streams.answer({ streamId: stream.streamId, id: 'p1', value: true }, 'bob')).toBeTruthy();
        expect(streams.answer({ streamId: stream.streamId, id: 'p1', value: true }, undefined)).toBeTruthy();
        expect(streams.answer({ streamId: stream.streamId, id: 'p2', value: true }, 'alice')).toBeTruthy();
        expect(streams.answer({ streamId: stream.streamId, id: 'p1', value: true }, 'alice')).toBeUndefined();
        await expect(answer).resolves.toEqual({ value: true });
        // Answered: the prompt is finished
        expect(streams.answer({ streamId: stream.streamId, id: 'p1', value: true }, 'alice')).toBeTruthy();
        // Closing cancels a waiting prompt and forgets the stream
        const pending = stream.ask({ id: 'p2', kind: 'input', message: 'Name?' }, () => undefined);
        stream.close();
        await expect(pending).resolves.toEqual({ cancelled: true });
        expect(streams.size).toBe(0);
    });

    it('prompts on a request that cannot answer: default, flag, or CliPromptUnavailableError', async () => {
        const out = new CliCollectingOutput({ version: 2, command: { command: 'x', chainCommands: [], rawCommand: 'x', args: { force: true } } });
        expect(out.interactive).toBe(false);
        await expect(out.confirm('Delete?', { flag: 'force' })).resolves.toBe(true);
        await expect(out.select('Env?', ['a', 'b'], { default: 'b' })).resolves.toBe('b');
        await expect(out.input('Name?')).rejects.toThrow(new CliPromptUnavailableError('Name?'));
        await expect(out.password('Secret?')).rejects.toThrow('This command needs an answer (Secret?). Run it in an interactive terminal');
        await expect(out.confirm('Sure?')).rejects.toThrow('This command needs an answer (Sure?). Run it in an interactive terminal, or pass --yes');
    });

    it('the streaming output sends each block at once, downgraded for v1', () => {
        const v1: unknown[] = [];
        const v2: unknown[] = [];
        for (const [version, sink] of [
            [1, v1],
            [2, v2],
        ] as const) {
            const out = new CliStreamingOutput((b) => sink.push(b), { version });
            out.rich([span('a', { bold: true }), span('b')]);
            const p = out.progress('Copying', { total: 4 });
            p.update(2);
            p.fail('Copy failed');
            out.link('https://x.io');
        }
        expect(v1).toEqual([
            { type: 'text', value: 'ab' },
            { type: 'text', value: 'Copy failed', style: 'error' },
            { type: 'text', value: 'https://x.io' },
        ]);
        expect(v2).toEqual([
            { type: 'text', value: 'ab', spans: [{ text: 'a', bold: true }, { text: 'b' }] },
            { type: 'progress', id: 'progress-1', label: 'Copying', total: 4 },
            { type: 'progress', id: 'progress-1', label: 'Copying', value: 2, total: 4 },
            { type: 'progress', id: 'progress-1', label: 'Copy failed', value: 2, total: 4, done: true, tone: 'error' },
            { type: 'link', url: 'https://x.io' },
        ]);
    });

    it('column keys: the title in camelCase', () => {
        expect(columnKey('Last run')).toBe('lastRun');
        expect(columnKey('Name')).toBe('name');
        expect(columnKey('CPU usage %')).toBe('cpuUsage');
        expect(col.status('State', { ok: 'success' })).toEqual({ key: 'state', title: 'State', type: 'status', tones: { ok: 'success' } });
    });
});
