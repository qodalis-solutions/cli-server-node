import { matchesText, normalizeEventAudience, schemaFromSample,
    typedSchema, type CliEventDeclaration, type CliNormalizedDeclaration } from '@qodalis/cli-server-abstractions';

/** The plugin service name of the catalog (`builder.pluginServices`). */
export const EVENTS_CATALOG_SERVICE = 'events.catalog';

export type CliCatalogEntry = CliNormalizedDeclaration & { source: string; custom?: boolean };

/**
 * The event types the core and the plugins publish. A type has one source: declaring it again from the same source is
 * ignored (a plugin mounted twice), from another source throws.
 */
export class CliEventCatalog {
    private readonly entries = new Map<string, CliCatalogEntry>();
    private readonly warned = new Set<string>();

    constructor(private readonly warn: (message: string) => void = () => undefined) {}

    /** Removes a type (a custom one). */
    remove(type: string): void {
        this.entries.delete(type);
    }

    /** Declares the events of `source` (a plugin id, `core` for the server itself). Nothing is added when one entry fails. */
    add(source: string, entries: readonly CliEventDeclaration[], options: { custom?: boolean } = {}): void {
        const fresh: CliCatalogEntry[] = [];
        for (const entry of entries) {
            if (!entry || typeof entry.type !== 'string' || !entry.type) throw new Error(`invalid event declaration from ${source}`);
            const known = this.entries.get(entry.type);
            if (known && known.source !== source) {
                throw new Error(`event type ${entry.type} is declared by both ${known.source} and ${source}`);
            }
            if (known) continue;
            const { audience, deprecated } = normalizeEventAudience(entry);
            if (deprecated && !this.warned.has(source)) {
                this.warned.add(source);
                this.warn(`the event declarations of ${source} use the old form (permission, or no audience): write audience: 'internal' | 'authenticated' | { permission } | { user: true }; ${entry.type} is ${typeof audience === 'string' ? audience : JSON.stringify(audience)}`);
            }
            const { permission: _old, ...rest } = entry;
            // An internal type has no data on the wire; any other without a schema gets the fields of its sample
            const schema = rest.schema ? typedSchema(rest.schema, rest.sample) : audience === 'internal' ? undefined : schemaFromSample(rest.sample);
            if (!rest.schema && audience !== 'internal' && !this.warned.has(`schema:${source}`)) {
                this.warned.add(`schema:${source}`);
                this.warn(`${source} declares ${entry.type} without a schema: only the keys of its sample leave the server; write a schema`);
            }
            fresh.push({ ...rest, audience, ...(schema ? { schema } : {}), source, ...(options.custom ? { custom: true } : {}) });
        }
        for (const entry of fresh) this.entries.set(entry.type, entry);
    }

    /** Every declaration, sorted by type. */
    all(): CliCatalogEntry[] {
        return [...this.entries.values()].sort((a, b) => (a.type < b.type ? -1 : a.type > b.type ? 1 : 0));
    }

    find(type: string): CliCatalogEntry | undefined {
        return this.entries.get(type);
    }

    /** The declarations whose type or description contains `q` (case-insensitive), sorted by type. */
    search(q?: unknown): CliCatalogEntry[] {
        return this.all().filter((e) => matchesText(q, e.type, e.description));
    }
}
