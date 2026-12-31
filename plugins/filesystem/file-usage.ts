/** One place a file is used. */
export interface FileUsage {
    /** The plugin that uses it (`site`, `content`, ...). */
    plugin: string;
    /** What it is used for, for a person (`Site Blog: 3 pages`). */
    label: string;
    /** Where to see it (a Console route). */
    link?: string;
}

/** Who is asking, as far as a provider needs to decide what it may show: absent means trusted code (the server itself), which sees everything. */
export interface FileUsageCaller {
    can(permission: string): boolean;
}

/** What a plugin tells the filesystem plugin about the files it links to. */
export interface FileUsageProvider {
    plugin: string;
    /** Where each of the files is used (a path without usage may be left out of the map). */
    usages(paths: string[], caller?: FileUsageCaller): Promise<Map<string, FileUsage[]>>;
    /** The usages of every file below `folder` (a prefix query); without it the filesystem API walks the folder and asks `usages`. */
    usagesUnder?(folder: string, caller?: FileUsageCaller): Promise<Map<string, FileUsage[]>>;
    /** A used file was moved or renamed: follow it. */
    onMoved?(from: string, to: string): Promise<void> | void;
    /** A used file was deleted. */
    onRemoved?(path: string): Promise<void> | void;
    /** A used file was overwritten. */
    onChanged?(path: string): Promise<void> | void;
}

const KEY = Symbol.for('qodalis.file-usage-registry');

/** The registry of {@link FileUsageProvider}s. */
export class FileUsageRegistry {
    private readonly providers: FileUsageProvider[] = [];

    /** Adds a provider (one per plugin id: a second one replaces the first). Returns the function that removes it. */
    register(provider: FileUsageProvider): () => void {
        const at = this.providers.findIndex((p) => p.plugin === provider.plugin);
        if (at >= 0) this.providers.splice(at, 1);
        this.providers.push(provider);
        return () => {
            const i = this.providers.indexOf(provider);
            if (i >= 0) this.providers.splice(i, 1);
        };
    }

    list(): readonly FileUsageProvider[] {
        return this.providers;
    }

    get size(): number {
        return this.providers.length;
    }
}

/** The registry of this process (shared by every copy of the package, so plugins loaded at runtime find it). */
export function getFileUsageRegistry(): FileUsageRegistry {
    const holder = globalThis as unknown as Record<symbol, FileUsageRegistry | undefined>;
    return (holder[KEY] ??= new FileUsageRegistry());
}

/** Registers a plugin's usage provider with the registry of the process. Returns the function that removes it. */
export function registerFileUsageProvider(provider: FileUsageProvider): () => void {
    return getFileUsageRegistry().register(provider);
}
