import { isBareSecretReference, readsSecrets, secretNameRead, SECRET_EXPRESSION_MESSAGE } from '@qodalis/cli-server-abstractions';
import { parseExpression, parseTemplate, type FlowExpressionNode } from './expression';
import type { FlowIssue } from './model';

type Schema = Record<string, unknown> | undefined;
const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

/** The expressions of a string setting: the whole text for a `format: expression` field, else one per `{{ }}`. Unparseable text has none (another check reports it). */
function expressionsOf(value: string, schema: Schema): FlowExpressionNode[] {
    if (schema?.verbatim === true) return [];
    try {
        if (schema?.format === 'expression') return value.trim() === '' ? [] : [parseExpression(value)];
        return parseTemplate(value).parts.flatMap((part) => ('node' in part ? [part.node] : []));
    } catch {
        return [];
    }
}

/**
 * The rules of contract section 22.2 on the settings of a step: an expression that reads `secrets` is a bare reference
 * (`secret_expression` otherwise), and only a step type that sends a value out of the process may read it at all (`secret_not_allowed`).
 * `skip` names a top-level setting left out (a webhook's `secret`, which has its own rule).
 */
export function secretIssues(schema: Schema, config: unknown, allowed: boolean, skip?: string): FlowIssue[] {
    const out: FlowIssue[] = [];
    const walk = (value: unknown, at: Schema, path: string): void => {
        if (typeof value === 'string') {
            for (const node of expressionsOf(value, at)) {
                if (!readsSecrets(node)) continue;
                if (!isBareSecretReference(node)) out.push({ code: 'secret_expression', field: path, message: `${path}: ${SECRET_EXPRESSION_MESSAGE}`, severity: 'error' });
                else if (!allowed) out.push({ code: 'secret_not_allowed', field: path, message: `${path}: this step cannot read secrets; only steps that send a value out (HTTP, command, message, database query, custom action) can`, severity: 'error' });
            }
        } else if (Array.isArray(value)) {
            const items = isObject(at?.items) ? (at!.items as Record<string, unknown>) : undefined;
            value.forEach((item, i) => walk(item, items, path ? `${path}.${i}` : String(i)));
        } else if (isObject(value)) {
            const properties = isObject(at?.properties) ? (at!.properties as Record<string, Record<string, unknown>>) : {};
            for (const key of Object.keys(value)) if (!(skip !== undefined && path === '' && key === skip)) walk(value[key], properties[key], path ? `${path}.${key}` : key);
        }
    };
    walk(config, schema, '');
    return out;
}

/** A webhook's `secret`: empty, or exactly one `{{ secrets.NAME }}` (`secret_literal` otherwise). */
export function webhookSecretIssue(secret: unknown): FlowIssue | undefined {
    // Anything but text is already `invalid_field` (the settings schema)
    if (typeof secret !== 'string' || secret === '') return undefined;
    try {
        const template = parseTemplate(secret);
        const only = template.parts.length === 1 ? template.parts[0] : undefined;
        if (only && 'node' in only && only.node.k === 'member' && isBareSecretReference(only.node)) return undefined;
    } catch {
        // falls through to the issue
    }
    return { code: 'secret_literal', field: 'secret', message: 'secret must be a reference to a server secret, exactly {{ secrets.NAME }}, never the secret itself', severity: 'error' };
}

/** The names of the secrets the settings of a step read (`secrets.NAME`, `secrets["NAME"]`, one field of it), in no particular order, without repeats. */
export function secretNamesOf(schema: Schema, config: unknown): string[] {
    const names = new Set<string>();
    const walk = (value: unknown, at: Schema): void => {
        if (typeof value === 'string') {
            for (const node of expressionsOf(value, at)) {
                const name = readsSecrets(node) ? secretNameRead(node) : undefined;
                if (name !== undefined) names.add(name);
            }
        } else if (Array.isArray(value)) {
            const items = isObject(at?.items) ? (at!.items as Record<string, unknown>) : undefined;
            for (const item of value) walk(item, items);
        } else if (isObject(value)) {
            const properties = isObject(at?.properties) ? (at!.properties as Record<string, Record<string, unknown>>) : {};
            for (const key of Object.keys(value)) walk(value[key], properties[key]);
        }
    };
    walk(config, schema);
    return [...names];
}
