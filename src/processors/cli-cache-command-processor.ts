import {
    CliCommandParameterDescriptor,
    CliCommandProcessor,
    CliProcessCommand,
    col,
    getPositionals,
    hasCliPermission,
    type ICliCommandProcessor,
    type ICliOutput,
} from '@qodalis/cli-server-abstractions';
import { type CliCache, isPrivateCacheKey } from '../cache/cli-cache';
import { getCliCaller } from '../auth/cli-caller';

const READ = 'cache:read';
const MANAGE = 'cache:manage';

const fail = (out: ICliOutput, message: string): number => {
    out.error(`Error: ${message}`);
    return 1;
};
const text = (command: CliProcessCommand, name: string): string | undefined => (typeof command.args?.[name] === 'string' && command.args[name] ? (command.args[name] as string) : undefined);
const intArg = (command: CliProcessCommand, name: string, fallback: number, max: number): number => {
    const raw = command.args?.[name];
    const n = typeof raw === 'number' ? raw : typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : NaN;
    return Number.isInteger(n) && n >= 1 && n <= max ? n : fallback;
};
const printable = (value: unknown): string => String(value ?? '').replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ');
const holds = (permission: string): boolean => {
    const caller = getCliCaller();
    return !caller || hasCliPermission(caller.permissions, permission);
};
const namespaceParam = new CliCommandParameterDescriptor('namespace', 'Only this namespace (the text of a key before the first `:`)', false, 'string');
const storeParam = new CliCommandParameterDescriptor('store', 'The cache to use: main (default), memory (two-level mode) or local', false, 'string');
/** The cache a command names with `--store`; fails with `unknown store` for another name. */
const storeOf = (cache: CliCache, command: CliProcessCommand, out: ICliOutput): CliCache | undefined => {
    const id = text(command, 'store') ?? 'main';
    const found = cache.forStore(id);
    if (!found) out.error(`Error: unknown store ${printable(id)}: the stores of this server are ${cache.storeIds().join(', ')}`);
    return found;
};
const percent = (hits: number, misses: number): string => (hits + misses === 0 ? '' : `${Math.round((hits / (hits + misses)) * 100)}%`);

class CacheStatsProcessor extends CliCommandProcessor {
    command = 'stats';
    description = 'The cache: backend, size and the counters of each namespace';
    requiredPermissions = [READ];
    parameters = [namespaceParam, storeParam];
    constructor(private readonly cache: CliCache) {
        super();
    }
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        const target = storeOf(this.cache, command, out);
        if (!target) return 1;
        const stats = await target.statistics();
        const only = text(command, 'namespace');
        out.info(`Backend ${stats.backend} (${stats.shared ? 'shared by the copies' : 'this copy only'}), ${stats.entries} entries, ${stats.bytes} bytes${stats.maxEntries ? `, limits ${stats.maxEntries} entries / ${stats.maxBytes} bytes` : ''}, default ttl ${stats.defaultTtl} s`);
        const rows = stats.namespaces.filter((n) => !only || n.name === only);
        const registered = !only && !text(command, 'store') ? this.cache.registeredStats() : [];
        if (rows.length) {
            out.table(
                rows.map((n) => [n.name, n.entries, n.bytes, n.hits, n.misses, percent(n.hits, n.misses), n.sets, n.evictions, n.rejected]),
                [col.code('Namespace'), col.number('Entries'), col.number('Bytes'), col.number('Hits'), col.number('Misses'), col.text('Hit rate'), col.number('Sets'), col.number('Evictions'), col.number('Rejected')],
            );
        }
        if (registered.length) {
            out.info('Kept in this process (registered by plugins, this copy only):');
            out.table(
                registered.map((r) => [r.id, printable(r.title ?? ''), r.entries, r.bytes, percent(r.hits, r.misses), r.canClear ? 'yes' : '']),
                [col.code('Name'), col.text('What'), col.number('Entries'), col.number('Bytes'), col.text('Hit rate'), col.text('Clearable')],
            );
        }
        return 0;
    }
}

class CacheKeysProcessor extends CliCommandProcessor {
    command = 'keys';
    description = 'Lists cache keys (sorted, paged)';
    requiredPermissions = [READ];
    parameters = [
        namespaceParam,
        new CliCommandParameterDescriptor('q', 'Only keys containing this text', false, 'string'),
        new CliCommandParameterDescriptor('page', 'Page, from 1', false, 'number', undefined, 1),
        new CliCommandParameterDescriptor('size', 'Rows per page (1 to 100)', false, 'number', undefined, 20),
        storeParam,
    ];
    constructor(private readonly cache: CliCache) {
        super();
    }
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        const page = intArg(command, 'page', 1, 1_000_000);
        const size = intArg(command, 'size', 20, 100);
        const target = storeOf(this.cache, command, out);
        if (!target) return 1;
        const result = await target.keys(text(command, 'namespace'), text(command, 'q') ?? '', page, size);
        if (!result.items.length) {
            out.info(target.store.lists ? 'No keys.' : `The ${target.store.name} backend cannot list keys.`);
            return 0;
        }
        out.table(
            result.items.map((k) => [printable(k.key), k.bytes, k.expiresAt, k.tags.map(printable).join(', ')]),
            [col.code('Key'), col.number('Bytes'), col.text('Expires'), col.text('Tags')],
        );
        out.info(`${result.total} key(s), page ${page}`);
        return 0;
    }
}

class CacheGetProcessor extends CliCommandProcessor {
    command = 'get';
    description = 'Shows one cache entry with its value (needs cache:manage)';
    requiredPermissions = [MANAGE];
    parameters = [new CliCommandParameterDescriptor('key', 'The key', true, 'string'), storeParam];
    constructor(private readonly cache: CliCache) {
        super();
    }
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        const key = text(command, 'key') ?? getPositionals(command)[0];
        if (!key) return fail(out, 'usage: cache get <key>');
        const target = storeOf(this.cache, command, out);
        if (!target) return 1;
        let entry;
        try {
            entry = await target.entry(key);
        } catch (err) {
            return fail(out, (err as Error).message);
        }
        if (!entry) return fail(out, `no cache entry ${printable(key)}`);
        if (isPrivateCacheKey(entry.key)) return out.info(`${printable(entry.key)}: private, ${entry.bytes} bytes; its value is never shown`), 0;
        out.info(`${printable(entry.key)}: ${entry.bytes} bytes, expires ${entry.expiresAt}${entry.tags.length ? `, tags ${entry.tags.map(printable).join(', ')}` : ''}`);
        if (isPrivateCacheKey(entry.key)) return out.info('private: an answer kept for one token; its value is never shown'), 0;
        out.text(printable(entry.value.length > 4096 ? `${entry.value.slice(0, 4096)} ...` : entry.value));
        return 0;
    }
}

class CacheClearProcessor extends CliCommandProcessor {
    command = 'clear';
    description = 'Deletes cache entries: one key, a tag, a namespace or everything';
    requiredPermissions = [MANAGE];
    parameters = [
        new CliCommandParameterDescriptor('key', 'One key', false, 'string'),
        new CliCommandParameterDescriptor('tag', 'Every entry with this tag', false, 'string'),
        new CliCommandParameterDescriptor('namespace', 'Every entry of this namespace', false, 'string'),
        new CliCommandParameterDescriptor('all', 'Everything', false, 'boolean'),
        new CliCommandParameterDescriptor('registered', 'Empty a cache a plugin keeps in its own process (see `cache stats`), on this copy only', false, 'string'),
        new CliCommandParameterDescriptor('yes', 'Confirm', false, 'boolean', ['y']),
        storeParam,
    ];
    constructor(
        private readonly cache: CliCache,
        private readonly audit: (details: string) => void,
    ) {
        super();
    }
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        const key = text(command, 'key');
        const tag = text(command, 'tag');
        const namespace = text(command, 'namespace');
        const all = command.args?.all === true;
        const registered = text(command, 'registered');
        if ([key, tag, namespace, all || undefined, registered].filter((v) => v !== undefined).length !== 1) return fail(out, 'give exactly one of --key, --tag, --namespace, --all and --registered');
        if (!command.args?.yes) return fail(out, 'this deletes cache entries: add --yes to confirm');
        if (registered) {
            const found = this.cache.registered(registered);
            if (!found) return fail(out, `no registered cache ${printable(registered)}`);
            if (!found.clear) return fail(out, `the cache ${printable(registered)} cannot be cleared`);
            const before = this.cache.registeredStats().find((s) => s.id === registered)?.entries ?? 0;
            try {
                await found.clear();
            } catch (err) {
                return fail(out, `clearing ${printable(registered)} failed: ${(err as Error).message}`);
            }
            const cleared = Math.max(0, before - (this.cache.registeredStats().find((s) => s.id === registered)?.entries ?? 0));
            this.audit(`registered ${registered} (this copy only): ${cleared} cleared`);
            out.success(`Cleared ${printable(registered)}: ${cleared} entr${cleared === 1 ? 'y' : 'ies'} on this copy.`);
            return 0;
        }
        const target = storeOf(this.cache, command, out);
        if (!target) return 1;
        let deleted: number;
        let what: string;
        try {
            if (key) [deleted, what] = [(await target.delete(key)) ? 1 : 0, `key ${key}`];
            else if (tag) [deleted, what] = [await target.deleteByTag(tag), `tag ${tag}`];
            else if (namespace) [deleted, what] = [await target.clearNamespace(namespace), `namespace ${namespace}`];
            else [deleted, what] = [await target.clearAll(), 'everything'];
            if (text(command, 'store') && text(command, 'store') !== 'main') what = `store ${text(command, 'store')}, ${what}`;
        } catch (err) {
            return fail(out, (err as Error).message);
        }
        this.audit(`${what}: ${deleted} deleted`);
        out.success(`Deleted ${deleted} cache entr${deleted === 1 ? 'y' : 'ies'} (${printable(what)}).`);
        return 0;
    }
}

/** `cache`: stats, keys, get and clear (contract section 14). Reading needs `cache:read`, `get` and `clear` need `cache:manage`. */
export class CliCacheCommandProcessor extends CliCommandProcessor {
    command = 'cache';
    description = 'The server cache: size and counters, keys, one entry, clearing';
    module = 'cache';
    icon = '🗄️';
    processors: ICliCommandProcessor[];
    private readonly stats: CacheStatsProcessor;

    constructor(cache: CliCache, audit: (details: string) => void) {
        super();
        this.stats = new CacheStatsProcessor(cache);
        this.processors = [this.stats, new CacheKeysProcessor(cache), new CacheGetProcessor(cache), new CacheClearProcessor(cache, audit)];
    }

    /** Without a sub-command: the stats (the root has no permission of its own, so it is checked here). */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        if (!holds(READ)) return fail(out, `forbidden: missing permission ${READ}`);
        return this.stats.handleOutputAsync(command, out);
    }
}
