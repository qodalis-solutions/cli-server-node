/**
 * Plugin dependencies: what a server plugin needs from the others (the same contract on Node, Python and .NET).
 *
 * A plugin declares four fields, in the `qodalis` block of its package.json and/or its entry's `plugin`
 * (a field present on the entry wins):
 *
 * ```json
 * "requires": { "contacts": ">=1.2", "users": "before:*" },
 * "optional": { "search": "*" },
 * "requiresCapability": ["messaging.email"],
 * "provides": ["store"]
 * ```
 *
 * - `requires`: hard; the plugin does not load without them. `before:<range>` (or `{ "range": "*", "order": "before" }`)
 *   when the plugin extends the other one and loads before it (users-postgres gives users its stores).
 * - `optional`: loaded first when present and compatible; never blocks.
 * - `requiresCapability`: hard; any plugin that `provides` it satisfies it.
 * - `provides`: capabilities; a plugin always provides its own id.
 *
 * This file is pure (no I/O, no dependency): versions, ranges, declarations and the resolution of the load order.
 * The Python and .NET servers port it as is; the shared test vectors (`plugin-dependencies-vectors.json`) check all
 * three.
 */

// ------------------------------------------------------------------------ versions

/** A plugin id or a capability: `users`, `data-explorer-postgres`, `messaging.email`. */
export const QD_PLUGIN_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/** True for a plugin id or capability name. */
export function isValidPluginId(value: unknown): value is string {
    return typeof value === 'string' && QD_PLUGIN_ID_PATTERN.test(value);
}

/** A version's parts: `1.0.0-beta.35` -> `[1, 0, 0]` and `['beta', '35']`. */
export interface QdPluginVersion {
    release: [number, number, number];
    prerelease: string[];
}

const PRERELEASE_WORDS: Record<string, string> = { a: 'alpha', b: 'beta', rc: 'rc' };

/**
 * A version as every platform writes it, in npm's form: Python's `1.0.0b35` -> `1.0.0-beta.35` (`a` alpha, `b` beta,
 * `rc` rc), a leading `v` dropped, build metadata (`+…`) dropped. Anything else is returned trimmed.
 */
export function normalizePluginVersion(version: string): string {
    let v = String(version ?? '').trim();
    if (/^[vV]\d/.test(v)) v = v.slice(1);
    const plus = v.indexOf('+');
    if (plus >= 0) v = v.slice(0, plus);
    const python = /^(\d+(?:\.\d+)*)(a|b|rc)(\d+)$/.exec(v);
    if (python) v = `${python[1]}-${PRERELEASE_WORDS[python[2]]}.${python[3]}`;
    return v;
}

const VERSION = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

/** The parts of a version (normalized first); undefined when it is not `N.N.N[-prerelease]`. */
export function parsePluginVersion(version: unknown): QdPluginVersion | undefined {
    if (typeof version !== 'string') return undefined;
    const m = VERSION.exec(normalizePluginVersion(version));
    if (!m) return undefined;
    return { release: [Number(m[1]), Number(m[2]), Number(m[3])], prerelease: m[4] ? m[4].split('.') : [] };
}

function compareRelease(a: QdPluginVersion, b: QdPluginVersion): number {
    for (let i = 0; i < 3; i++) if (a.release[i] !== b.release[i]) return a.release[i] < b.release[i] ? -1 : 1;
    return 0;
}

function comparePrerelease(a: string[], b: string[]): number {
    // A release is higher than its prereleases
    if (a.length === 0 || b.length === 0) return a.length === b.length ? 0 : a.length === 0 ? 1 : -1;
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
        if (i >= a.length) return -1;
        if (i >= b.length) return 1;
        const x = a[i];
        const y = b[i];
        if (x === y) continue;
        const xn = /^\d+$/.test(x);
        const yn = /^\d+$/.test(y);
        if (xn && yn) return Number(x) < Number(y) ? -1 : 1;
        if (xn !== yn) return xn ? -1 : 1;
        return x < y ? -1 : 1;
    }
    return 0;
}

/** Semver precedence of two parsed versions (-1, 0, 1). */
function compareParsed(a: QdPluginVersion, b: QdPluginVersion): number {
    return compareRelease(a, b) || comparePrerelease(a.prerelease, b.prerelease);
}

/** Semver precedence of two versions (-1, 0, 1); an unparsable version is lower than any other. */
export function comparePluginVersions(a: string, b: string): number {
    const x = parsePluginVersion(a);
    const y = parsePluginVersion(b);
    if (!x || !y) return x ? 1 : y ? -1 : 0;
    return compareParsed(x, y);
}

// ------------------------------------------------------------------------ ranges

/** One test of a range: `>=1.2.0`. With a prerelease tag it compares by semver precedence, else the release only. */
interface Bound {
    op: '>=' | '>' | '<=' | '<' | '=';
    version: QdPluginVersion;
}

/**
 * A parsed range: every bound must hold (an empty list accepts every version). `or` holds the alternatives after a
 * `||`: the range is satisfied when this one is or any of them is.
 */
export interface QdPluginVersionRange {
    any: boolean;
    bounds: ReadonlyArray<Readonly<Bound>>;
    or?: ReadonlyArray<QdPluginVersionRange>;
}

const COMPARATOR = /^(>=|<=|>|<|=|\^|~)?(\d+)(?:\.(\d+)(?:\.(\d+))?)?(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

/**
 * A range: `*` or empty (anything), else comparators separated by spaces (all must hold): `>=1.2`, `<2`, `^1.2`,
 * `~1.2`, `1.2.3` (exact), `1.2` (a prefix: `>=1.2.0 <1.3.0`); alternatives separated by `||` (any one may hold:
 * `^1.0.0-beta.30 || ^3.0.0`; an empty alternative is not a range). Undefined when it cannot be read (`>=1.x`, `>=1.0 ||`).
 */
export function parsePluginVersionRange(range: unknown): QdPluginVersionRange | undefined {
    if (typeof range !== 'string') return undefined;
    if (!range.includes('||')) return parseAlternative(range);
    const parts = range.split('||').map((part) => (part.trim() === '' ? undefined : parseAlternative(part)));
    if (parts.some((p) => p === undefined)) return undefined;
    const [first, ...rest] = parts as QdPluginVersionRange[];
    return { any: parts.some((p) => p!.any), bounds: first.bounds, or: rest };
}

function parseAlternative(range: string): QdPluginVersionRange | undefined {
    const text = range.trim();
    if (text === '' || text === '*') return { any: true, bounds: [] };
    const bounds: Bound[] = [];
    for (const token of text.split(/\s+/)) {
        const m = COMPARATOR.exec(token);
        if (!m) return undefined;
        const op = m[1] ?? '';
        const parts = m[4] !== undefined ? 3 : m[3] !== undefined ? 2 : 1;
        const [major, minor, patch] = [Number(m[2]), Number(m[3] ?? 0), Number(m[4] ?? 0)];
        const prerelease = m[5] ? m[5].split('.') : [];
        const low: QdPluginVersion = { release: [major, minor, patch], prerelease };
        const upper = (release: [number, number, number]): Bound => ({ op: '<', version: { release, prerelease: [] } });
        if (op === '^') {
            bounds.push({ op: '>=', version: low });
            if (major > 0 || parts === 1) bounds.push(upper([major + 1, 0, 0]));
            else if (minor > 0 || parts === 2) bounds.push(upper([0, minor + 1, 0]));
            else bounds.push(upper([0, 0, patch + 1]));
        } else if (op === '~') {
            bounds.push({ op: '>=', version: low });
            bounds.push(parts === 1 ? upper([major + 1, 0, 0]) : upper([major, minor + 1, 0]));
        } else if (op === '' && parts < 3 && prerelease.length === 0) {
            // A partial without an operator is a prefix
            bounds.push({ op: '>=', version: low });
            bounds.push(parts === 1 ? upper([major + 1, 0, 0]) : upper([major, minor + 1, 0]));
        } else {
            bounds.push({ op: (op || '=') as Bound['op'], version: low });
        }
    }
    return { any: false, bounds };
}

/** True when the range can be read ({@link parsePluginVersionRange}). */
export function isValidPluginVersionRange(range: unknown): boolean {
    return parsePluginVersionRange(range) !== undefined;
}

function holds(bound: Bound, version: QdPluginVersion): boolean {
    // Without a prerelease tag a bound compares the release only: 1.0.0-beta.35 satisfies >=1.0
    const c = bound.version.prerelease.length ? compareParsed(version, bound.version) : compareRelease(version, bound.version);
    switch (bound.op) {
        case '>=':
            return c >= 0;
        case '>':
            return c > 0;
        case '<=':
            return c <= 0;
        case '<':
            return c < 0;
        default:
            return c === 0;
    }
}

/**
 * True when `version` is in `range` (both normalized: `1.0.0b35` satisfies `>=1.0`). An unparsable version satisfies
 * only `*` (and an empty range); a range that cannot be read accepts nothing.
 */
export function satisfiesPluginVersionRange(version: string | undefined, range: string | QdPluginVersionRange): boolean {
    const parsed = typeof range === 'string' ? parsePluginVersionRange(range) : range;
    if (!parsed) return false;
    if (parsed.any) return true;
    const v = parsePluginVersion(version);
    if (!v) return false;
    return parsed.bounds.every((b) => holds(b, v)) || (parsed.or ?? []).some((alternative) => satisfiesPluginVersionRange(version, alternative));
}

// ------------------------------------------------------------------------ declarations

/** A `requires` value: a range, `before:<range>`, or `{ range, order }`. */
export type QdPluginRequirement = string | { range?: string; order?: 'before' | 'after' };

/** The four fields as a package or an entry declares them. */
/**
 * What a plugin may declare it does beyond its own server (`capabilities` in its entry's `plugin` or the `qodalis` block of its package.json): a closed list, shown to the
 * administrator before the plugin is installed and on its row. A plugin that uses one of these without declaring it is refused where the host checks (the site plugin refuses
 * a block pack with scripts from a plugin without `visitor-scripts`). An unknown value is ignored.
 */
export const QD_PLUGIN_CAPABILITIES = {
    'site-blocks': 'adds blocks to the site builder',
    'visitor-scripts': 'runs scripts for the visitors of your sites',
    'public-routes': 'answers anonymous requests',
    'outbound-http': 'calls other servers',
} as const;
/** A declarable capability. */
export type QdPluginCapability = keyof typeof QD_PLUGIN_CAPABILITIES;
/** Whether a value is one of {@link QD_PLUGIN_CAPABILITIES}. */
export const isPluginCapability = (value: unknown): value is QdPluginCapability => typeof value === 'string' && Object.prototype.hasOwnProperty.call(QD_PLUGIN_CAPABILITIES, value);

export interface QdPluginDependencyDeclaration {
    /** What the plugin does beyond its server (see {@link QD_PLUGIN_CAPABILITIES}). */
    capabilities?: string[];
    requires?: Record<string, QdPluginRequirement>;
    optional?: Record<string, string>;
    requiresCapability?: string[];
    provides?: string[];
}

/** The four fields normalized: `requires` values are strings (`before:<range>` for the before form). */
export interface QdPluginDependencies {
    requires: Record<string, string>;
    optional: Record<string, string>;
    requiresCapability: string[];
    provides: string[];
}

/** The value kept for a declaration that cannot be read (it resolves as `invalid`). */
const INVALID = 'invalid';
const BEFORE = 'before:';

function requirementText(value: unknown): string {
    if (typeof value === 'string') return value.trim();
    if (value && typeof value === 'object' && !Array.isArray(value)) {
        const { range, order } = value as { range?: unknown; order?: unknown };
        if (range !== undefined && typeof range !== 'string') return INVALID;
        if (order !== undefined && order !== 'before' && order !== 'after') return INVALID;
        const r = typeof range === 'string' ? range.trim() || '*' : '*';
        return order === 'before' ? `${BEFORE}${r}` : r;
    }
    return INVALID;
}

function recordOf(value: unknown, text: (v: unknown) => string): Record<string, string> {
    const out: Record<string, string> = {};
    if (!value || typeof value !== 'object' || Array.isArray(value)) return out;
    for (const [key, v] of Object.entries(value as Record<string, unknown>)) out[key] = text(v);
    return out;
}

function listOf(value: unknown): string[] {
    if (!Array.isArray(value)) return [];
    return [...new Set(value.map((v) => (typeof v === 'string' ? v.trim() : INVALID)))];
}

/**
 * The four fields normalized (never throws). Several sources merge field by field, a later one winning
 * (`normalizePluginDependencies(manifest, entryInfo)`: the entry's `plugin` wins over the package's `qodalis` block).
 * Values that cannot be read are kept as `invalid` so they show as an `invalid` dependency; `provides` keeps valid
 * names only.
 */
export function normalizePluginDependencies(...sources: Array<Partial<QdPluginDependencyDeclaration> | Record<string, unknown> | null | undefined>): QdPluginDependencies {
    const field = (name: keyof QdPluginDependencyDeclaration): unknown => {
        let found: unknown;
        for (const s of sources) if (s && typeof s === 'object' && (s as Record<string, unknown>)[name] !== undefined) found = (s as Record<string, unknown>)[name];
        return found;
    };
    return {
        requires: recordOf(field('requires'), requirementText),
        optional: recordOf(field('optional'), (v) => (typeof v === 'string' ? v.trim() : INVALID)),
        requiresCapability: listOf(field('requiresCapability')),
        provides: listOf(field('provides')).filter(isValidPluginId),
    };
}

/**
 * The declared capabilities (known values only, sorted, no repeats), from the same sources as {@link normalizePluginDependencies}. Separate from it: the dependency contract
 * (and its shared vectors) has four fields.
 */
export function normalizePluginCapabilities(...sources: Array<Partial<QdPluginDependencyDeclaration> | Record<string, unknown> | null | undefined>): QdPluginCapability[] {
    let found: unknown;
    for (const s of sources) if (s && typeof s === 'object' && (s as Record<string, unknown>).capabilities !== undefined) found = (s as Record<string, unknown>).capabilities;
    return listOf(found).filter(isPluginCapability).sort();
}

/** The declared capabilities as the fields of a state or a record (absent when none). */
export const pluginCapabilityFields = (capabilities: readonly string[] | undefined): { capabilities?: string[] } => (capabilities?.length ? { capabilities: [...capabilities] } : {});

/** True when a plugin declares anything. */
export function hasPluginDependencies(d: QdPluginDependencies | undefined): boolean {
    return !!d && (Object.keys(d.requires).length > 0 || Object.keys(d.optional).length > 0 || d.requiresCapability.length > 0 || d.provides.length > 0);
}

/** The declared fields only (for a state or a record: absent when empty). */
export function pluginDependencyFields(d: QdPluginDependencies | undefined): Partial<QdPluginDependencies> {
    if (!d) return {};
    return {
        ...(Object.keys(d.requires).length ? { requires: { ...d.requires } } : {}),
        ...(Object.keys(d.optional).length ? { optional: { ...d.optional } } : {}),
        ...(d.requiresCapability.length ? { requiresCapability: [...d.requiresCapability] } : {}),
        ...(d.provides.length ? { provides: [...d.provides] } : {}),
    };
}

/** One declared dependency, parsed. */
export interface QdPluginDependencyEntry {
    kind: 'requires' | 'optional' | 'capability';
    /** The plugin id or the capability. */
    id: string;
    /** Without the `before:` prefix (`*` for a capability). */
    range: string;
    order?: 'before';
    /** Why it cannot be read (it resolves as `invalid`). */
    invalid?: string;
}

/** The dependencies of a plugin, in declaration order: requires, then capabilities, then optional. */
export function pluginDependencyEntries(selfId: string, d: QdPluginDependencies): QdPluginDependencyEntry[] {
    const out: QdPluginDependencyEntry[] = [];
    const plugin = (kind: 'requires' | 'optional', id: string, value: string) => {
        const before = kind === 'requires' && value.startsWith(BEFORE);
        const range = (before ? value.slice(BEFORE.length) : value).trim() || '*';
        const entry: QdPluginDependencyEntry = { kind, id, range, ...(before ? { order: 'before' as const } : {}) };
        if (!isValidPluginId(id)) entry.invalid = `invalid plugin id: ${id}`;
        else if (id === selfId) entry.invalid = 'a plugin cannot require itself';
        else if (value === INVALID || !isValidPluginVersionRange(range)) entry.invalid = `invalid range: ${value}`;
        out.push(entry);
    };
    for (const [id, value] of Object.entries(d.requires)) plugin('requires', id, value);
    for (const cap of d.requiresCapability) {
        out.push({ kind: 'capability', id: cap, range: '*', ...(isValidPluginId(cap) ? {} : { invalid: `invalid capability: ${cap}` }) });
    }
    for (const [id, value] of Object.entries(d.optional)) plugin('optional', id, value);
    return out;
}

/**
 * The id a host package counts as (a package the host installed without an entry: `mountPlugin`, `addModule`): the
 * name without its scope and the `server-plugin-` / `qodalis-server-plugin-` / `Qodalis.Server.Plugin.` prefix,
 * lower-cased, dots to dashes (`@qodalis/server-plugin-users` -> `users`, `Qodalis.Server.Plugin.Users.Postgres` ->
 * `users-postgres`).
 */
export function pluginIdOfPackage(pkg: string): string {
    let name = pkg.includes('/') ? pkg.slice(pkg.lastIndexOf('/') + 1) : pkg;
    for (const prefix of ['qodalis-server-plugin-', 'server-plugin-', 'qodalis.server.plugin.']) {
        if (name.toLowerCase().startsWith(prefix) && name.length > prefix.length) {
            name = name.slice(prefix.length);
            break;
        }
    }
    return name.toLowerCase().replace(/\./g, '-');
}

// ------------------------------------------------------------------------ resolution

/** How a dependency of a plugin is doing. */
export type QdPluginDependencyStatus = 'ok' | 'missing' | 'incompatible' | 'not-loaded' | 'cycle' | 'invalid';

/** A dependency of a plugin and how it is doing (`QdServerPluginState.dependencies`, `QdInstalledPlugin.dependencies`). */
export interface QdPluginDependencyState {
    kind: 'requires' | 'optional' | 'capability';
    /** The plugin id or the capability. */
    id: string;
    /** Without the `before:` prefix (absent for a capability). */
    range?: string;
    order?: 'before';
    status: QdPluginDependencyStatus;
    /** The version found. */
    version?: string;
    /** A capability: the ids of the plugins that provide it. */
    providedBy?: string[];
    /** One line for people. */
    message?: string;
}

/** A plugin about to load, for {@link resolvePluginDependencies}. */
export interface QdPluginGraphNode extends Partial<QdPluginDependencyDeclaration> {
    id: string;
    /** Undefined when unknown (satisfies only `*`). */
    version?: string;
    /** Its own load order (default 50). */
    order?: number;
    /** `code` (default) loads before `marketplace` on a tie. */
    source?: 'code' | 'marketplace';
}

/** A package the host installed without an entry: a loaded plugin that provides only its id. */
export interface QdPluginGraphHost {
    id: string;
    version?: string;
}

/** What {@link resolvePluginDependencies} found for one plugin (by its index in the input). */
export interface QdPluginResolved {
    id: string;
    /** The minimum of its own order and the effective order of what must load after it. */
    effectiveOrder: number;
    /** Not attempted: a hard dependency is not `ok` (`needs-dependencies`). */
    blocked: boolean;
    /** Every declared dependency with its static status. */
    dependencies: QdPluginDependencyState[];
    /** Ids of the plugins that hard-require it (by id or through a capability it provides). */
    dependents: string[];
}

/** The load order and the static status of every dependency. */
export interface QdPluginResolution {
    /** Ids in load order (only the plugins attempted). */
    order: string[];
    /** The same, as indexes into the input (ids may repeat). */
    indexes: number[];
    /** Per input index. */
    plugins: QdPluginResolved[];
    /** Id -> effective order. */
    effectiveOrder: Record<string, number>;
    /** Id -> its hard dependencies that are not `ok` (the plugins not attempted). */
    blocked: Record<string, QdPluginDependencyState[]>;
}

/** The default load order (`QD_PLUGIN_LOAD_ORDER.DEFAULT`). */
const DEFAULT_ORDER = 50;

/** `contacts >=1.2` (no range for `*`). */
function named(id: string, range: string | undefined): string {
    return range && range !== '*' ? `${id} ${range}` : id;
}

/** The one line for people of a dependency that is not ok. */
export function pluginDependencyMessage(d: QdPluginDependencyState): string {
    const what = d.kind === 'capability' ? `a plugin that provides ${d.id}` : named(d.id, d.range);
    switch (d.status) {
        case 'missing':
            return d.kind === 'capability' ? `needs ${what}: none is installed` : `needs ${what}: not installed`;
        case 'incompatible':
            return `needs ${what}: ${d.version ?? 'an unknown version'} is installed`;
        case 'cycle':
            return `needs ${what}, which needs it too (a cycle)`;
        case 'not-loaded':
            return `needs ${what}: it did not load`;
        case 'invalid':
            return `invalid dependency: ${d.id}`;
        default:
            return `${what}: ok`;
    }
}

/** The dependencies that block a plugin: its hard ones (requires, capabilities) that are not `ok`; never an optional one. */
export function blockingPluginDependencies(dependencies: readonly QdPluginDependencyState[]): QdPluginDependencyState[] {
    return dependencies.filter((d) => d.kind !== 'optional' && d.status !== 'ok');
}

/**
 * `contacts (missing), messaging >=1.2 (found 1.1.0)`: the problems that block a plugin in one line (logs, the
 * command); optional dependencies are never listed.
 */
export function pluginDependencyProblems(dependencies: readonly QdPluginDependencyState[]): string {
    return blockingPluginDependencies(dependencies)
        .map((d) => `${named(d.id, d.range)} (${d.status === 'incompatible' ? `found ${d.version ?? 'unknown'}` : d.status})`)
        .join(', ');
}

function state(entry: QdPluginDependencyEntry, status: QdPluginDependencyStatus, extra: Partial<QdPluginDependencyState> = {}): QdPluginDependencyState {
    const d: QdPluginDependencyState = {
        kind: entry.kind,
        id: entry.id,
        ...(entry.kind !== 'capability' ? { range: entry.range } : {}),
        ...(entry.order ? { order: entry.order } : {}),
        status,
        ...extra,
    };
    if (status !== 'ok' && !d.message) d.message = status === 'invalid' && entry.invalid ? entry.invalid : pluginDependencyMessage(d);
    return d;
}

/**
 * The load order of plugins with their dependencies (section 3 of the design):
 * 1. index the plugins and the host's packages (id -> plugin, capability -> providers);
 * 2. check every dependency statically: `missing`, `incompatible`, `invalid` (a hard one blocks the plugin);
 * 3. cycles over the hard edges: every member is blocked with `cycle`; an optional edge that would close one is ignored;
 * 4. effective order: the minimum of a plugin's own order and the effective order of what must load after it;
 * 5. a stable topological sort: by effective order, code before marketplace, then input order, repeatedly taking the
 *    first plugin whose predecessors are placed. Without declarations this is exactly the order by `order`.
 * A plugin that requires a blocked one is not blocked here: it becomes `not-loaded` at load time
 * ({@link pluginDependenciesAtLoad}).
 */
export function resolvePluginDependencies(plugins: readonly QdPluginGraphNode[], host: readonly QdPluginGraphHost[] = []): QdPluginResolution {
    const n = plugins.length;
    const ids = plugins.map((p) => p.id);
    const orders = plugins.map((p) => (typeof p.order === 'number' && Number.isFinite(p.order) ? p.order : DEFAULT_ORDER));
    const index = new Map<string, number>();
    ids.forEach((id, i) => {
        if (!index.has(id)) index.set(id, i);
    });
    const hostById = new Map<string, QdPluginGraphHost>();
    for (const h of host) if (!index.has(h.id) && !hostById.has(h.id)) hostById.set(h.id, h);
    const declared = plugins.map((p) => normalizePluginDependencies(p));
    // capability -> provider ids (plugins in input order, then host packages)
    const providers = new Map<string, string[]>();
    const provide = (cap: string, id: string) => {
        const list = providers.get(cap) ?? [];
        if (!list.includes(id)) list.push(id);
        providers.set(cap, list);
    };
    plugins.forEach((p, i) => [p.id, ...declared[i].provides].forEach((cap) => provide(cap, p.id)));
    for (const id of hostById.keys()) provide(id, id);

    // 2. Static check; the hard edges (from -> to: `from` loads first) between plugins (the host's are loaded already)
    const entries = plugins.map((p, i) => pluginDependencyEntries(p.id, declared[i]));
    const deps: QdPluginDependencyState[][] = [];
    const hard: Array<Array<{ from: number; to: number; dep: number }>> = plugins.map(() => []);
    const optionalEdges: Array<{ from: number; to: number }> = [];
    for (let i = 0; i < n; i++) {
        const list: QdPluginDependencyState[] = [];
        entries[i].forEach((e, k) => {
            if (e.invalid) {
                list.push(state(e, 'invalid'));
                return;
            }
            if (e.kind === 'capability') {
                const by = (providers.get(e.id) ?? []).filter((id) => id !== ids[i]);
                if (by.length === 0) {
                    list.push(state(e, 'missing'));
                    return;
                }
                list.push(state(e, 'ok', { providedBy: by }));
                for (const id of by) {
                    const j = index.get(id);
                    if (j !== undefined) hard[i].push({ from: j, to: i, dep: k });
                }
                return;
            }
            const j = index.get(e.id);
            const found = j !== undefined ? plugins[j].version : hostById.get(e.id)?.version;
            if (j === undefined && !hostById.has(e.id)) {
                list.push(state(e, 'missing'));
                return;
            }
            const version = found !== undefined ? { version: normalizePluginVersion(found) } : {};
            if (!satisfiesPluginVersionRange(found, e.range)) {
                list.push(state(e, 'incompatible', version));
                return;
            }
            list.push(state(e, 'ok', version));
            if (j === undefined) return;
            if (e.kind === 'optional') optionalEdges.push({ from: j, to: i });
            else if (e.order === 'before') hard[i].push({ from: i, to: j, dep: k });
            else hard[i].push({ from: j, to: i, dep: k });
        });
        deps.push(list);
    }

    // 3. Cycles (strongly connected components of the hard edges)
    const succ: number[][] = plugins.map(() => []);
    for (const list of hard) for (const e of list) if (!succ[e.from].includes(e.to)) succ[e.from].push(e.to);
    const component = stronglyConnected(n, succ);
    for (let i = 0; i < n; i++) {
        for (const e of hard[i]) {
            const other = e.from === i ? e.to : e.from;
            if (other !== i && component[other] === component[i]) {
                const d = deps[i][e.dep];
                if (d.status === 'ok') deps[i][e.dep] = { ...d, status: 'cycle', message: pluginDependencyMessage({ ...d, status: 'cycle' }) };
            }
        }
    }
    const blocked = deps.map((list) => list.some((d) => d.kind !== 'optional' && d.status !== 'ok'));

    // The ordering graph of the plugins attempted: hard edges, then the optional edges that close no cycle
    const after: number[][] = plugins.map(() => []);
    const before: number[][] = plugins.map(() => []);
    const link = (from: number, to: number) => {
        if (after[from].includes(to)) return;
        after[from].push(to);
        before[to].push(from);
    };
    for (const list of hard) for (const e of list) if (!blocked[e.from] && !blocked[e.to]) link(e.from, e.to);
    for (const e of optionalEdges) if (!blocked[e.from] && !blocked[e.to] && !reaches(after, e.to, e.from)) link(e.from, e.to);

    // 4. Effective order
    const effective: number[] = [...orders];
    const done = new Array<boolean>(n).fill(false);
    const visit = (i: number): number => {
        if (done[i]) return effective[i];
        done[i] = true;
        for (const j of after[i]) effective[i] = Math.min(effective[i], visit(j));
        return effective[i];
    };
    for (let i = 0; i < n; i++) visit(i);

    // 5. Stable topological sort
    const rank = (i: number) => (plugins[i].source === 'marketplace' ? 1 : 0);
    const queue = plugins
        .map((_, i) => i)
        .filter((i) => !blocked[i])
        .sort((a, b) => effective[a] - effective[b] || rank(a) - rank(b) || a - b);
    const placed = new Array<boolean>(n).fill(false);
    const indexes: number[] = [];
    while (queue.length) {
        let k = queue.findIndex((i) => before[i].every((j) => placed[j]));
        // Cannot happen (cycles are blocked); kept total: the first one
        if (k < 0) k = 0;
        const [i] = queue.splice(k, 1);
        placed[i] = true;
        indexes.push(i);
    }

    // Dependents: who hard-requires a plugin (by id, or a capability it provides)
    const dependents: string[][] = plugins.map(() => []);
    for (let i = 0; i < n; i++) {
        for (const d of deps[i]) {
            if (d.kind === 'optional') continue;
            const targets = d.kind === 'capability' ? (d.providedBy ?? []) : [d.id];
            for (const id of targets) {
                const j = index.get(id);
                if (j !== undefined && j !== i && !dependents[j].includes(ids[i])) dependents[j].push(ids[i]);
            }
        }
    }

    const resolved: QdPluginResolved[] = plugins.map((p, i) => ({ id: p.id, effectiveOrder: effective[i], blocked: blocked[i], dependencies: deps[i], dependents: dependents[i] }));
    const effectiveOrder: Record<string, number> = {};
    const blockedById: Record<string, QdPluginDependencyState[]> = {};
    resolved.forEach((r) => {
        if (!(r.id in effectiveOrder)) effectiveOrder[r.id] = r.effectiveOrder;
        if (r.blocked && !(r.id in blockedById)) blockedById[r.id] = r.dependencies.filter((d) => d.kind !== 'optional' && d.status !== 'ok');
    });
    return { order: indexes.map((i) => ids[i]), indexes, plugins: resolved, effectiveOrder, blocked: blockedById };
}

/** True when `to` is reachable from `from`. */
function reaches(edges: number[][], from: number, to: number): boolean {
    const seen = new Set<number>([from]);
    const stack = [from];
    while (stack.length) {
        const i = stack.pop()!;
        if (i === to) return true;
        for (const j of edges[i]) {
            if (!seen.has(j)) {
                seen.add(j);
                stack.push(j);
            }
        }
    }
    return false;
}

/** Tarjan's strongly connected components (iterative): the component id of each node. */
function stronglyConnected(n: number, succ: number[][]): number[] {
    const indexOf = new Array<number>(n).fill(-1);
    const low = new Array<number>(n).fill(0);
    const onStack = new Array<boolean>(n).fill(false);
    const component = new Array<number>(n).fill(-1);
    const stack: number[] = [];
    let counter = 0;
    let components = 0;
    for (let root = 0; root < n; root++) {
        if (indexOf[root] >= 0) continue;
        const work: Array<{ node: number; next: number }> = [{ node: root, next: 0 }];
        indexOf[root] = low[root] = counter++;
        stack.push(root);
        onStack[root] = true;
        while (work.length) {
            const top = work[work.length - 1];
            const { node } = top;
            if (top.next < succ[node].length) {
                const w = succ[node][top.next++];
                if (indexOf[w] < 0) {
                    indexOf[w] = low[w] = counter++;
                    stack.push(w);
                    onStack[w] = true;
                    work.push({ node: w, next: 0 });
                } else if (onStack[w]) low[node] = Math.min(low[node], indexOf[w]);
                continue;
            }
            if (low[node] === indexOf[node]) {
                let w: number;
                do {
                    w = stack.pop()!;
                    onStack[w] = false;
                    component[w] = components;
                } while (w !== node);
                components++;
            }
            work.pop();
            if (work.length) {
                const parent = work[work.length - 1].node;
                low[parent] = Math.min(low[parent], low[node]);
            }
        }
    }
    return component;
}

/**
 * The dependencies of a plugin about to load (step 6): a hard dependency `ok` statically must be loaded by now (a
 * host package always is); one that is not (failed, needs configuration or dependencies, skipped) becomes
 * `not-loaded`. A `before` dependency loads after the plugin and a capability needs one loaded provider.
 * `isLoaded(id)` tells whether a plugin of this start is loaded (false for one not attempted yet).
 */
export function pluginDependenciesAtLoad(
    dependencies: readonly QdPluginDependencyState[],
    isLoaded: (id: string) => boolean,
    isHost: (id: string) => boolean,
): QdPluginDependencyState[] {
    return dependencies.map((d) => {
        if (d.status !== 'ok' || d.kind === 'optional' || d.order === 'before') return d;
        const targets = d.kind === 'capability' ? (d.providedBy ?? []) : [d.id];
        if (targets.some((id) => isHost(id) || isLoaded(id))) return d;
        const notLoaded: QdPluginDependencyState = { ...d, status: 'not-loaded' };
        return { ...notLoaded, message: pluginDependencyMessage(notLoaded) };
    });
}
