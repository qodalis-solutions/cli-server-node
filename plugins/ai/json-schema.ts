/** A small JSON Schema check for the answers of `AiService.complete` (type, properties, required, items, enum, const, bounds, additionalProperties): the reason an answer does not fit, or undefined. */

const typeOf = (value: unknown): string => (value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value);

function matchesType(value: unknown, type: string): boolean {
    if (type === 'integer') return typeof value === 'number' && Number.isInteger(value);
    return typeOf(value) === type;
}

/** The reason `value` does not fit `schema` (a path and what is wrong), or undefined when it does. */
export function schemaProblem(schema: unknown, value: unknown, path = '$'): string | undefined {
    if (!schema || typeof schema !== 'object') return undefined;
    const s = schema as Record<string, unknown>;
    if (s.type !== undefined) {
        const types = Array.isArray(s.type) ? (s.type as string[]) : [s.type as string];
        if (!types.some((t) => matchesType(value, t))) return `${path}: expected ${types.join(' or ')}, got ${typeOf(value)}`;
    }
    if (Array.isArray(s.enum) && !s.enum.some((e) => JSON.stringify(e) === JSON.stringify(value))) return `${path}: not one of the allowed values`;
    if ('const' in s && JSON.stringify(s.const) !== JSON.stringify(value)) return `${path}: not the allowed value`;
    if (typeof value === 'number') {
        if (typeof s.minimum === 'number' && value < s.minimum) return `${path}: below ${s.minimum}`;
        if (typeof s.maximum === 'number' && value > s.maximum) return `${path}: above ${s.maximum}`;
    }
    if (typeof value === 'string') {
        if (typeof s.minLength === 'number' && value.length < s.minLength) return `${path}: shorter than ${s.minLength}`;
        if (typeof s.maxLength === 'number' && value.length > s.maxLength) return `${path}: longer than ${s.maxLength}`;
    }
    if (Array.isArray(value)) {
        if (typeof s.minItems === 'number' && value.length < s.minItems) return `${path}: fewer than ${s.minItems} items`;
        if (typeof s.maxItems === 'number' && value.length > s.maxItems) return `${path}: more than ${s.maxItems} items`;
        if (s.items) for (const [i, item] of value.entries()) {
            const problem = schemaProblem(s.items, item, `${path}[${i}]`);
            if (problem) return problem;
        }
    }
    if (value && typeof value === 'object' && !Array.isArray(value)) {
        const object = value as Record<string, unknown>;
        for (const key of Array.isArray(s.required) ? (s.required as string[]) : []) if (!(key in object)) return `${path}: missing ${key}`;
        const properties = (s.properties ?? {}) as Record<string, unknown>;
        for (const [key, item] of Object.entries(object)) {
            if (key in properties) {
                const problem = schemaProblem(properties[key], item, `${path}.${key}`);
                if (problem) return problem;
            } else if (s.additionalProperties === false) return `${path}: unexpected ${key}`;
        }
    }
    return undefined;
}
