import {
    CliSecretError,
    SecretFieldsError,
    SecretForbiddenError,
    SecretNotFoundError,
    isValidSecretEnvironment,
    secretKey,
    type CliSecretPut,
    type CliSecretType,
} from '@qodalis/cli-server-abstractions';
import type { CliSecretExportItem } from './cli-secrets';
import { entriesOfJson, importName, importNameProblem, parseEnv, SECRET_TRANSFER_MAX_CHARS, type ParsedEntries } from './secret-transfer';
import type { CliSecretsView } from './secrets-view';

/** Import and restore: the preview rows and the chosen ones written (spec 1b.7). The answers hold no value. */

export type TransferAction = 'create' | 'update' | 'same' | 'invalid';

export interface TransferRow {
    name: string;
    /** The key of the file, when the name is not it (lower case, `_` as `-`): nothing is renamed without saying so. */
    originalName?: string;
    environment?: string;
    action: TransferAction;
    reason?: string;
    type: CliSecretType;
    /** The names of the fields (a keyvalue's keys, a login's fields); never a value. */
    fields: string[];
}

export interface TransferCounts {
    create: number;
    update: number;
    same: number;
    invalid: number;
}

export interface TransferPlan {
    rows: TransferRow[];
    /** What is written for a row that is `create` or `update`, by the row's index. */
    writes: Map<number, { key: string; input: CliSecretPut }>;
}

export interface ImportBody {
    format?: unknown;
    content?: unknown;
    folder?: unknown;
    env?: unknown;
    type?: unknown;
    name?: unknown;
    keepNames?: unknown;
}

/** A refusal of the request itself (not of a row): becomes a 400 with `fields`. */
export class TransferRequestError extends SecretFieldsError {}

export const countRows = (rows: readonly TransferRow[]): TransferCounts => {
    const counts: TransferCounts = { create: 0, update: 0, same: 0, invalid: 0 };
    for (const r of rows) counts[r.action]++;
    return counts;
};

/** The reason a write was refused, as a row says it: the vault's message, or one line for "not allowed or not there". */
function reasonOf(err: unknown): string {
    if (err instanceof SecretNotFoundError || err instanceof SecretForbiddenError) return 'you may not write here';
    if (err instanceof SecretFieldsError) return Object.entries(err.fields).map(([k, v]) => `${k}: ${v}`).join('; ');
    if (err instanceof CliSecretError) return err.message;
    throw err;
}

async function judge(view: CliSecretsView, key: string, input: CliSecretPut): Promise<{ action: TransferAction; reason?: string; type: CliSecretType; fields: string[] }> {
    try {
        const p = await view.previewPut(key, input);
        return { action: p.action, type: p.type, fields: p.fields };
    } catch (err) {
        return { action: 'invalid', reason: reasonOf(err), type: input.type ?? 'text', fields: Object.keys(input.fields ?? {}) };
    }
}

/** The import body, checked; throws {@link TransferRequestError} naming the field. */
export function checkImportBody(body: ImportBody): { format: 'env' | 'json'; content: string; folder?: string; env?: string; type: 'text' | 'keyvalue'; name?: string; keepNames: boolean } {
    const problems: Record<string, string> = {};
    if (body.format !== 'env' && body.format !== 'json') problems.format = 'must be env or json';
    if (typeof body.content !== 'string') problems.content = 'must be the text of the file';
    else if (body.content.length > SECRET_TRANSFER_MAX_CHARS) problems.content = 'is too large';
    if (body.folder !== undefined && typeof body.folder !== 'string') problems.folder = 'must be a path';
    if (body.env !== undefined && body.env !== '' && (typeof body.env !== 'string' || !isValidSecretEnvironment(body.env))) problems.env = 'must be an environment name';
    if (body.type !== undefined && body.type !== 'text' && body.type !== 'keyvalue') problems.type = 'must be text or keyvalue';
    if (body.name !== undefined && typeof body.name !== 'string') problems.name = 'must be text';
    if (Object.keys(problems).length) throw new TransferRequestError(problems);
    return {
        format: body.format as 'env' | 'json',
        content: body.content as string,
        ...(typeof body.folder === 'string' && body.folder ? { folder: body.folder } : {}),
        ...(typeof body.env === 'string' && body.env ? { env: body.env } : {}),
        type: (body.type as 'text' | 'keyvalue' | undefined) ?? 'text',
        ...(typeof body.name === 'string' && body.name ? { name: body.name } : {}),
        keepNames: body.keepNames === true,
    };
}

/** The rows an import file makes (and what writing each would put): one per entry, or one for the whole file with `type: keyvalue`. */
export async function buildImport(view: CliSecretsView, raw: ImportBody, by: string, comment?: string): Promise<TransferPlan> {
    const body = checkImportBody(raw);
    const parsed: ParsedEntries = body.format === 'env' ? parseEnv(body.content) : entriesOfJson(body.content);
    const rows: TransferRow[] = [];
    const writes = new Map<number, { key: string; input: CliSecretPut }>();
    const base = { by, ...(comment ? { comment } : {}) };
    const add = (row: TransferRow, write?: { key: string; input: CliSecretPut }): void => {
        if (write && row.action !== 'invalid') writes.set(rows.length, write);
        rows.push(row);
    };
    if (body.type === 'keyvalue') {
        for (const e of parsed.errors) add({ name: e.line > 0 ? `(line ${e.line})` : '(file)', action: 'invalid', reason: e.reason, type: 'keyvalue', fields: [] });
        const name = body.name ? importName(body.name, body.folder, true) : undefined;
        if (!name) {
            add({ name: '(file)', action: 'invalid', reason: 'a keyvalue import needs name: the name of the secret', type: 'keyvalue', fields: [] });
        } else if (parsed.entries.length === 0) {
            add({ name, action: 'invalid', reason: 'the file has no entries', type: 'keyvalue', fields: [] });
        } else {
            const key = secretKey(name, body.env);
            const input: CliSecretPut = { ...base, type: 'keyvalue', fields: Object.fromEntries(parsed.entries.map((e) => [e.key, e.value])) };
            const j = await judge(view, key, input);
            add({ name, ...(body.env ? { environment: body.env } : {}), ...j }, { key, input });
        }
        return { rows, writes };
    }

    // Entries and the lines that are not entries (rows too, named by their line), in the order of the file
    const lines = [...parsed.entries.map((e) => ({ line: e.line, entry: e })), ...parsed.errors.map((e) => ({ line: e.line, error: e }))].sort((a, b) => a.line - b.line);
    const seen = new Set<string>();
    for (const l of lines) {
        if ('error' in l) {
            add({ name: l.error.line > 0 ? `(line ${l.error.line})` : '(file)', action: 'invalid', reason: l.error.reason, type: 'text', fields: [] });
            continue;
        }
        const e = l.entry;
        const name = importName(e.key, body.folder, body.keepNames);
        const problem = importNameProblem(name) ?? (seen.has(name) ? 'the same name as another row' : undefined);
        if (problem) {
            add({ name, action: 'invalid', reason: problem, type: 'text', fields: [] });
            continue;
        }
        seen.add(name);
        const key = secretKey(name, body.env);
        const input: CliSecretPut = { ...base, type: 'text', value: e.value };
        const j = await judge(view, key, input);
        add({ name, ...(name.slice(name.lastIndexOf('/') + 1) !== e.key ? { originalName: e.key } : {}), ...(body.env ? { environment: body.env } : {}), ...j, fields: [] }, { key, input });
    }
    return { rows, writes };
}

/** The rows of a restore file: what each record would do on this server. */
export async function buildRestore(view: CliSecretsView, items: readonly CliSecretExportItem[], by: string, comment?: string): Promise<TransferPlan> {
    const rows: TransferRow[] = [];
    const writes = new Map<number, { key: string; input: CliSecretPut }>();
    // Bases are written before the values of their environments
    const ordered = [...items].sort((a, b) => (a.environment ? 1 : 0) - (b.environment ? 1 : 0));
    const creating = new Set<string>();
    for (const item of ordered) {
        const key = secretKey(String(item.name), item.environment);
        const type = (item.type ?? 'text') as CliSecretType;
        // A file is a document anyone can edit: what is not text where text belongs is a row that cannot be written, never a crash
        const odd = (item.description !== undefined && item.description !== null && typeof item.description !== 'string' ? 'description must be text' : undefined) ?? (item.owner !== undefined && item.owner !== null && typeof item.owner !== 'string' ? 'owner must be text' : undefined);
        if (odd) {
            rows.push({ name: String(item.name), ...(item.environment ? { environment: item.environment } : {}), action: 'invalid', reason: odd, type: 'text', fields: [] });
            continue;
        }
        const fields = item.fields && typeof item.fields === 'object' ? (item.fields as Record<string, unknown>) : {};
        const input: CliSecretPut = {
            by,
            ...(comment ? { comment } : {}),
            type,
            ...(type === 'text' ? { value: fields.value as string } : { fields }),
            ...(item.environment ? {} : { description: item.description ?? '', owner: item.owner ?? null }),
            ...(item.expiresAt ? { expiresAt: item.expiresAt } : {}),
            ...(item.rotateEveryDays ? { rotateEveryDays: item.rotateEveryDays } : {}),
            ...(item.onExpiry ? { onExpiry: item.onExpiry } : {}),
        };
        let j: Awaited<ReturnType<typeof judge>>;
        if (item.environment && creating.has(item.name)) {
            // The base comes with the file: its value for the environment is judged by its content alone
            j = { action: 'create', type, fields: type === 'text' ? [] : Object.keys(fields) };
        } else j = await judge(view, key, input);
        if (!item.environment && j.action === 'create') creating.add(item.name);
        const row: TransferRow = { name: String(item.name), ...(item.environment ? { environment: item.environment } : {}), ...j, fields: type === 'text' ? [] : j.fields };
        if (j.action !== 'invalid') writes.set(rows.length, { key, input });
        rows.push(row);
    }
    return { rows, writes };
}

export interface TransferResult {
    created: number;
    updated: number;
    same: number;
    total: number;
    items: Array<{ name: string; originalName?: string; environment?: string; action: TransferAction }>;
}

/**
 * Writes the chosen rows (by name: a name takes its environments with it; none: every row) all together. A chosen row that is invalid
 * stops everything: nothing is written. Throws {@link TransferRequestError} for a name no row has.
 */
export async function applyTransfer(view: CliSecretsView, plan: TransferPlan, names: readonly string[] | undefined): Promise<TransferResult> {
    if (names !== undefined) {
        const known = new Set(plan.rows.map((r) => r.name));
        const unknown = names.filter((n) => !known.has(n));
        if (unknown.length) throw new TransferRequestError({ names: `no row named ${unknown.map((n) => JSON.stringify(n)).join(', ')}` });
    }
    const chosen = plan.rows.map((row, index) => ({ row, index })).filter(({ row }) => names === undefined || names.includes(row.name));
    const invalid = chosen.filter(({ row }) => row.action === 'invalid');
    if (invalid.length) throw new TransferRequestError({ names: invalid.map(({ row }) => `${row.name}: ${row.reason ?? 'invalid'}`).join('; ') });
    const toWrite = chosen.filter(({ row }) => row.action === 'create' || row.action === 'update');
    await view.putMany(toWrite.map(({ index }) => plan.writes.get(index)!));
    const result: TransferResult = { created: 0, updated: 0, same: 0, total: chosen.length, items: [] };
    for (const { row } of chosen) {
        if (row.action === 'create') result.created++;
        else if (row.action === 'update') result.updated++;
        else result.same++;
        result.items.push({ name: row.name, ...(row.originalName ? { originalName: row.originalName } : {}), ...(row.environment ? { environment: row.environment } : {}), action: row.action });
    }
    return result;
}

/** The records of an export file's plain text, checked. Throws {@link TransferRequestError} when it is not what an export holds. */
export function itemsOfExport(plain: string): { items: CliSecretExportItem[]; exportedAt?: string } {
    let doc: { format?: unknown; exportedAt?: unknown; items?: unknown };
    try {
        doc = JSON.parse(plain);
    } catch {
        throw new TransferRequestError({ file: 'does not hold secrets' });
    }
    if (!doc || doc.format !== 1 || !Array.isArray(doc.items)) throw new TransferRequestError({ file: 'does not hold secrets' });
    const items = (doc.items as unknown[]).filter((i): i is CliSecretExportItem => !!i && typeof i === 'object' && typeof (i as { name?: unknown }).name === 'string');
    return { items, ...(typeof doc.exportedAt === 'string' ? { exportedAt: doc.exportedAt } : {}) };
}
