import { CliCommandProcessor, CliCommandParameterDescriptor, CliProcessCommand, ICliCommandProcessor, ICliOutput, col, span } from '@qodalis/cli-server-node';

/**
 * `demo output [--prompt]`: one of every output v2 block with fixed data, the same in the Node, Python and .NET
 * servers, so their streams can be compared byte for byte (`demo/output-v2.expected.jsonl`, `output-v1.expected.jsonl`).
 * `--prompt` asks one confirm before the actions (flag `yes`).
 */
export class CliDemoOutputCommandProcessor extends CliCommandProcessor {
    command = 'output';
    description = 'Writes one of every output v2 block with fixed data; --prompt also asks one confirm';
    parameters = [
        new CliCommandParameterDescriptor('prompt', 'Ask one confirm (Continue?) before the actions', false, 'boolean'),
        new CliCommandParameterDescriptor('yes', 'Answer the confirm with yes', false, 'boolean'),
    ];
    examples = [
        { command: 'demo output', description: 'Every block' },
        { command: 'demo output --prompt', description: 'Every block and one confirm' },
    ];

    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        out.heading('Output v2', { level: 1, icon: 'star' });
        out.rich([span('2', { bold: true }), span(' jobs failed', { tone: 'error' })]);
        out.table(
            [
                ['backup', 'running', 1048576, 1500, '2026-12-03T10:15:00Z', true, ['db', 'nightly']],
                ['prune', 'failed', null, 303000, null, false, []],
            ],
            [
                col.text('Name'),
                col.status('State', { running: 'success', failed: 'error' }),
                col.bytes('Size'),
                col.duration('Took'),
                col.datetime('Last run'),
                col.bool('On'),
                col.tags('Tags'),
            ],
            { page: { skip: 0, take: 2 }, total: 5, hasMore: true, rowCommand: ['server jobs show backup', 'server jobs show prune'] },
        );
        out.keyValue([
            { key: 'Uptime', value: 7500000, type: 'duration' },
            { key: 'Memory', value: 1610612736, type: 'bytes' },
            { key: 'State', value: 'running', type: 'status', tones: { running: 'success' } },
            { key: 'Version', value: '1.0.0' },
        ]);
        out.panel(
            'Server',
            (inner) => {
                inner.keyValue([{ key: 'Uptime', value: 250, type: 'duration' }]);
                inner.badges([{ label: 'node', tone: 'accent' }, { label: 'beta' }]);
            },
            { tone: 'info' },
        );
        out.tree([
            { label: 'src', icon: 'folder', children: [{ label: 'index.ts', icon: 'file' }, { label: 'lib', children: [{ label: 'a.ts' }] }] },
            { label: 'README.md' },
        ]);
        out.code('SELECT 1;', { language: 'sql', title: 'Query' });
        out.diff('-a\n+b');
        out.sparkline([1, 2.5, 3], { title: 'CPU', unit: '%' });
        out.bar(
            [
                { label: 'data', value: 12, tone: 'warning' },
                { label: 'logs', value: 1.5 },
            ],
            { title: 'Disk', unit: ' GB' },
        );
        out.callout('warning', '2 jobs failed', { title: 'Heads up' });
        out.link('https://cli.qodalis.com/docs', 'Docs');
        const progress = out.progress('Working', { id: 'g1', total: 2, value: 1 });
        progress.done('Finished');
        if (command.args?.prompt === true || command.args?.prompt === 'true') {
            const yes = await out.confirm('Continue?', { default: true, flag: 'yes' });
            out.text(`Answer: ${yes ? 'yes' : 'no'}`);
        }
        out.actions([
            { label: 'Restart', command: 'admin restart' },
            { label: 'Logs', command: 'server logs', tone: 'muted' },
        ]);
        return 0;
    }
}

/** `demo`: examples of what a server command can write (`demo output`). */
export class CliDemoCommandProcessor extends CliCommandProcessor {
    command = 'demo';
    description = 'Examples of server command output: demo output writes one of every output v2 block';
    processors: ICliCommandProcessor[] = [new CliDemoOutputCommandProcessor()];

    async handleOutputAsync(_command: CliProcessCommand, out: ICliOutput): Promise<void> {
        out.text('Usage: demo output [--prompt]');
    }
}
