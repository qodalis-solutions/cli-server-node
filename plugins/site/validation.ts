import { SiteError } from './model';

export type Json = Record<string, unknown>;

export function isObject(value: unknown): value is Json {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Length in code points (the engine counts the same way). */
export const codePoints = (s: string): number => {
    let n = 0;
    for (const _ of s) n++;
    return n;
};

/** A string field: undefined when absent, null when null, else the trimmed text within `max` code points (400 naming the field). */
export function text(body: Json, field: string, max: number, options: { required?: boolean; keepWhitespace?: boolean; allowEmpty?: boolean } = {}): string | null | undefined {
    const value = body[field];
    if (value === undefined || value === null) {
        if (options.required) throw new SiteError(`${field} is required`, 400, field);
        return value as undefined | null;
    }
    if (typeof value !== 'string') throw new SiteError(`${field} must be a string`, 400, field);
    // NUL cannot be stored by PostgreSQL (text) and means nothing in a title or a body: dropped
    const clean = value.replace(/\u0000/g, '');
    const result = options.keepWhitespace ? clean : clean.trim();
    if (options.required && result.trim() === '') throw new SiteError(`${field} is required`, 400, field);
    if (codePoints(result) > max) throw new SiteError(`${field} is longer than ${max} characters`, 400, field);
    return result;
}

export function oneOf<T extends string>(body: Json, field: string, allowed: readonly T[]): T | undefined {
    const value = body[field];
    if (value === undefined || value === null) return undefined;
    if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value)) throw new SiteError(`${field} must be one of: ${allowed.join(', ')}`, 400, field);
    return value as T;
}

export function boolean(body: Json, field: string): boolean | undefined {
    const value = body[field];
    if (value === undefined || value === null) return undefined;
    if (typeof value !== 'boolean') throw new SiteError(`${field} must be true or false`, 400, field);
    return value;
}

export function integer(body: Json, field: string, min: number, max: number): number | undefined {
    const value = body[field];
    if (value === undefined || value === null) return undefined;
    if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) throw new SiteError(`${field} must be a whole number from ${min} to ${max}`, 400, field);
    return value;
}

const LANGUAGE = /^[A-Za-z]{2,8}(-[A-Za-z0-9]{1,8})*$/;
export function language(value: string | null | undefined, field = 'language'): string | undefined {
    if (value === undefined || value === null) return undefined;
    if (!LANGUAGE.test(value)) throw new SiteError(`${field} must be a language tag such as en or pt-BR`, 400, field);
    return value;
}

/** An absolute http or https URL (no check of the trailing slash). */
export function isAbsoluteHttpUrl(value: string): boolean {
    try {
        const u = new URL(value);
        return (u.protocol === 'http:' || u.protocol === 'https:') && !!u.hostname;
    } catch {
        return false;
    }
}

/** Page and size of a list request: `page` >= 1, `size` 1..100 (default 20); anything else is a 400, never clamped. */
export function pageParams(query: Record<string, unknown>, maxSize = 100, defaultSize = 20): { page: number; size: number; skip: number } {
    const read = (name: string, fallback: number, max: number): number => {
        const raw = query[name];
        if (raw === undefined || raw === '') return fallback;
        const n = typeof raw === 'number' ? raw : typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : NaN;
        if (!Number.isInteger(n) || n < 1) throw new SiteError(`${name} must be a whole number of at least 1`, 400, name);
        if (n > max && name === 'size') throw new SiteError(`size must be between 1 and ${max}`, 400, name);
        return Math.min(n, max);
    };
    const page = read('page', 1, 1_000_000);
    const size = read('size', defaultSize, maxSize);
    return { page, size, skip: (page - 1) * size };
}

/** One query value as a string (a repeated parameter is a 400). */
export function queryString(query: Record<string, unknown>, name: string): string | undefined {
    const raw = query[name];
    if (raw === undefined || raw === '') return undefined;
    if (typeof raw !== 'string') throw new SiteError(`${name} must be a single value`, 400, name);
    return raw;
}
