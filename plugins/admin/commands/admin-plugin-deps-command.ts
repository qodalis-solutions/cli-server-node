import { CliCommandParameterDescriptor, CliCommandProcessor, CliProcessCommand, col, getPositionals, type CliOutputTone, type ICliOutput } from '@qodalis/server-abstractions';
import type { PluginDependencyGraph, PluginDependencyGraphEdge } from '../services/plugin-dependency-graph';
import { sourceText } from './admin-output';

const jsonParam = new CliCommandParameterDescriptor('json', 'Print the result as JSON', false, 'boolean');
const json = (value: unknown) => JSON.stringify(value, null, 2);

/** Tones of a plugin's status (`loaded`, `needs-dependencies`, ...). */
export const PLUGIN_STATUS_TONES: Record<string, CliOutputTone> = {
    loaded: 'success',
    pending: 'warning',
    'needs-configuration': 'warning',
    'needs-dependencies': 'warning',
    failed: 'error',
    skipped: 'muted',
    removed: 'muted',
    disabled: 'muted',
};

/** Tones of a dependency's status. */
export const DEPENDENCY_STATUS_TONES: Record<string, CliOutputTone> = {
    ok: 'success',
    missing: 'error',
    incompatible: 'error',
    'not-loaded': 'warning',
    cycle: 'error',
    invalid: 'error',
};

/** `contacts >=1.2`, `users (before)`: what an edge asks for. */
function wanted(e: PluginDependencyGraphEdge): string {
    const what = e.kind === 'capability' ? e.capability ?? e.to : e.to;
    return `${what}${e.range && e.range !== '*' ? ` ${e.range}` : ''}${e.order === 'before' ? ' (before)' : ''}`;
}

/** `1.3.0`, `smtp` (the provider of a capability), the message of a problem, or empty. */
function detailOf(e: PluginDependencyGraphEdge): string {
    if (e.status !== 'ok') return e.message ?? '';
    if (e.kind === 'capability') return e.to;
    return e.version ?? '';
}

/**
 * `admin plugins deps [id]`: the dependencies of a plugin (what it requires, each with its status, and what requires
 * it), or every plugin with dependencies and a summary of the problems.
 */
export class AdminPluginsDepsProcessor extends CliCommandProcessor {
    command = 'deps';
    readOnly = true;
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

    /** Exit code 1 for an error (an unknown plugin, more than one id). */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        const graph = this.graph();
        const words = getPositionals(command);
        if (words.length > 1) {
            out.error('Error: name one plugin: admin plugins deps [id]');
            return 1;
        }
        if (!words.length) {
            this.all(graph, !!command.args?.json, out);
            return 0;
        }
        if (!this.one(graph, words[0], !!command.args?.json, out)) {
            out.error(`Error: unknown plugin: ${words[0]} (admin plugins deps lists them)`);
            return 1;
        }
        return 0;
    }

    /**
     * Output v2: a heading (the plugin and its version), a key-value Status (status), Source, Required by, and a
     * table Dependency, Kind, Status (status), Detail. False for an unknown plugin.
     */
    private one(graph: PluginDependencyGraph, id: string, asJson: boolean, out: ICliOutput): boolean {
        const node = graph.nodes.find((n) => n.id === id || n.package === id);
        if (!node || node.status === 'missing') return false;
        const edges = graph.edges.filter((e) => e.from === node.id);
        const dependents = [...new Set(graph.edges.filter((e) => e.to === node.id && e.kind !== 'optional').map((e) => e.from))];
        if (asJson) {
            out.text(json({ node, dependencies: edges, dependents }));
            return true;
        }
        out.heading(`${node.id}${node.version ? ` ${node.version}` : ''}`, { icon: 'plug' });
        out.keyValue([
            { key: 'Status', value: node.status, type: 'status', tones: PLUGIN_STATUS_TONES },
            { key: 'Source', value: sourceText(node.source) },
            { key: 'Required by', value: dependents.length ? dependents.join(', ') : 'none' },
        ]);
        // Requires, then capabilities, then optional ones
        const order = ['requires', 'capability', 'optional'];
        const sorted = [...edges].sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind));
        if (!sorted.length) {
            out.text('Requires nothing.');
            return true;
        }
        out.table(
            sorted.map((e) => [wanted(e), e.kind, e.status, detailOf(e)]),
            [col.text('Dependency'), col.text('Kind'), col.status('Status', DEPENDENCY_STATUS_TONES), col.text('Detail')],
        );
        return true;
    }

    /**
     * Output v2: a table Plugin, Version, Status (status), Requires, Required by (each row opens `admin plugins deps
     * <id>`), then a callout: warning with one line per plugin that needs others, or success.
     */
    private all(graph: PluginDependencyGraph, asJson: boolean, out: ICliOutput): void {
        if (asJson) return out.text(json(graph));
        const involved = graph.nodes.filter((n) => n.status !== 'missing' && graph.edges.some((e) => e.from === n.id || (e.to === n.id && e.kind !== 'optional')));
        if (!involved.length) return out.info('No plugin declares dependencies.');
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
        out.table(rows, [col.text('Plugin'), col.text('Version'), col.status('Status', PLUGIN_STATUS_TONES), col.text('Requires'), col.text('Required by')], {
            rowCommand: involved.map((n) => `admin plugins deps ${n.id}`),
        });
        const problems = involved.filter((n) => n.status === 'needs-dependencies');
        if (!problems.length) return out.callout('success', 'No dependency problems.');
        out.callout(
            'warning',
            problems
                .map((n) => {
                    const bad = graph.edges.filter((e) => e.from === n.id && e.kind !== 'optional' && e.status !== 'ok');
                    return `${n.id}: ${bad.map((e) => `${wanted(e)} (${e.status})`).join(', ') || 'a dependency did not load'}`;
                })
                .join('\n'),
            { title: `${problems.length} plugin(s) need other plugins` },
        );
    }
}
