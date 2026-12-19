/**
 * The one-time upgrade of definitions saved before data providers existed: a dataset's `source.kind` (`query`, `builder`,
 * `handler`) becomes a provider (`data-explorer` or `code`). Applied when a store reads a definition, on import and,
 * tolerantly, on every save input. A definition already in the new shape is returned as it is.
 */
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** One dataset source in the old shape to the new one; anything else is returned unchanged. */
export function upgradeSource(source: unknown): unknown {
    if (!isObject(source) || typeof source.kind !== 'string' || 'provider' in source) return source;
    const { kind, ...rest } = source;
    switch (kind) {
        case 'query':
            return { provider: 'data-explorer', ...rest };
        case 'builder':
            return { provider: 'data-explorer', ...rest };
        case 'handler': {
            const { handler, ...others } = rest;
            return { provider: 'code', source: handler, ...others };
        }
        default:
            return source;
    }
}

/** A definition with its datasets' sources in the provider shape (a copy; the input is not changed). */
export function upgradeDefinition<T>(definition: T): T {
    if (!isObject(definition) || !Array.isArray(definition.datasets)) return definition;
    let changed = false;
    const datasets = definition.datasets.map((ds: unknown) => {
        if (!isObject(ds)) return ds;
        const source = upgradeSource(ds.source);
        if (source === ds.source) return ds;
        changed = true;
        return { ...ds, source };
    });
    return changed ? ({ ...definition, datasets } as T) : definition;
}
