import { CliCommandParameterDescriptor, CliCommandProcessor, CliProcessCommand, getPositionals, type CliStructuredResponse } from '@qodalis/cli-server-abstractions';
import { formatTable } from './format-table';
import type { PluginDependencyGraph, PluginDependencyGraphEdge } from '../services/plugin-dependency-graph';

const jsonParam = new CliCommandParameterDescriptor('json', 'Print the result as JSON', false, 'boolean');
const json = (value: unknown) => JSON.stringify(value, null, 2);

/** `contacts >=1.2`, `users (before)`: what an edge asks for. */
function wanted(e: PluginDependencyGraphEdge): string {
    const what = e.kind === 'capability' ? e.capability ?? e.to : e.to;
    return `${what}${e.range && e.range !== '*' ? ` ${e.range}` : ''}${e.order === 'before' ? ' (before)' : ''}`;
}

/** `ok (1.3.0)`, `ok: smtp`, `missing: needs contacts: not installed`. */
function statusOf(e: PluginDependencyGraphEdge): string {
    if (e.status !== 'ok') return e.message ? `${e.status}: ${e.message}` : e.status;
    if (e.kind === 'capability') return `ok: ${e.to}`;
    return e.version ? `ok (${e.version})` : 'ok';
}

/**
 * `admin plugins deps [id]`: the dependencies of a plugin (what it requires, each with its status, and what requires
 * it), or every plugin with dependencies and a summary of the problems.
 */
export class AdminPluginsDepsProcessor extends CliCommandProcessor {
    command = 'deps';
    aliases = ['dependencies'];
    description = 'Plugin dependencies: what a plugin requires (with the status of each) and what requires it; without an id, every plugin with dependencies and the problems';
    acceptsValue = true;
    parameters = [jsonParam];
    examples = [
        { command: 'admin plugins deps', description: 'Every plugin with dependencies, and the problems' },
        { command: 'admin plugins deps users-postgres', description: 'What users-postgres requires and what requires it' },
    ];

    constructor(private readonly graph: () => PluginDependencyGraph) {
        super();
    }

    async handleAsync(command: CliProcessCommand): Promise<string> {
        return this.run(command).text;
    }

    /** The text, exit code 1 for an error (an unknown plugin, more than one id). */
    async handleStructuredAsync(command: CliProcessCommand): Promise<CliStructuredResponse> {
        const { text, error } = this.run(command);
        return { exitCode: error ? 1 : 0, outputs: [{ type: 'text', value: text, ...(error ? { style: 'error' as const } : {}) }] };
    }

    private run(command: CliProcessCommand): { text: string; error?: true } {
        const graph = this.graph();
        const words = getPositionals(command);
        if (words.length > 1) return { text: 'Error: name one plugin: admin plugins deps [id]', error: true };
        if (!words.length) return { text: this.all(graph, !!command.args?.json) };
        const text = this.one(graph, words[0], !!command.args?.json);
        return text === undefined ? { text: `Error: unknown plugin: ${words[0]} (admin plugins deps lists them)`, error: true } : { text };
    }

    /** Undefined for an unknown plugin. */
    private one(graph: PluginDependencyGraph, id: string, asJson: boolean): string | undefined {
        const node = graph.nodes.find((n) => n.id === id || n.package === id);
        if (!node || node.status === 'missing') return undefined;
        const out = graph.edges.filter((e) => e.from === node.id);
        const dependents = [...new Set(graph.edges.filter((e) => e.to === node.id && e.kind !== 'optional').map((e) => e.from))];
        if (asJson) return json({ node, dependencies: out, dependents });
        const lines = [`${node.id}${node.version ? ` ${node.version}` : ''} (${node.status}, ${node.source ?? '-'})`];
        const width = Math.max(0, ...out.map((e) => wanted(e).length));
        for (const [kind, title] of [
            ['requires', 'Requires'],
            ['capability', 'Capabilities'],
            ['optional', 'Optional'],
        ] as const) {
            const edges = out.filter((e) => e.kind === kind);
            if (!edges.length) continue;
            lines.push(`${title}:`);
            for (const e of edges) lines.push(`  ${wanted(e).padEnd(width)}  ${statusOf(e)}`);
        }
        if (!out.length) lines.push('Requires nothing.');
        lines.push(`Required by: ${dependents.length ? dependents.join(', ') : 'none'}`);
        return lines.join('\n');
    }

    private all(graph: PluginDependencyGraph, asJson: boolean): string {
        if (asJson) return json(graph);
        const involved = graph.nodes.filter((n) => n.status !== 'missing' && graph.edges.some((e) => e.from === n.id || (e.to === n.id && e.kind !== 'optional')));
        if (!involved.length) return 'No plugin declares dependencies.';
        const rows = involved.map((n) => {
            const requires = graph.edges.filter((e) => e.from === n.id && e.kind !== 'optional');
            const dependents = [...new Set(graph.edges.filter((e) => e.to === n.id && e.kind !== 'optional').map((e) => e.from))];
            return [
                n.id,
                n.version ?? '-',
                n.status,
                requires.length ? requires.map((e) => `${wanted(e)}${e.status === 'ok' ? '' : ` (${e.status})`}`).join(', ') : '-',
                dependents.length ? dependents.join(', ') : '-',
            ];
        });
        const problems = involved.filter((n) => n.status === 'needs-dependencies');
        const summary = problems.length
            ? [
                  `${problems.length} plugin(s) need other plugins:`,
                  ...problems.map((n) => {
                      const bad = graph.edges.filter((e) => e.from === n.id && e.kind !== 'optional' && e.status !== 'ok');
                      return `  ${n.id}: ${bad.map((e) => `${wanted(e)} (${e.status})`).join(', ') || 'a dependency did not load'}`;
                  }),
              ]
            : ['No dependency problems.'];
        return [formatTable(['Plugin', 'Version', 'Status', 'Requires', 'Required by'], rows), ...summary].join('\n');
    }
}
