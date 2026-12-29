import { Router, type Request, type Response } from 'express';
import {
    QD_SECRET_ACTIONS,
    QD_SECRET_ON_EXPIRY,
    QD_SECRET_STATUSES,
    QD_SECRET_TYPES,
    QdSecretError,
    QdSecretMountError,
    SecretFieldsError,
    SecretNotFoundError,
    SecretUnreadableError,
    isValidSecretEnvironment,
    isValidSecretName,
    pagingOf,
    secretKey,
    sendPagingError,
    splitSecretKey,
    type AuditEntry,
    type QdSecretAction,
    type QdSecretFilter,
    type QdSecretInfo,
    type QdSecretMountInfo,
    type QdSecretPut,
    type QdSecretStatus,
    type QdSecretType,
} from '@qodalis/server-abstractions';
import { ActorRateLimit } from '../connections/rate-limit';
import { fieldData, refuseUnknownKeys } from '../connections/connections-controller';
import type { SecretMounts } from './secret-mounts';
import { SECRET_GENERATE_KINDS, generateSecret, type SecretGenerateOptions } from './secret-generate';
import { SECRET_ROOT_FOLDER, type QdPlainTextSetting, type QdSecretUse, type QdSecrets } from './qd-secrets';
import type { SecretPerson } from './secret-access';
import { SECRET_EXPORT_CONTENT_TYPE, SECRET_EXPORT_MIN_PASSPHRASE, SecretExportFileError, openExportFile, sealExportFile } from './secret-transfer';
import { TransferRequestError, applyTransfer, buildImport, buildRestore, countRows, itemsOfExport, type ImportBody, type TransferPlan } from './secrets-transfer';

export type { QdPlainTextSetting, QdSecretUse };

/** What the API and the `secrets` command share. */
export interface QdSecretsApiOptions {
    secrets: QdSecrets;
    /** Where the vault keeps its records, as `status` says it: `file`, `settings-store` or `custom`. */
    backend?: string;
    /** The settings and connections that refer to a secret (`QdSecrets.usages`). */
    usedBy: (name: string) => QdSecretUse[];
    /** Writes an audit entry (set, metadata change, delete, reveal, migrate, rekey); never carries a value. */
    audit?: (entry: AuditEntry & { timestamp?: number }) => Promise<void>;
    /** The secret settings that hold plain text. */
    plainTextSettings: () => Promise<QdPlainTextSetting[]>;
    /** Moves them into the vault (idempotent). */
    migrate: () => Promise<{ moved: number; failed: number }>;
    /** Whether the caller of a request holds the permission (every one on a server without sign-in, except the admin ones for an anonymous caller). */
    can?: (req: Request, permission: string) => boolean;
    /** The same rule for a caller with no request (the commands): may an anonymous caller use the permission? */
    allowAnonymous?: (permission: string) => boolean;
    /** The limit of the reveal routes per caller (default 30 a minute). */
    revealRateLimit?: { max: number; windowMs: number };
    /** Names for the subjects of rules: the labels of the ids of one kind (`user`, `group`, `plugin`, `flow`, `token`); an id it cannot resolve is left out. Read-only, never stored. */
    subjectLabels?: (kind: string, ids: string[]) => Promise<Map<string, string>>;
    /** The folder the commands read `--file` from (`<dataDir>/secrets-input`). */
    inputDir?: string;
    /** Set by the router: the limits of exports and of tries at opening a file, shared with the commands. */
    transferLimits?: { exports: ActorRateLimit; openings: ActorRateLimit };
    /** The reveal limit of the routes, shared with the `secrets reveal` command. */
    revealLimit?: ActorRateLimit;
    /** The limit of exports per person (default 3 an hour). */
    exportRateLimit?: { max: number; windowMs: number };
    /** The caller of a command as the rules of the vault judge them (default: the CLI caller, `secrets:admin` held). */
    callerPerson?: () => SecretPerson;
    /** The audit entries about a secret (its name in the details), newest first; without it the activity has no audit part. */
    auditEntries?: (name: string) => Promise<AuditEntry[]>;
    /** The external backends' mounts (spec 1b.8); without it the mount routes answer 404 and the overview lists none. */
    mounts?: SecretMounts;
    /** The limit of the mount test routes per caller (default 10 per minute), like the connection tests. */
    mountTestRateLimit?: { max: number; windowMs: number };
    /** Set by the router: the limit of mount tests, shared with the commands. */
    mountTests?: ActorRateLimit;
}

export const SECRETS_READ = 'secrets:read';
export const SECRETS_WRITE = 'secrets:write';
export const SECRETS_REVEAL = 'secrets:reveal';
export const SECRETS_ADMIN = 'secrets:admin';

/** The audit entry of a change: the event, who did it and what (a name, a reason), never a value. */
export function secretAuditEntry(event: string, actor: string, details: string): AuditEntry & { timestamp: number } {
    const entry = { timestamp: Date.now(), event, username: actor, actor, details } as AuditEntry & { timestamp: number };
    // The secret an entry is about is a field of its own, so the activity of a secret never has to guess it from the text
    const secret = secretOfDetails(event, details);
    if (secret) return { ...entry, properties: { secret } };
    const folders = foldersOfDetails(event, details);
    return folders.length ? { ...entry, properties: { folders } } : entry;
}

/** Events whose details start with the name of the secret they are about (`name`, `name v3`, `name#field: reason`, `name: 2 rule(s)`). */
const SECRET_EVENTS = new Set(['secrets.create', 'secrets.set', 'secrets.update', 'secrets.delete', 'secrets.rotate', 'secrets.rules', 'secrets.restore', 'secrets.version.delete', 'secrets.reveal', 'secrets.import.item', 'secrets.export.item', 'secrets.restore.file.item']);

/** The name at the start of the details of an event of {@link SECRET_EVENTS}: up to the first space, without a `#field` or a closing `:`. */
function secretOfDetails(event: string, details: string): string | undefined {
    if (!SECRET_EVENTS.has(event)) return undefined;
    const token = details.split(/\s/, 1)[0].replace(/:$/, '').split('#')[0];
    return isValidSecretName(splitSecretKey(token).name) ? token : undefined;
}

/**
 * The folders a folder event changed the rules of, as far as the secrets below them are concerned: a rules change (`path (rules)`), a
 * delete, and the new path of a rename (what is below the old one is below the new one now). A change of the description is none.
 */
function foldersOfDetails(event: string, details: string): string[] {
    if (event === 'secrets.folder.put') return details.endsWith(' (rules)') ? [details.slice(0, -' (rules)'.length)] : [];
    if (event === 'secrets.folder.delete') return details ? [details] : [];
    if (event === 'secrets.folder.rename') {
        const to = /^.+? -> (.+) \(\d+ renamed\)$/.exec(details)?.[1];
        return to ? [to] : [];
    }
    return [];
}

/** The folders an audit entry of a folder event is about (its field, or for an older entry its details). */
export function foldersOfAudit(entry: { event?: string; details?: unknown; properties?: Record<string, unknown> }): string[] {
    const field = entry.properties?.folders;
    if (Array.isArray(field)) return field.filter((f): f is string => typeof f === 'string');
    return foldersOfDetails(String(entry.event ?? ''), String(entry.details ?? ''));
}

/**
 * The audit part of the activity of a secret: the entries about it, and the rule changes of the folders above it, marked `inherited`
 * with the folder, for a caller who may read that folder.
 */
export async function secretAuditActivity(options: QdSecretsApiOptions, name: string, person: SecretPerson): Promise<Array<Record<string, unknown>>> {
    if (!options.auditEntries) return [];
    const item = (e: AuditEntry, extra: object = {}) => ({ kind: 'audit', at: new Date(e.timestamp ?? Date.now()).toISOString(), event: e.event, actor: e.actor ?? e.username, details: String(e.details ?? ''), ...extra });
    const items: Array<Record<string, unknown>> = [];
    for (const e of await options.auditEntries(name)) if (secretOfAudit(e) === name) items.push(item(e));
    const parts = splitSecretKey(name).name.split('/');
    for (let i = 1; i < parts.length; i++) {
        const folder = parts.slice(0, i).join('/');
        if (!options.secrets.permitFolder(folder, person, 'read').allowed) continue;
        for (const e of await options.auditEntries(folder)) if (foldersOfAudit(e).includes(folder)) items.push(item(e, { inherited: true, folder }));
    }
    return items;
}

/** One audit entry per secret an import, an export or a restore took (`name created`), so the activity of a secret shows it. */
export async function auditTransferItems(write: (event: string, details: string) => Promise<void>, event: string, items: ReadonlyArray<{ name: string; environment?: string; what: string }>): Promise<void> {
    for (const i of items) await write(event, `${secretKey(i.name, i.environment)} ${i.what}`);
}

/** The secret an audit entry is about: its field, or for an entry written before the field existed the strict reading of its details; never a prefix match. */
export function secretOfAudit(entry: { event?: string; details?: unknown; properties?: Record<string, unknown> }): string | undefined {
    const field = entry.properties?.secret;
    if (typeof field === 'string') return field;
    return secretOfDetails(String(entry.event ?? ''), String(entry.details ?? ''));
}

const bad = (res: Response, message: string, code = 'invalid_request', status = 400, extra: object = {}): void => void res.status(status).json({ error: message, code, ...extra });

/** A secret as the list shows it: metadata, `readable`, its state and how many settings and connections use it. */
function listItem(info: QdSecretInfo, uses: QdSecretUse[]) {
    return {
        ...info,
        usedBy: { settings: uses.filter((u) => u.kind === 'setting').length, connections: uses.filter((u) => u.kind === 'connection').length },
    };
}

const SORTS = ['name', 'updatedAt', 'lastUsedAt', 'expiresAt'] as const;
const text = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

/** What a reveal's audit entry says: the name, the field and version asked for and the reason, never a value. */
const revealDetails = (name: string, field: string | undefined, version: number | undefined, reason: string | undefined): string =>
    `${name}${version !== undefined ? ` v${version}` : ''}${field ? `#${field}` : ''}${reason ? `: ${reason}` : ''}`;

/**
 * `/api/v1/qd/secrets` (the gate requires `secrets:read`; each route checks its own permission). A secret's name is a path, so its
 * own actions sit behind `/-/` (`GET /prod/db/-/versions`). Values are in no answer except the reveal routes.
 */
export function createSecretsRouter(options: QdSecretsApiOptions): Router {
    const router = Router();
    const { secrets } = options;
    const reveals = new ActorRateLimit(options.revealRateLimit?.max ?? 30, options.revealRateLimit?.windowMs ?? 60_000);
    // Not `exports`: the CommonJS build reads the module's own `exports` (SECRETS_READ is `exports.SECRETS_READ`); see commonjs-output.test.ts
    /** At most 3 exports an hour per person (spec 1b.7) and 20 tries an hour at opening a file (a passphrase cannot be guessed here). */
    const exportLimit = new ActorRateLimit(options.exportRateLimit?.max ?? 3, options.exportRateLimit?.windowMs ?? 3_600_000);
    const openings = new ActorRateLimit(options.exportRateLimit ? options.exportRateLimit.max * 7 : 20, options.exportRateLimit?.windowMs ?? 3_600_000);
    // The commands go through the same limits
    options.transferLimits = { exports: exportLimit, openings };
    options.revealLimit = reveals;
    const mountTests = new ActorRateLimit(options.mountTestRateLimit?.max ?? 10, options.mountTestRateLimit?.windowMs ?? 60_000);
    options.mountTests = mountTests;
    const actorOf = (req: Request): string => req.qdServerAuth?.userName ?? 'anonymous';
    /** Who the rules judge: the signed-in person (or the token's owner) and whether they hold `secrets:admin`. */
    const personOf = (req: Request): SecretPerson => {
        const a = req.qdServerAuth;
        return {
            kind: 'person',
            ...(a?.userId ? { userId: a.userId } : {}),
            ...(a?.userName ? { userName: a.userName } : {}),
            ...(a?.groups ? { groups: a.groups } : {}),
            ...(a?.tokenId ? { tokenId: a.tokenId } : {}),
            admin: !options.can || options.can(req, SECRETS_ADMIN),
        };
    };
    /** The vault as the caller of this request sees it (the rules of the vault, spec 1b.4). */
    const viewOf = (req: Request) => secrets.forCaller(personOf(req));
    const mountAs = (req: Request, info: QdSecretMountInfo): Promise<QdSecretMountInfo | undefined> => viewOf(req).mountSeen(info);
    /** `?env=`: the environment named, none, or an answer of 400. */
    const envOf = (req: Request, res: Response): { env?: string } | undefined => {
        const raw = req.query.env;
        if (raw === undefined || raw === '') return {};
        if (typeof raw !== 'string' || !isValidSecretEnvironment(raw)) {
            bad(res, 'env is an environment name: lower case letters, digits and - (1 to 32 characters)', 'invalid', 400, { fields: { env: 'must be an environment name' } });
            return undefined;
        }
        return { env: raw };
    };
    /** Writes the entry and waits; throws when the audit store does. */
    const auditNow = async (req: Request, event: string, details: string): Promise<void> => {
        await options.audit?.(secretAuditEntry(event, actorOf(req), details));
    };
    const audit = (req: Request, event: string, details: string): void => {
        void auditNow(req, event, details).catch(() => undefined);
    };
    const need = (req: Request, res: Response, permission: string): boolean => {
        if (!options.can || options.can(req, permission)) return true;
        res.status(403).json({ error: `forbidden: missing permission ${permission}`, code: 'forbidden' });
        return false;
    };
    /** The error of the vault as the API answers it. */
    const fail = (res: Response, err: unknown): void => {
        if (err instanceof SecretUnreadableError) return bad(res, err.message, 'unreadable', 409);
        if (err instanceof SecretFieldsError) return bad(res, err.message, 'invalid', 400, { fields: err.fields });
        if (err instanceof QdSecretMountError) {
            const status = err.code === 'invalid' ? 400 : err.code === 'not_found' ? 404 : err.code === 'unavailable' ? 503 : 409;
            return bad(res, err.message, err.code, status, err.fields ? { fields: err.fields } : {});
        }
        if (err instanceof QdSecretError) {
            const status = err.code === 'invalid' ? 400 : err.code === 'scope' || err.code === 'forbidden' ? 403 : err.code === 'too_large' ? 413 : err.code === 'not_found' ? 404 : err.code === 'backend' ? 502 : 409;
            return bad(res, err.message, err.code, status);
        }
        // Anything else is ours: answered, never left hanging
        console.error(`secrets: ${(err as Error)?.message ?? err}`);
        res.status(500).json({ error: 'internal error', code: 'internal' });
    };
    /** Takes a slot of a limit; answers 429 when the caller has none. */
    const take = (limit: ActorRateLimit, req: Request, res: Response, what: string): boolean => {
        const key = actorOf(req);
        if (limit.reserve(key) !== undefined) return true;
        const retryAfterSeconds = Math.max(1, Math.ceil(limit.retryAfterMs(key) / 1000));
        res.setHeader('Retry-After', String(retryAfterSeconds));
        bad(res, `too many ${what}: wait a while`, 'rate_limited', 429, { retryAfterSeconds });
        return false;
    };
    /** Takes a slot of the reveal limit; answers 429 when the caller has none. */
    const slot = (req: Request, res: Response): boolean => {
        const key = actorOf(req);
        if (reveals.reserve(key) !== undefined) return true;
        const retryAfterSeconds = Math.max(1, Math.ceil(reveals.retryAfterMs(key) / 1000));
        res.setHeader('Retry-After', String(retryAfterSeconds));
        bad(res, 'too many reveals: wait a moment', 'rate_limited', 429, { retryAfterSeconds });
        return false;
    };

    router.use((_req, res, next) => {
        res.setHeader('Cache-Control', 'no-store');
        next();
    });

    router.get('/', async (req, res) => {
        if (!need(req, res, SECRETS_READ)) return;
        let paging;
        try {
            paging = pagingOf(req.query);
        } catch (err) {
            if (sendPagingError(err, res)) return;
            throw err;
        }
        const q = req.query;
        const filter: QdSecretFilter = { page: paging.page, size: paging.size };
        if (typeof q.q === 'string' && q.q) filter.q = q.q;
        // `owner=` (empty) or `owner=none`: the shared secrets
        if (typeof q.owner === 'string') filter.owner = q.owner === '' || q.owner === 'none' ? null : q.owner;
        if (q.managed === 'true' || q.managed === 'false') filter.managed = q.managed === 'true';
        if (typeof q.folder === 'string') filter.folder = q.folder.replace(/^\/+|\/+$/g, '');
        if (q.direct === 'true') filter.direct = true;
        if (q.type !== undefined) {
            if (typeof q.type !== 'string' || !QD_SECRET_TYPES.includes(q.type as QdSecretType)) return bad(res, `type is one of ${QD_SECRET_TYPES.join(', ')}`);
            filter.type = q.type as QdSecretType;
        }
        if (q.status !== undefined) {
            if (typeof q.status !== 'string' || !QD_SECRET_STATUSES.includes(q.status as QdSecretStatus)) return bad(res, `status is one of ${QD_SECRET_STATUSES.join(', ')}`);
            filter.status = q.status as QdSecretStatus;
        }
        if (q.readable === 'true' || q.readable === 'false') filter.readable = q.readable === 'true';
        if (q.neverUsed === 'true') filter.neverUsed = true;
        if (q.sort !== undefined) {
            if (typeof q.sort !== 'string' || !(SORTS as readonly string[]).includes(q.sort)) return bad(res, `sort is one of ${SORTS.join(', ')}`);
            filter.sort = q.sort as (typeof SORTS)[number];
        }
        if (q.dir !== undefined) {
            if (q.dir !== 'asc' && q.dir !== 'desc') return bad(res, 'dir is asc or desc');
            filter.dir = q.dir;
        }
        const e = envOf(req, res);
        if (!e) return;
        if (e.env) filter.environment = e.env;
        if (e.env && q.resolved === 'true') filter.resolved = true;
        const result = await viewOf(req).list(filter);
        res.json({ items: result.items.map((i) => listItem(i, options.usedBy(i.name))), total: result.total });
    });

    router.get('/status', async (req, res) => {
        if (!need(req, res, SECRETS_READ)) return;
        const status = viewOf(req).status();
        const plain = await options.plainTextSettings();
        res.json({
            backend: options.backend ?? 'file',
            environment: secrets.environment ?? null,
            keySource: status.keySource,
            ...(status.kid ? { kid: status.kid } : {}),
            previousKids: status.previousKids,
            unreadable: status.unreadable,
            needsRekey: status.needsRekey,
            writable: status.writable,
            plainTextSettings: plain,
        });
    });

    router.get('/folders', async (req, res) => {
        if (!need(req, res, SECRETS_READ)) return;
        const managed = secrets.managedCounts();
        res.json([
            ...viewOf(req).folders(),
            { path: '$settings', count: managed.settings, builtin: 'settings' },
            { path: '$connections', count: managed.connections, builtin: 'connections' },
        ]);
    });

    // Create a folder: the body names the path (the same as PUT on the folder)
    router.post('/folders', async (req, res) => {
        const path = (req.body ?? {}).path;
        if (typeof path !== 'string' || path === '') return bad(res, 'path is the path of the folder', 'invalid', 400, { fields: { path: 'is required' } });
        const { path: _path, ...rest } = req.body as Record<string, unknown>;
        req.body = rest;
        await collection(req, res, ['folders', ...path.split('/')], 'PUT');
    });

    router.get('/environments', async (req, res) => {
        if (!need(req, res, SECRETS_READ)) return;
        res.json({ current: secrets.environment ?? null, known: secrets.knownEnvironments() });
    });

    router.get('/overview', async (req, res) => {
        if (!need(req, res, SECRETS_READ)) return;
        const plain = await options.plainTextSettings();
        const shown: ReturnType<SecretMounts['summaries']> = [];
        for (const m of options.mounts?.summaries() ?? []) {
            const info = options.mounts?.get(m.id);
            const mine = info ? await mountAs(req, info) : undefined;
            if (mine) shown.push({ ...m, count: mine.count });
        }
        res.json({ ...viewOf(req).overview(), environment: secrets.environment ?? null, environments: secrets.knownEnvironments(), plainTextSettings: plain.length, mounts: shown });
    });

    router.post('/generate', async (req, res) => {
        if (!need(req, res, SECRETS_WRITE)) return;
        const body = req.body;
        if (!body || typeof body !== 'object' || Array.isArray(body)) return bad(res, `kind is one of ${SECRET_GENERATE_KINDS.join(', ')}`, 'invalid', 400, { fields: { kind: `must be one of ${SECRET_GENERATE_KINDS.join(', ')}` } });
        try {
            // Nothing is stored or logged: the value goes to the caller only
            res.json(generateSecret(body as SecretGenerateOptions));
        } catch (err) {
            fail(res, err);
        }
    });

    router.post('/migrate', async (req, res) => {
        if (!need(req, res, SECRETS_ADMIN)) return;
        try {
            const result = await options.migrate();
            audit(req, 'secrets.migrate', `${result.moved} moved, ${result.failed} failed`);
            res.json(result);
        } catch (err) {
            fail(res, err);
        }
    });

    router.post('/rekey', async (req, res) => {
        if (!need(req, res, SECRETS_ADMIN)) return;
        try {
            const result = await secrets.rekey();
            audit(req, 'secrets.rekey', `${result.rewrapped} re-wrapped, ${result.unreadable} unreadable`);
            res.json(result);
        } catch (err) {
            fail(res, err);
        }
    });

    // Import (spec 1b.7): the preview and the chosen rows; the content is read, judged and dropped, never logged or kept
    const importPlan = async (req: Request, res: Response): Promise<{ plan: TransferPlan; body: ImportBody & { names?: unknown; comment?: unknown } } | undefined> => {
        if (refuseUnknownKeys(res, req.body, ['format', 'content', 'folder', 'env', 'type', 'name', 'keepNames', 'names', 'comment'])) return undefined;
        const body = (req.body ?? {}) as ImportBody & { names?: unknown; comment?: unknown };
        if (body.comment !== undefined && (typeof body.comment !== 'string' || body.comment.length > 200)) return void bad(res, 'comment is text of at most 200 characters', 'invalid', 400, { fields: { comment: 'at most 200 characters' } });
        if (body.names !== undefined && (!Array.isArray(body.names) || body.names.some((n) => typeof n !== 'string'))) return void bad(res, 'names is a list of names', 'invalid', 400, { fields: { names: 'must be a list of names' } });
        const plan = await buildImport(viewOf(req), body, actorOf(req), typeof body.comment === 'string' ? body.comment : undefined);
        return { plan, body };
    };
    router.post('/import/preview', async (req, res) => {
        if (!need(req, res, SECRETS_WRITE)) return;
        try {
            const made = await importPlan(req, res);
            if (made) res.json({ items: made.plan.rows, counts: countRows(made.plan.rows) });
        } catch (err) {
            fail(res, err);
        }
    });
    router.post('/import', async (req, res) => {
        if (!need(req, res, SECRETS_WRITE)) return;
        try {
            const made = await importPlan(req, res);
            if (!made) return;
            const folder = typeof made.body.folder === 'string' && made.body.folder ? `, folder ${made.body.folder}` : '';
            const env = typeof made.body.env === 'string' && made.body.env ? `, environment ${made.body.env}` : '';
            const result = await applyTransfer(viewOf(req), made.plan, made.body.names as string[] | undefined);
            audit(req, 'secrets.import', `${result.created} created, ${result.updated} updated, ${result.same} unchanged${folder}${env}`);
            void auditTransferItems((e, d) => auditNow(req, e, d), 'secrets.import.item', result.items.filter((i) => i.action === 'create' || i.action === 'update').map((i) => ({ ...i, what: i.action === 'create' ? 'created' : 'updated' }))).catch(() => undefined);
            res.json(result);
        } catch (err) {
            fail(res, err);
        }
    });

    // Export as an encrypted file and restore from one (spec 1b.7): the passphrase is in no log, audit entry or answer
    router.post('/export', async (req, res) => {
        if (!need(req, res, SECRETS_ADMIN)) return;
        if (refuseUnknownKeys(res, req.body, ['paths', 'passphrase', 'history'])) return;
        const body = (req.body ?? {}) as { paths?: unknown; passphrase?: unknown; history?: unknown };
        const fields: Record<string, string> = {};
        if (typeof body.passphrase !== 'string' || body.passphrase.length < SECRET_EXPORT_MIN_PASSPHRASE) fields.passphrase = `needs at least ${SECRET_EXPORT_MIN_PASSPHRASE} characters`;
        else if (body.passphrase.length > 1024) fields.passphrase = 'is too long';
        if (body.paths !== undefined && (!Array.isArray(body.paths) || body.paths.some((p) => typeof p !== 'string' || !isValidSecretName(p.replace(/^\/+|\/+$/g, ''))))) fields.paths = 'must be a list of secret names or folders';
        if (body.history !== undefined && typeof body.history !== 'boolean') fields.history = 'must be true or false';
        if (Object.keys(fields).length) return bad(res, 'the export needs a passphrase of at least 12 characters', 'invalid', 400, { fields });
        if (!take(exportLimit, req, res, 'exports')) return;
        try {
            const paths = body.paths as string[] | undefined;
            const { items, skipped } = viewOf(req).exportItems({ ...(paths?.length ? { paths } : {}), history: body.history === true });
            if (items.length === 0) return bad(res, 'there is nothing to export', 'invalid', 400, { fields: { paths: 'no secret matches' } });
            const file = await sealExportFile(JSON.stringify({ format: 1, exportedAt: new Date().toISOString(), items }), body.passphrase as string);
            try {
                await auditNow(req, 'secrets.export', `${items.length} secret(s)${skipped ? `, ${skipped} unreadable left out` : ''}${paths?.length ? `, paths ${paths.join(' ')}` : ''}${body.history === true ? ', with history' : ''}`);
                await auditTransferItems((e, d) => auditNow(req, e, d), 'secrets.export.item', items.map((i) => ({ name: String(i.name), ...(i.environment ? { environment: i.environment } : {}), what: 'exported' })));
            } catch {
                return bad(res, 'the export could not be audited, so the file is not returned', 'audit_failed', 500);
            }
            res.setHeader('Content-Type', `${SECRET_EXPORT_CONTENT_TYPE}; charset=utf-8`);
            res.setHeader('Content-Disposition', `attachment; filename="secrets-${new Date().toISOString().slice(0, 10)}.qd"`);
            res.setHeader('X-Qd-Secrets-Count', String(items.length));
            res.send(file);
        } catch (err) {
            fail(res, err);
        }
    });
    /** Opens the file of a restore request; the same answer for a wrong passphrase and for a file that is not one. */
    const openRestore = async (req: Request, res: Response): Promise<{ plan: TransferPlan; exportedAt?: string; names?: string[] } | undefined> => {
        if (refuseUnknownKeys(res, req.body, ['file', 'content', 'passphrase', 'names', 'comment'])) return undefined;
        const body = (req.body ?? {}) as { file?: unknown; passphrase?: unknown; names?: unknown; comment?: unknown; content?: unknown };
        // The Console sends the text of the file as `content`
        if (body.file === undefined && body.content !== undefined) body.file = body.content;
        const fields: Record<string, string> = {};
        if (typeof body.file !== 'string' && (!body.file || typeof body.file !== 'object')) fields.file = 'must be the file';
        else if (typeof body.file === 'string' && body.file.length > 2_000_000) fields.file = 'is too large';
        if (typeof body.passphrase !== 'string' || body.passphrase === '') fields.passphrase = 'is required';
        if (body.names !== undefined && (!Array.isArray(body.names) || body.names.some((n) => typeof n !== 'string'))) fields.names = 'must be a list of names';
        if (body.comment !== undefined && (typeof body.comment !== 'string' || body.comment.length > 200)) fields.comment = 'at most 200 characters';
        if (Object.keys(fields).length) return void bad(res, 'the file and the passphrase are required', 'invalid', 400, { fields });
        if (!take(openings, req, res, 'tries at opening a file')) return;
        let plain: string;
        try {
            plain = await openExportFile(body.file as string | object, body.passphrase as string);
        } catch (err) {
            if (err instanceof SecretExportFileError) return void bad(res, err.message, err.code, 400);
            throw err;
        }
        const { items, exportedAt } = itemsOfExport(plain);
        const plan = await buildRestore(viewOf(req), items, actorOf(req), typeof body.comment === 'string' ? body.comment : undefined);
        return { plan, ...(exportedAt ? { exportedAt } : {}), ...(body.names ? { names: body.names as string[] } : {}) };
    };
    router.post('/restore/preview', async (req, res) => {
        if (!need(req, res, SECRETS_ADMIN)) return;
        try {
            const opened = await openRestore(req, res);
            if (!opened) return;
            const counts = countRows(opened.plan.rows);
            res.json({ items: opened.plan.rows, counts, overwrites: counts.update, total: opened.plan.rows.length, historyRestored: false, ...(opened.exportedAt ? { exportedAt: opened.exportedAt } : {}) });
        } catch (err) {
            fail(res, err);
        }
    });
    router.post('/restore', async (req, res) => {
        if (!need(req, res, SECRETS_ADMIN)) return;
        try {
            const opened = await openRestore(req, res);
            if (!opened) return;
            const result = await applyTransfer(viewOf(req), opened.plan, opened.names);
            audit(req, 'secrets.restore.file', `${result.created} created, ${result.updated} overwritten, ${result.same} unchanged`);
            void auditTransferItems((e, d) => auditNow(req, e, d), 'secrets.restore.file.item', result.items.filter((i) => i.action === 'create' || i.action === 'update').map((i) => ({ ...i, what: i.action === 'create' ? 'created' : 'overwritten' }))).catch(() => undefined);
            res.json({ ...result, historyRestored: false });
        } catch (err) {
            fail(res, err);
        }
    });

    /** The write body, checked: `value` or `fields` for the content, the metadata, `expectedVersion` and `comment`. */
    const putOf = (req: Request, res: Response, by: string): QdSecretPut | undefined => {
        if (refuseUnknownKeys(res, req.body, ['value', 'fields', 'type', 'description', 'owner', 'expiresAt', 'rotateEveryDays', 'onExpiry', 'comment', 'expectedVersion'])) return undefined;
        const body = (req.body ?? {}) as Record<string, unknown>;
        const input: QdSecretPut = { by };
        if (body.value !== undefined) {
            if (typeof body.value !== 'string') return void bad(res, 'value is text', 'invalid', 400, { fields: { value: 'must be text' } });
            input.value = body.value;
        }
        if (body.fields !== undefined) {
            if (!body.fields || typeof body.fields !== 'object' || Array.isArray(body.fields)) return void bad(res, 'fields is an object', 'invalid', 400, { fields: { fields: 'must be an object' } });
            input.fields = body.fields as Record<string, unknown>;
        }
        if (body.type !== undefined) {
            if (typeof body.type !== 'string') return void bad(res, 'type is text');
            input.type = body.type as QdSecretType;
        }
        if (body.description !== undefined) {
            if (typeof body.description !== 'string') return void bad(res, 'description is text');
            input.description = body.description;
        }
        if (body.owner !== undefined) {
            if (body.owner !== null && (typeof body.owner !== 'string' || !body.owner)) return void bad(res, 'owner is a plugin id or null');
            input.owner = body.owner as string | null;
        }
        if (body.expiresAt !== undefined) {
            if (body.expiresAt !== null && typeof body.expiresAt !== 'string') return void bad(res, 'expiresAt is a date or null', 'invalid', 400, { fields: { expiresAt: 'must be a date or null' } });
            input.expiresAt = body.expiresAt as string | null;
        }
        if (body.rotateEveryDays !== undefined) {
            if (body.rotateEveryDays !== null && typeof body.rotateEveryDays !== 'number') return void bad(res, 'rotateEveryDays is a number or null', 'invalid', 400, { fields: { rotateEveryDays: 'must be a number or null' } });
            input.rotateEveryDays = body.rotateEveryDays as number | null;
        }
        if (body.onExpiry !== undefined) {
            if (typeof body.onExpiry !== 'string' || !QD_SECRET_ON_EXPIRY.includes(body.onExpiry as never)) return void bad(res, 'onExpiry is warn or block', 'invalid', 400, { fields: { onExpiry: `must be one of ${QD_SECRET_ON_EXPIRY.join(', ')}` } });
            input.onExpiry = body.onExpiry as 'warn' | 'block';
        }
        if (body.comment !== undefined) {
            if (typeof body.comment !== 'string' || body.comment.length > 200) return void bad(res, 'comment is text of at most 200 characters');
            input.comment = body.comment;
        }
        if (body.expectedVersion !== undefined) {
            if (!Number.isInteger(body.expectedVersion) || (body.expectedVersion as number) < 0) return void bad(res, 'expectedVersion is a whole number');
            input.expectedVersion = body.expectedVersion as number;
        }
        return input;
    };

    /** Reveals a value (the current one, or a version) when the reveal is on record; the value is withheld if it cannot be audited. */
    const reveal = async (req: Request, res: Response, name: string, version: number | undefined, legacy: boolean): Promise<void> => {
        if (!need(req, res, SECRETS_REVEAL)) return;
        const body = (req.body ?? {}) as { reason?: unknown; field?: unknown };
        const reasonGiven = body.reason !== undefined && body.reason !== null;
        const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
        if ((legacy || reasonGiven) && (reason.length < 3 || reason.length > 200)) return bad(res, 'reason is required: 3 to 200 characters');
        if (body.field !== undefined && (typeof body.field !== 'string' || body.field === '')) return bad(res, 'field is the name of a field');
        const field = text(body.field);
        const view = viewOf(req);
        const info = await view.describe(name);
        if (!info) return bad(res, `no secret ${name}`, 'not_found', 404);
        if (!view.can(name, 'reveal')) return bad(res, `you may not reveal ${splitSecretKey(name).name}`, 'forbidden', 403);
        if (!slot(req, res)) return;
        let value: string;
        try {
            value = version === undefined ? await revealCurrent(view, name, field, info) : await view.revealVersion(name, version, field);
        } catch (err) {
            return fail(res, err);
        }
        // The value leaves only when the reveal is on record
        try {
            await auditNow(req, 'secrets.reveal', revealDetails(name, field, version, reason || undefined));
        } catch {
            return bad(res, 'the reveal could not be audited, so the value is not returned', 'audit_failed', 500);
        }
        res.json({ value });
    };
    const revealCurrent = async (view: ReturnType<typeof viewOf>, name: string, field: string | undefined, info: QdSecretInfo): Promise<string> => {
        const value = await view.get(name, field, true);
        if (value !== undefined) return value;
        if (!info.readable) throw new SecretUnreadableError('unknown_key', info.kid);
        throw new SecretNotFoundError(`${name} has no field ${field}`);
    };

    /** What a folder is as the API shows it. */
    /** The rules (or one subject) with a read-only `label` beside each subject the server can name. */
    const labelled = async <T extends { subject: { kind: string; id: string; label?: string } }>(items: T[]): Promise<T[]> => {
        if (!options.subjectLabels || !items.length) return items;
        const byKind = new Map<string, Set<string>>();
        for (const i of items) byKind.set(i.subject.kind, (byKind.get(i.subject.kind) ?? new Set()).add(i.subject.id));
        const names = new Map<string, Map<string, string>>();
        for (const [kind, ids] of byKind) names.set(kind, await options.subjectLabels(kind, [...ids]).catch(() => new Map<string, string>()));
        return items.map((i) => {
            const label = names.get(i.subject.kind)?.get(i.subject.id);
            return label ? { ...i, subject: { ...i.subject, label } } : i;
        });
    };
    const labelledAccess = async <A extends { rules: Array<{ subject: { kind: string; id: string; label?: string } }> }>(access: A): Promise<A> => ({ ...access, rules: await labelled(access.rules) });
    const folderDetail = async (req: Request, given: string) => {
        const view = viewOf(req);
        const path = given === '' ? SECRET_ROOT_FOLDER : given;
        const shown = path === SECRET_ROOT_FOLDER ? '' : path;
        const record = secrets.folderRecords().find((f) => f.path === path);
        const listed = view.folders().find((f) => f.path === path);
        if (!record && !listed && path !== SECRET_ROOT_FOLDER) return undefined;
        if (record && !listed && !secrets.permitFolder(path, personOf(req), 'read').allowed) return undefined;
        const [rules, inherited] = [await labelled(record?.rules ?? []), await labelled(secrets.inheritedRules(path))];
        return {
            path: shown,
            ...(record?.description ? { description: record.description } : {}),
            rules,
            inherit: record?.inherit !== false,
            count: path === SECRET_ROOT_FOLDER ? view.overview().total : (listed?.count ?? 0),
            inherited,
            ...(record ? { explicit: true, ...(record.createdAt ? { createdAt: record.createdAt } : {}), ...(record.updatedAt ? { updatedAt: record.updatedAt } : {}) } : {}),
        };
    };

    /** The routes of the vault as a whole that sit behind `/-/`: folders and the access check. */
    const collection = async (req: Request, res: Response, rest: string[], asMethod?: string): Promise<void> => {
        const method = asMethod ?? req.method;
        const [verb, ...tail] = rest;
        if (verb === 'access' && tail.length === 1 && tail[0] === 'check' && method === 'GET') {
            if (!need(req, res, SECRETS_READ)) return;
            const name = text(req.query.name) ?? '';
            if (!isValidSecretName(name)) return bad(res, 'name is the name of a secret', 'invalid', 400, { fields: { name: 'must be a secret name' } });
            const action = text(req.query.action) ?? 'read';
            if (!(QD_SECRET_ACTIONS as readonly string[]).includes(action)) return bad(res, `action is one of ${QD_SECRET_ACTIONS.join(', ')}`, 'invalid', 400, { fields: { action: `must be one of ${QD_SECRET_ACTIONS.join(', ')}` } });
            const subject = text(req.query.subject) ?? '';
            try {
                // A secret that is hidden and one that is not there answer alike (an administrator may check a name that is not there yet)
                const checked = viewOf(req).checkAccess(name, subject, action as QdSecretAction);
                if (!checked) return bad(res, `no secret ${name}`, 'not_found', 404);
                const [withLabel] = await labelled([{ subject: checked.subject }]);
                return void res.json({ name, action, ...checked, subject: withLabel.subject });
            } catch (err) {
                return fail(res, err);
            }
        }
        if (verb === 'folders' && tail.length >= 1) {
            const renaming = method === 'POST' && tail.length >= 2 && tail[tail.length - 1] === 'rename';
            const path = (renaming ? tail.slice(0, -1) : tail).join('/');
            try {
                if (renaming) {
                    if (!need(req, res, SECRETS_ADMIN)) return;
                    if (refuseUnknownKeys(res, req.body, ['to'])) return;
                    const to = (req.body ?? {}).to;
                    if (typeof to !== 'string' || to === '') return bad(res, 'to is the new path of the folder', 'invalid', 400, { fields: { to: 'is required' } });
                    const result = await secrets.renameFolder(path, to);
                    audit(req, 'secrets.folder.rename', `${path} -> ${to} (${result.renamed} renamed)`);
                    return void res.json(result);
                }
                if (method === 'GET') {
                    if (!need(req, res, SECRETS_READ)) return;
                    const detail = await folderDetail(req, path);
                    return detail ? void res.json(detail) : bad(res, `no folder ${path}`, 'not_found', 404);
                }
                if (method === 'PUT') {
                    if (!need(req, res, SECRETS_WRITE)) return;
                    const person = personOf(req);
                    if (refuseUnknownKeys(res, req.body, ['description', 'rules', 'inherit'])) return;
                    const body = (req.body ?? {}) as Record<string, unknown>;
                    // `rules: null` is no change, here and in what is written below
                    const rulesChange = (body.rules !== undefined && body.rules !== null) || body.inherit !== undefined;
                    const refusal = viewOf(req).folderChangeRefusal(path, rulesChange);
                    if (refusal) return bad(res, refusal.message, refusal.status === 404 ? 'not_found' : 'forbidden', refusal.status);
                    const known = secrets.folders().some((f) => f.path === path);
                    await secrets.putFolder(path, {
                        ...(body.description !== undefined ? { description: body.description as string | null } : {}),
                        ...(body.rules !== undefined && body.rules !== null ? { rules: body.rules as never } : {}),
                        ...(body.inherit !== undefined ? { inherit: body.inherit as boolean } : {}),
                    });
                    audit(req, 'secrets.folder.put', rulesChange ? `${path} (rules)` : path);
                    return void res.status(known ? 200 : 201).json(await folderDetail(req, path));
                }
                if (method === 'DELETE') {
                    if (!need(req, res, SECRETS_WRITE)) return;
                    const person = personOf(req);
                    if (!secrets.folderRecords().some((f) => f.path === path) || !secrets.permitFolder(path, person, 'read').allowed) return bad(res, `no folder ${path}`, 'not_found', 404);
                    if (!secrets.permitFolder(path, person, 'admin').allowed) return bad(res, `you may not delete the folder ${path}`, 'forbidden', 403);
                    await secrets.deleteFolder(path);
                    audit(req, 'secrets.folder.delete', path);
                    return void res.json({ deleted: true });
                }
            } catch (err) {
                return fail(res, err);
            }
        }
        if (verb === 'backends' && tail.length === 0 && method === 'GET') {
            if (!need(req, res, SECRETS_READ)) return;
            if (!options.mounts) return void res.json([]);
            return void res.json(options.mounts.backends().map((b) => ({ id: b.id, title: b.title, ...(b.description ? { description: b.description } : {}), capabilities: b.capabilities, fields: b.settings.map(fieldData) })));
        }
        if (verb === 'mounts') return mountRoutes(req, res, tail, method);
        bad(res, 'no such route', 'not_found', 404);
    };

    /** The routes of the mounts behind `/-/mounts`: reads need secrets:read, everything else secrets:admin. No answer holds a value. */
    const mountRoutes = async (req: Request, res: Response, tail: string[], method: string): Promise<void> => {
        const mounts = options.mounts;
        if (!mounts) return bad(res, 'no such route', 'not_found', 404);
        const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
        const label = (id: string): string => `${id} (${mounts.get(id)?.path ?? '?'})`;
        const body = (req.body ?? {}) as Record<string, unknown>;
        try {
            if (tail.length === 0 && method === 'GET') {
                if (!need(req, res, SECRETS_READ)) return;
                let paging;
                try {
                    paging = pagingOf(req.query);
                } catch (err) {
                    if (sendPagingError(err, res)) return;
                    throw err;
                }
                const all = mounts.list({ ...(text(req.query.q) ? { q: text(req.query.q) } : {}) }).items;
                const mine: QdSecretMountInfo[] = [];
                for (const info of all) {
                    const shown = await mountAs(req, info);
                    if (shown) mine.push(shown);
                }
                const from = (paging.page - 1) * paging.size;
                return void res.json({ items: mine.slice(from, from + paging.size), total: mine.length });
            }
            if (tail.length === 0 && method === 'POST') {
                if (!need(req, res, SECRETS_ADMIN)) return;
                if (refuseUnknownKeys(res, body, ['id', 'path', 'backend', 'description', 'settings', 'refreshSeconds', 'maxStaleSeconds', 'readOnly'])) return;
                if (body.settings !== undefined && !isObject(body.settings)) return bad(res, 'settings is an object', 'invalid', 400, { fields: { settings: 'must be an object' } });
                const info = await mounts.create({
                    ...(typeof body.id === 'string' ? { id: body.id } : {}),
                    path: body.path as string,
                    backend: body.backend as string,
                    ...(typeof body.description === 'string' ? { description: body.description } : {}),
                    settings: (body.settings ?? {}) as never,
                    ...(body.refreshSeconds !== undefined ? { refreshSeconds: body.refreshSeconds as number } : {}),
                    ...(body.maxStaleSeconds !== undefined ? { maxStaleSeconds: body.maxStaleSeconds as number } : {}),
                    ...(body.readOnly !== undefined ? { readOnly: body.readOnly as boolean } : {}),
                });
                audit(req, 'secrets.mount.create', label(info.id));
                return void res.status(201).json(info);
            }
            if (tail.length === 1 && tail[0] === 'test' && method === 'POST') {
                if (!need(req, res, SECRETS_ADMIN)) return;
                if (refuseUnknownKeys(res, body, ['backend', 'settings', 'id'])) return;
                if (typeof body.backend !== 'string') return bad(res, 'backend is required', 'invalid', 400, { fields: { backend: 'is required' } });
                if (body.settings !== undefined && !isObject(body.settings)) return bad(res, 'settings is an object', 'invalid', 400, { fields: { settings: 'must be an object' } });
                if (body.id !== undefined && typeof body.id !== 'string') return bad(res, 'id is text', 'invalid', 400, { fields: { id: 'must be text' } });
                const actor = actorOf(req);
                const slotId = mountTests.reserve(actor);
                if (slotId === undefined) return bad(res, 'too many tests: try again in a minute', 'rate_limited', 429, { retryAfterSeconds: Math.max(1, Math.ceil(mountTests.retryAfterMs(actor) / 1000)) });
                try {
                    const result = await mounts.test({ backend: body.backend, settings: (body.settings ?? {}) as never, ...(typeof body.id === 'string' ? { id: body.id } : {}) });
                    audit(req, 'secrets.mount.test', typeof body.id === 'string' ? body.id : `(unsaved ${body.backend})`);
                    return void res.json(result);
                } catch (err) {
                    // Settings that fail validation ran nothing: the slot is given back
                    if (err instanceof QdSecretMountError && err.code === 'invalid') mountTests.release(actor, slotId);
                    throw err;
                }
            }
            const id = tail[0];
            if (!id || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(id)) return bad(res, 'not a valid mount id', 'invalid', 400, { fields: { id: 'not a valid mount id' } });
            if (tail.length === 1 && method === 'GET') {
                if (!need(req, res, SECRETS_READ)) return;
                const found = mounts.get(id);
                const info = found ? await mountAs(req, found) : undefined;
                return info ? void res.json(info) : bad(res, `there is no mount ${id}`, 'not_found', 404);
            }
            if (tail.length === 1 && method === 'PUT') {
                if (!need(req, res, SECRETS_ADMIN)) return;
                if (refuseUnknownKeys(res, body, ['description', 'settings', 'refreshSeconds', 'maxStaleSeconds', 'readOnly', 'expectedVersion'])) return;
                const current = mounts.get(id);
                if (!current) return bad(res, `there is no mount ${id}`, 'not_found', 404);
                if (body.settings !== undefined && !isObject(body.settings)) return bad(res, 'settings is an object', 'invalid', 400, { fields: { settings: 'must be an object' } });
                if (body.expectedVersion !== undefined && !Number.isInteger(body.expectedVersion)) return bad(res, 'expectedVersion is a number', 'invalid', 400, { fields: { expectedVersion: 'must be a number' } });
                const info = await mounts.update(
                    id,
                    {
                        ...(typeof body.description === 'string' ? { description: body.description } : {}),
                        ...(body.settings !== undefined ? { settings: body.settings as never } : {}),
                        ...(body.refreshSeconds !== undefined ? { refreshSeconds: body.refreshSeconds as number } : {}),
                        ...(body.maxStaleSeconds !== undefined ? { maxStaleSeconds: body.maxStaleSeconds as number } : {}),
                        ...(body.readOnly !== undefined ? { readOnly: body.readOnly as boolean } : {}),
                    },
                    typeof body.expectedVersion === 'number' ? body.expectedVersion : current.version,
                );
                audit(req, 'secrets.mount.update', label(id));
                return void res.json(info);
            }
            if (tail.length === 1 && method === 'DELETE') {
                if (!need(req, res, SECRETS_ADMIN)) return;
                const was = label(id);
                if (!(await mounts.delete(id))) return bad(res, `there is no mount ${id}`, 'not_found', 404);
                audit(req, 'secrets.mount.delete', was);
                return void res.json({ deleted: true });
            }
            if (tail.length === 2 && tail[1] === 'test' && method === 'POST') {
                if (!need(req, res, SECRETS_ADMIN)) return;
                if (!mounts.get(id)) return bad(res, `there is no mount ${id}`, 'not_found', 404);
                if (!take(mountTests, req, res, 'tests')) return;
                const result = await mounts.test(id);
                audit(req, 'secrets.mount.test', id);
                return void res.json(result);
            }
            if (tail.length === 2 && tail[1] === 'refresh' && method === 'POST') {
                if (!need(req, res, SECRETS_ADMIN)) return;
                if (!mounts.get(id)) return bad(res, `there is no mount ${id}`, 'not_found', 404);
                const info = await mounts.refresh(id);
                audit(req, 'secrets.mount.refresh', id);
                return void res.json(info);
            }
        } catch (err) {
            return fail(res, err);
        }
        bad(res, 'no such route', 'not_found', 404);
    };

    router.all('/*', async (req, res) => {
        const segments = String((req.params as Record<string, string>)[0] ?? '').split('/');
        if (segments[0] === '-') return collection(req, res, segments.slice(1));
        // The folder routes as the Console writes them: /folders/<path>, the root at /folders/-/root, an action after /-/ (rename)
        if (segments[0] === 'folders' && segments.length >= 2) {
            const tail = segments.slice(1);
            if (tail.length === 2 && tail[0] === '-' && tail[1] === 'root') return collection(req, res, ['folders', SECRET_ROOT_FOLDER]);
            const d = tail.indexOf('-');
            if (d >= 0) {
                if (tail.slice(d + 1).join('/') === 'rename') return collection(req, res, ['folders', ...tail.slice(0, d), 'rename']);
                return bad(res, 'no such route', 'not_found', 404);
            }
            return collection(req, res, ['folders', ...tail]);
        }
        const dash = segments.indexOf('-');
        let nameParts = dash < 0 ? segments : segments.slice(0, dash);
        let action = dash < 0 ? [] : segments.slice(dash + 1);
        let legacyReveal = false;
        // The first-round form: POST /secrets/<name>/reveal with a reason
        if (dash < 0 && req.method === 'POST' && segments.length >= 2 && segments[segments.length - 1] === 'reveal') {
            nameParts = segments.slice(0, -1);
            action = ['reveal'];
            legacyReveal = true;
        }
        const baseName = nameParts.join('/');
        const method = req.method;
        const known = action.length === 0 ? ['GET', 'PUT', 'DELETE'].includes(method) : true;
        if (!known) return bad(res, 'no such route', 'not_found', 404);
        if (!isValidSecretName(baseName)) return bad(res, 'not a valid secret name', 'invalid_name');
        const e = envOf(req, res);
        if (!e) return;
        /** The key of the record the route is about: the secret, or its value in an environment. */
        const name = secretKey(baseName, e.env);
        const view = viewOf(req);
        const version = action[0] === 'versions' && action.length >= 2 ? Number(action[1]) : undefined;
        if (action[0] === 'versions' && action.length >= 2 && !(Number.isInteger(version) && (version as number) >= 1)) return bad(res, 'a version is a whole number from 1', 'invalid_request');

        try {
            // The secret itself
            if (action.length === 0) {
                if (method === 'GET') {
                    if (!need(req, res, SECRETS_READ)) return;
                    let info = await view.describe(name);
                    // `resolved`: an environment without a value of its own answers the base value, marked
                    if (!info && e.env && req.query.resolved === 'true') {
                        const base = await view.describe(baseName);
                        if (base) info = { ...base, fallback: true };
                    }
                    if (!info) return bad(res, `no secret ${name}`, 'not_found', 404);
                    return void res.json({ ...listItem(info, []), usedBy: e.env ? [] : options.usedBy(name) });
                }
                if (method === 'PUT') {
                    if (!need(req, res, SECRETS_WRITE)) return;
                    // Accepted: `write` on a folder lets its holder learn which names there are taken. A name the holder cannot read answers 404 here (the view refuses
                    // to overwrite what it hides) where a free name answers 201, and an import preview says the same of its rows; reading the folder stays with `read`.
                    const input = putOf(req, res, actorOf(req));
                    if (!input) return;
                    const existing = await view.describe(name);
                    if (existing?.managed) return bad(res, `${name} is managed by the server: change the setting or connection it belongs to`, 'managed', 409);
                    // What the service did decides the audit entry, never a comparison of timestamps
                    const { info, change } = await view.putWithChange(name, input);
                    if (change === 'created') audit(req, 'secrets.create', name);
                    else if (change === 'value' || change === 'both') audit(req, 'secrets.set', name);
                    else if (change === 'metadata') audit(req, 'secrets.update', name);
                    return void res.status(existing ? 200 : 201).json(listItem(info, []));
                }
                // DELETE
                if (!need(req, res, SECRETS_WRITE)) return;
                const existing = await view.describe(name);
                if (!existing) return bad(res, `no secret ${name}`, 'not_found', 404);
                if (existing.managed) return bad(res, `${name} is managed by the server: it is removed with the setting or connection it belongs to`, 'managed', 409);
                const uses = e.env ? [] : options.usedBy(name);
                if (uses.length && req.query.force !== 'true') {
                    return void res.status(409).json({ error: `${name} is used by ${uses.length} setting(s) or connection(s)`, code: 'in_use', usedBy: uses });
                }
                await view.delete(name);
                audit(req, 'secrets.delete', uses.length ? `${name} (forced, used by ${uses.length})` : name);
                return void res.json({ deleted: true });
            }

            // The actions behind /-/
            const [verb] = action;
            if (verb === 'reveal' && action.length === 1 && method === 'POST') return await reveal(req, res, name, undefined, legacyReveal);
            if (verb === 'rotate' && action.length === 1 && method === 'POST') {
                if (!need(req, res, SECRETS_WRITE)) return;
                if (refuseUnknownKeys(res, req.body, ['generate', 'value', 'field', 'comment'])) return;
                const body = (req.body ?? {}) as Record<string, unknown>;
                const existing = await view.describe(name);
                if (!existing) return bad(res, `no secret ${name}`, 'not_found', 404);
                if (existing.managed) return bad(res, `${name} is managed by the server`, 'managed', 409);
                if (body.comment !== undefined && (typeof body.comment !== 'string' || body.comment.length > 200)) return bad(res, 'comment is text of at most 200 characters', 'invalid', 400, { fields: { comment: 'at most 200 characters' } });
                if (body.field !== undefined && typeof body.field !== 'string') return bad(res, 'field is the name of a field', 'invalid', 400, { fields: { field: 'must be text' } });
                if (body.generate !== undefined && (typeof body.generate !== 'object' || body.generate === null || Array.isArray(body.generate))) return bad(res, 'generate is an object', 'invalid', 400, { fields: { generate: 'must be an object' } });
                if (body.value !== undefined && typeof body.value !== 'string') return bad(res, 'value is text', 'invalid', 400, { fields: { value: 'must be text' } });
                const info = await view.rotate(name, {
                    ...(body.generate !== undefined ? { generate: body.generate as SecretGenerateOptions } : {}),
                    ...(body.value !== undefined ? { value: body.value as string } : {}),
                    ...(body.field !== undefined ? { field: body.field as string } : {}),
                    ...(body.comment !== undefined ? { comment: body.comment as string } : {}),
                    by: actorOf(req),
                });
                audit(req, 'secrets.rotate', name);
                // Never a value: a generated one is in the vault only
                return void res.json(listItem(info, []));
            }
            if (verb === 'activity' && action.length === 1 && method === 'GET') {
                if (!need(req, res, SECRETS_READ)) return;
                const kind = req.query.kind;
                if (kind !== undefined && kind !== 'audit' && kind !== 'usage') return bad(res, 'kind is audit or usage');
                let paging;
                try {
                    paging = pagingOf(req.query);
                } catch (err) {
                    if (sendPagingError(err, res)) return;
                    throw err;
                }
                if (!(await view.describe(name))) return bad(res, `no secret ${name}`, 'not_found', 404);
                const items: Array<Record<string, unknown>> = [];
                if (kind !== 'audit') {
                    for (const u of secrets.usageOf(baseName)) items.push({ kind: 'usage', at: u.lastUsedAt, consumer: u.consumer, firstUsedAt: u.firstUsedAt, lastUsedAt: u.lastUsedAt, count: u.count });
                }
                if (kind !== 'usage') items.push(...(await secretAuditActivity(options, name, personOf(req))));
                items.sort((a, b) => (a.at! < b.at! ? 1 : a.at! > b.at! ? -1 : 0));
                const start = (paging.page - 1) * paging.size;
                return void res.json({ items: items.slice(start, start + paging.size), total: items.length });
            }
            if (verb === 'rules' && action.length === 1 && method === 'PUT') {
                if (!need(req, res, SECRETS_WRITE)) return;
                if (e.env) return bad(res, 'rules belong to the secret, not to one of its environments', 'invalid', 400, { fields: { env: 'rules take no environment' } });
                const existing = await view.describe(name);
                if (!existing) return bad(res, `no secret ${name}`, 'not_found', 404);
                if (existing.managed) return bad(res, `${name} is managed by the server and takes no rules`, 'managed', 409);
                if (!secrets.explicitlyGranted(name, personOf(req), 'admin', false)) return bad(res, 'changing the rules of a secret needs secrets:admin or the admin right on it', 'forbidden', 403);
                const body = (req.body ?? {}) as Record<string, unknown>;
                if (refuseUnknownKeys(res, body, ['rules', 'inherit'])) return;
                if (!Array.isArray(body.rules)) return bad(res, 'rules is a list', 'invalid', 400, { fields: { rules: 'must be a list' } });
                const info = await secrets.setRules(name, body.rules as never, body.inherit as boolean | undefined);
                audit(req, 'secrets.rules', `${name}: ${(body.rules as unknown[]).length} rule(s)${body.inherit === false ? ', not inherited' : ''}`);
                return void res.json({ ...listItem(info, []), access: await labelledAccess(view.readableAccess(name, secrets.explainAccess(name))) });
            }
            if (verb === 'access' && action.length === 1 && method === 'GET') {
                if (!need(req, res, SECRETS_READ)) return;
                const access = await view.explainAccess(name);
                if (!access) return bad(res, `no secret ${name}`, 'not_found', 404);
                return void res.json(await labelledAccess(access));
            }
            if (verb === 'versions') {
                if (action.length === 1 && method === 'GET') {
                    if (!need(req, res, SECRETS_READ)) return;
                    let paging;
                    try {
                        paging = pagingOf(req.query);
                    } catch (err) {
                        if (sendPagingError(err, res)) return;
                        throw err;
                    }
                    const result = await view.versions(name, { page: paging.page, size: paging.size });
                    return void res.json(result);
                }
                if (action.length === 3 && action[2] === 'reveal' && method === 'POST') return await reveal(req, res, name, version, false);
                if (action.length === 3 && action[2] === 'restore' && method === 'POST') {
                    if (!need(req, res, SECRETS_WRITE)) return;
                    const existing = await view.describe(name);
                    if (!existing) return bad(res, `no secret ${name}`, 'not_found', 404);
                    if (existing.managed) return bad(res, `${name} is managed by the server`, 'managed', 409);
                    const info = await view.restore(name, version as number, { by: actorOf(req) });
                    audit(req, 'secrets.restore', `${name} v${version}`);
                    return void res.json(listItem(info, []));
                }
                if (action.length === 2 && method === 'DELETE') {
                    if (!need(req, res, SECRETS_ADMIN)) return;
                    await view.deleteVersion(name, version as number);
                    audit(req, 'secrets.version.delete', `${name} v${version}`);
                    return void res.json({ deleted: true });
                }
            }
            return bad(res, 'no such route', 'not_found', 404);
        } catch (err) {
            fail(res, err);
        }
    });

    return router;
}
