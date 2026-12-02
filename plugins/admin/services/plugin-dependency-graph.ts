import { pluginIdOfPackage, type CliInstalledPlugin, type CliServerPluginState } from '@qodalis/cli-server-abstractions';

/** A plugin of the dependency graph: one this start loaded (or tried to), a host package, or a missing dependency. */
export interface PluginDependencyGraphNode {
    /** The plugin id (a capability's name for a capability nobody provides). */
    id: string;
    package?: string;
    version?: string | null;
    /** The plugin's status this start (`loaded`, `needs-dependencies`, ...), or `missing`. */
    status: string;
    /** `code`, `marketplace` or `host` (a package installed without an entry); absent for a missing node. */
    source?: 'code' | 'marketplace' | 'host';
    /** Its id and the capabilities it declares. */
    provides: string[];
}

/** A dependency: `from` needs `to` (`kind: 'capability'`: through `capability`, one edge per provider). */
export interface PluginDependencyGraphEdge {
    from: string;
    to: string;
    kind: 'requires' | 'optional' | 'capability';
    capability?: string;
    range?: string;
    order?: 'before';
    status: string;
    /** The version found. */
    version?: string;
    /** One line for people, when it is not ok. */
    message?: string;
}

/** `GET /api/v1/qcli/plugins/dependencies` and `admin plugins deps`. */
export interface PluginDependencyGraph {
    nodes: PluginDependencyGraphNode[];
    edges: PluginDependencyGraphEdge[];
}

/**
 * The dependency graph of this start: a node per plugin the server loaded through its entry (code or marketplace) and
 * per host package, an edge per declared dependency with its status; a dependency nobody has is a `missing` node.
 */
export function pluginDependencyGraph(states: readonly CliServerPluginState[], installed: ReadonlyArray<CliInstalledPlugin>): PluginDependencyGraph {
    const nodes = new Map<string, PluginDependencyGraphNode>();
    for (const s of states) {
        if (nodes.has(s.name)) continue;
        nodes.set(s.name, { id: s.name, package: s.package, version: s.version, status: s.status, source: s.source, provides: [s.name, ...(s.provides ?? []).filter((p) => p !== s.name)] });
    }
    const entryPackages = new Set(states.map((s) => s.package));
    for (const p of installed) {
        if (p.source === 'marketplace' || entryPackages.has(p.id)) continue;
        const id = pluginIdOfPackage(p.id);
        if (!nodes.has(id)) nodes.set(id, { id, package: p.id, version: p.version ?? null, status: 'loaded', source: 'host', provides: [id] });
    }
    const missing = (id: string) => {
        if (!nodes.has(id)) nodes.set(id, { id, status: 'missing', provides: [] });
    };
    const edges: PluginDependencyGraphEdge[] = [];
    const seen = new Set<string>();
    for (const s of states) {
        if (seen.has(s.name)) continue;
        seen.add(s.name);
        for (const d of s.dependencies ?? []) {
            const common = { status: d.status, ...(d.version ? { version: d.version } : {}), ...(d.status !== 'ok' && d.message ? { message: d.message } : {}) };
            if (d.kind === 'capability') {
                const providers = d.providedBy?.length ? d.providedBy : [d.id];
                for (const to of providers) {
                    if (!d.providedBy?.length) missing(to);
                    edges.push({ from: s.name, to, kind: 'capability', capability: d.id, ...common });
                }
                continue;
            }
            missing(d.id);
            edges.push({ from: s.name, to: d.id, kind: d.kind, ...(d.range ? { range: d.range } : {}), ...(d.order ? { order: d.order } : {}), ...common });
        }
    }
    return { nodes: [...nodes.values()], edges };
}

/**
 * The installed plugins as `GET /api/v1/qcli/plugins/installed` serves them: every package with its `pluginId` (a host
 * package's derived from its name) and, for a host package, the plugins of this start that hard-require it.
 */
export function installedPluginsWithIds(installed: ReadonlyArray<CliInstalledPlugin>, states: readonly CliServerPluginState[]): CliInstalledPlugin[] {
    return installed.map((p) => {
        const pluginId = p.pluginId ?? pluginIdOfPackage(p.id);
        if (p.dependents) return { ...p, pluginId };
        const dependents = [
            ...new Set(
                states
                    .filter((s) => (s.dependencies ?? []).some((d) => d.kind !== 'optional' && (d.kind === 'capability' ? (d.providedBy ?? []).includes(pluginId) : d.id === pluginId)))
                    .map((s) => s.name),
            ),
        ].filter((id) => id !== pluginId);
        return { ...p, pluginId, ...(dependents.length ? { dependents } : {}) };
    });
}
