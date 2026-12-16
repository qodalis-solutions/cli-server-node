import { ContentError } from './model';

export type Json = Record<string, unknown>;

export function isObject(value: unknown): value is Json {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A string field: undefined when absent, null when null, else the trimmed text within `max` (400 naming the field). */
export function text(body: Json, field: string, max: number, options: { required?: boolean; keepWhitespace?: boolean } = {}): string | null | undefined {
    const value = body[field];
    if (value === undefined) {
        if (options.required) throw new ContentError(`${field} is required`, 400, field);
        return undefined;
    }
    if (value === null) {
        if (options.required) throw new ContentError(`${field} is required`, 400, field);
        return null;
    }
    if (typeof value !== 'string') throw new ContentError(`${field} must be a string`, 400, field);
    // NUL cannot be stored by PostgreSQL (text) and means nothing in a title or a body: dropped
    const clean = value.replace(/\u0000/g, '');
    const result = options.keepWhitespace ? clean : clean.trim();
    if (options.required && result.trim() === '') throw new ContentError(`${field} is required`, 400, field);
    if (result.length > max) throw new ContentError(`${field} is longer than ${max} characters`, 400, field);
    return result === '' && !options.keepWhitespace ? null : result;
}

export function oneOf<T extends string>(body: Json, field: string, allowed: readonly T[]): T | undefined {
    const value = body[field];
    if (value === undefined || value === null) return undefined;
    if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value)) throw new ContentError(`${field} must be one of: ${allowed.join(', ')}`, 400, field);
    return value as T;
}

export function boolean(body: Json, field: string): boolean | undefined {
    const value = body[field];
    if (value === undefined || value === null) return undefined;
    if (typeof value !== 'boolean') throw new ContentError(`${field} must be true or false`, 400, field);
    return value;
}

export function integer(body: Json, field: string, min: number, max: number): number | undefined {
    const value = body[field];
    if (value === undefined || value === null) return undefined;
    if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) throw new ContentError(`${field} must be a whole number from ${min} to ${max}`, 400, field);
    return value;
}

export function stringList(body: Json, field: string, options: { maxItems: number; maxLength: number; lower?: boolean }): string[] | undefined {
    const value = body[field];
    if (value === undefined) return undefined;
    if (value === null) return [];
    if (!Array.isArray(value)) throw new ContentError(`${field} must be a list of strings`, 400, field);
    if (value.length > options.maxItems) throw new ContentError(`${field} has more than ${options.maxItems} items`, 400, field);
    const out: string[] = [];
    for (const item of value) {
        if (typeof item !== 'string') throw new ContentError(`${field} must be a list of strings`, 400, field);
        let t = item.trim();
        if (!t) continue;
        if (t.length > options.maxLength) throw new ContentError(`${field} has an item longer than ${options.maxLength} characters`, 400, field);
        if (options.lower) t = t.toLowerCase();
        // Duplicates ignoring case are dropped (the first spelling stays): a case-insensitive database would refuse them
        if (!out.some((o) => o.toLowerCase() === t.toLowerCase())) out.push(t);
    }
    return out;
}

const TAXONOMY_KEY = /^[A-Za-z0-9_-]{1,50}$/;

/** `{ taxonomy: [values] }`: keys lowercase `[a-z0-9_-]`, values trimmed, unique, 1..200 characters. */
export function terms(body: Json, field: string): Record<string, string[]> | undefined {
    const value = body[field];
    if (value === undefined) return undefined;
    if (value === null) return {};
    if (!isObject(value)) throw new ContentError(`${field} must be an object of taxonomies`, 400, field);
    const out: Record<string, string[]> = {};
    const keys = Object.keys(value);
    if (keys.length > 50) throw new ContentError(`${field} has more than 50 taxonomies`, 400, field);
    for (const key of keys) {
        if (!TAXONOMY_KEY.test(key)) throw new ContentError(`${field}: invalid taxonomy name "${key}"`, 400, field);
        const list = stringList({ v: value[key] }, 'v', { maxItems: 200, maxLength: 200 });
        if (list === undefined) continue;
        if (list.length > 0) {
            const k = key.toLowerCase();
            const merged = out[k] ?? [];
            for (const item of list) if (!merged.some((m) => m.toLowerCase() === item.toLowerCase())) merged.push(item);
            out[k] = merged;
        }
    }
    return out;
}

const LANGUAGE = /^[A-Za-z]{2,8}(-[A-Za-z0-9]{1,8})*$/;
export function language(value: string | null | undefined, field = 'language'): string | undefined {
    if (value === undefined || value === null) return undefined;
    if (!LANGUAGE.test(value)) throw new ContentError(`${field} must be a language tag such as en or pt-BR`, 400, field);
    return value;
}

export function httpUrl(value: string | null | undefined, field: string): string | null | undefined {
    if (value === undefined || value === null) return value;
    try {
        const u = new URL(value);
        if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error();
    } catch {
        throw new ContentError(`${field} must be an http or https URL`, 400, field);
    }
    return value;
}

export function pageParams(query: Record<string, unknown>, maxSize = 100, defaultSize = 20): { page: number; size: number; skip: number } {
    const read = (name: string, fallback: number, max: number): number => {
        const raw = query[name];
        if (raw === undefined || raw === '') return fallback;
        const n = typeof raw === 'number' ? raw : typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : NaN;
        if (!Number.isInteger(n) || n < 1) throw new ContentError(`${name} must be a whole number of at least 1`, 400, name);
        // A size over the limit is refused, not clamped
        if (n > max && name === 'size') throw new ContentError(`size must be between 1 and ${max}`, 400, name);
        return Math.min(n, max);
    };
    const page = read('page', 1, 1_000_000);
    const size = read('size', defaultSize, maxSize);
    return { page, size, skip: (page - 1) * size };
}

/** An integer, or null (explicit null clears it); undefined when absent. */
export function nullableInteger(body: Json, field: string, min: number, max: number): number | null | undefined {
    if (body[field] === undefined) return undefined;
    if (body[field] === null) return null;
    return integer(body, field, min, max);
}
