import { Router, type Request, type Response } from 'express';
import {
    CLI_SECRET_ACTIONS,
    CLI_SECRET_ON_EXPIRY,
    CLI_SECRET_STATUSES,
    CLI_SECRET_TYPES,
    CliSecretError,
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
    type CliSecretAction,
    type CliSecretFilter,
    type CliSecretInfo,
    type CliSecretPut,
    type CliSecretStatus,
    type CliSecretType,
} from '@qodalis/cli-server-abstractions';
import { ActorRateLimit } from '../connections/rate-limit';
import { SECRET_GENERATE_KINDS, generateSecret, type SecretGenerateOptions } from './secret-generate';
import type { CliPlainTextSetting, CliSecretUse, CliSecrets } from './cli-secrets';
import type { SecretPerson } from './secret-access';

export type { CliPlainTextSetting, CliSecretUse };

/** What the API and the `secrets` command share. */
export interface CliSecretsApiOptions {
    secrets: CliSecrets;
    /** Where the vault keeps its records, as `status` says it: `file`, `settings-store` or `custom`. */
    backend?: string;
    /** The settings and connections that refer to a secret (`CliSecrets.usages`). */
    usedBy: (name: string) => CliSecretUse[];
    /** Writes an audit entry (set, metadata change, delete, reveal, migrate, rekey); never carries a value. */
    audit?: (entry: AuditEntry & { timestamp?: number }) => Promise<void>;
    /** The secret settings that hold plain text. */
    plainTextSettings: () => Promise<CliPlainTextSetting[]>;
    /** Moves them into the vault (idempotent). */
    migrate: () => Promise<{ moved: number; failed: number }>;
    /** Whether the caller of a request holds the permission (every one on a server without sign-in, except the admin ones for an anonymous caller). */
    can?: (req: Request, permission: string) => boolean;
    /** The same rule for a caller with no request (the commands): may an anonymous caller use the permission? */
    allowAnonymous?: (permission: string) => boolean;
    /** The limit of the reveal routes per caller (default 30 a minute). */
    revealRateLimit?: { max: number; windowMs: number };
    /** The folder the commands read `--file` from (`<dataDir>/secrets-input`). */
    inputDir?: string;
    /** The caller of a command as the rules of the vault judge them (default: the CLI caller, `secrets:admin` held). */
    callerPerson?: () => SecretPerson;
    /** The audit entries about a secret (its name in the details), newest first; without it the activity has no audit part. */
    auditEntries?: (name: string) => Promise<AuditEntry[]>;
}

export const SECRETS_READ = 'secrets:read';
export const SECRETS_WRITE = 'secrets:write';
export const SECRETS_REVEAL = 'secrets:reveal';
export const SECRETS_ADMIN = 'secrets:admin';

/** The audit entry of a change: the event, who did it and what (a name, a reason), never a value. */
export function secretAuditEntry(event: string, actor: string, details: string): AuditEntry & { timestamp: number } {
    return { timestamp: Date.now(), event, username: actor, actor, details } as AuditEntry & { timestamp: number };
}

const bad = (res: Response, message: string, code = 'invalid_request', status = 400, extra: object = {}): void => void res.status(status).json({ error: message, code, ...extra });

/** A secret as the list shows it: metadata, `readable`, its state and how many settings and connections use it. */
function listItem(info: CliSecretInfo, uses: CliSecretUse[]) {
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
 * `/api/v1/qcli/secrets` (the gate requires `secrets:read`; each route checks its own permission). A secret's name is a path, so its
 * own actions sit behind `/-/` (`GET /prod/db/-/versions`). Values are in no answer except the reveal routes.
 */
export function createSecretsRouter(options: CliSecretsApiOptions): Router {
    const router = Router();
    const { secrets } = options;
    const reveals = new ActorRateLimit(options.revealRateLimit?.max ?? 30, options.revealRateLimit?.windowMs ?? 60_000);
    const actorOf = (req: Request): string => req.qcliServerAuth?.userName ?? 'anonymous';
    /** Who the rules judge: the signed-in person (or the token's owner) and whether they hold `secrets:admin`. */
    const personOf = (req: Request): SecretPerson => {
        const a = req.qcliServerAuth;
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
        if (err instanceof CliSecretError) {
            const status = err.code === 'invalid' ? 400 : err.code === 'scope' || err.code === 'forbidden' ? 403 : err.code === 'too_large' ? 413 : err.code === 'not_found' ? 404 : 409;
            return bad(res, err.message, err.code, status);
        }
        throw err;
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
        const filter: CliSecretFilter = { page: paging.page, size: paging.size };
        if (typeof q.q === 'string' && q.q) filter.q = q.q;
        // `owner=` (empty) or `owner=none`: the shared secrets
        if (typeof q.owner === 'string') filter.owner = q.owner === '' || q.owner === 'none' ? null : q.owner;
        if (q.managed === 'true' || q.managed === 'false') filter.managed = q.managed === 'true';
        if (typeof q.folder === 'string') filter.folder = q.folder.replace(/^\/+|\/+$/g, '');
        if (q.direct === 'true') filter.direct = true;
        if (q.type !== undefined) {
            if (typeof q.type !== 'string' || !CLI_SECRET_TYPES.includes(q.type as CliSecretType)) return bad(res, `type is one of ${CLI_SECRET_TYPES.join(', ')}`);
            filter.type = q.type as CliSecretType;
        }
        if (q.status !== undefined) {
            if (typeof q.status !== 'string' || !CLI_SECRET_STATUSES.includes(q.status as CliSecretStatus)) return bad(res, `status is one of ${CLI_SECRET_STATUSES.join(', ')}`);
            filter.status = q.status as CliSecretStatus;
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

    router.get('/overview', async (req, res) => {
        if (!need(req, res, SECRETS_READ)) return;
        const plain = await options.plainTextSettings();
        res.json({ ...viewOf(req).overview(), environment: secrets.environment ?? null, environments: secrets.knownEnvironments(), plainTextSettings: plain.length, mounts: [] });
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

    /** The write body, checked: `value` or `fields` for the content, the metadata, `expectedVersion` and `comment`. */
    const putOf = (req: Request, res: Response, by: string): CliSecretPut | undefined => {
        const body = (req.body ?? {}) as Record<string, unknown>;
        const input: CliSecretPut = { by };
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
            input.type = body.type as CliSecretType;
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
            if (typeof body.onExpiry !== 'string' || !CLI_SECRET_ON_EXPIRY.includes(body.onExpiry as never)) return void bad(res, 'onExpiry is warn or block', 'invalid', 400, { fields: { onExpiry: `must be one of ${CLI_SECRET_ON_EXPIRY.join(', ')}` } });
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
    const revealCurrent = async (view: ReturnType<typeof viewOf>, name: string, field: string | undefined, info: CliSecretInfo): Promise<string> => {
        const value = await view.get(name, field, true);
        if (value !== undefined) return value;
        if (!info.readable) throw new SecretUnreadableError('unknown_key', info.kid);
        throw new SecretNotFoundError(`${name} has no field ${field}`);
    };

    /** What a folder is as the API shows it. */
    const folderDetail = (req: Request, path: string) => {
        const view = viewOf(req);
        const record = secrets.folderRecords().find((f) => f.path === path);
        const listed = view.folders().find((f) => f.path === path);
        if (!record && !listed) return undefined;
        if (record && !listed && !secrets.permitFolder(path, personOf(req), 'read').allowed) return undefined;
        return {
            path,
            ...(record?.description ? { description: record.description } : {}),
            rules: record?.rules ?? [],
            inherit: record?.inherit !== false,
            count: listed?.count ?? 0,
            ...(record ? { explicit: true, ...(record.createdAt ? { createdAt: record.createdAt } : {}), ...(record.updatedAt ? { updatedAt: record.updatedAt } : {}) } : {}),
        };
    };

    /** The routes of the vault as a whole that sit behind `/-/`: folders and the access check. */
    const collection = async (req: Request, res: Response, rest: string[]): Promise<void> => {
        const method = req.method;
        const [verb, ...tail] = rest;
        if (verb === 'access' && tail.length === 1 && tail[0] === 'check' && method === 'GET') {
            if (!need(req, res, SECRETS_READ)) return;
            const name = text(req.query.name) ?? '';
            if (!isValidSecretName(name)) return bad(res, 'name is the name of a secret', 'invalid', 400, { fields: { name: 'must be a secret name' } });
            const action = text(req.query.action) ?? 'read';
            if (!(CLI_SECRET_ACTIONS as readonly string[]).includes(action)) return bad(res, `action is one of ${CLI_SECRET_ACTIONS.join(', ')}`, 'invalid', 400, { fields: { action: `must be one of ${CLI_SECRET_ACTIONS.join(', ')}` } });
            const view = viewOf(req);
            if (secrets.describeSync(name) && !view.sees(name)) return bad(res, `no secret ${name}`, 'not_found', 404);
            const subject = text(req.query.subject) ?? '';
            try {
                return void res.json({ name, action, ...secrets.checkSubject(name, subject, action as CliSecretAction) });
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
                    const to = (req.body ?? {}).to;
                    if (typeof to !== 'string' || to === '') return bad(res, 'to is the new path of the folder', 'invalid', 400, { fields: { to: 'is required' } });
                    const result = await secrets.renameFolder(path, to);
                    audit(req, 'secrets.folder.rename', `${path} -> ${to} (${result.renamed} renamed)`);
                    return void res.json(result);
                }
                if (method === 'GET') {
                    if (!need(req, res, SECRETS_READ)) return;
                    const detail = folderDetail(req, path);
                    return detail ? void res.json(detail) : bad(res, `no folder ${path}`, 'not_found', 404);
                }
                if (method === 'PUT') {
                    if (!need(req, res, SECRETS_WRITE)) return;
                    const person = personOf(req);
                    const body = (req.body ?? {}) as Record<string, unknown>;
                    if (secrets.folderRecords().some((f) => f.path === path) && !secrets.permitFolder(path, person, 'read').allowed) return bad(res, `no folder ${path}`, 'not_found', 404);
                    const rulesChange = body.rules !== undefined || body.inherit !== undefined;
                    const allowed = rulesChange ? secrets.explicitlyGranted(path, person, 'admin', true) : secrets.permitFolder(path, person, 'write').allowed;
                    if (!allowed) return bad(res, rulesChange ? 'changing the rules of a folder needs secrets:admin or the admin right on it' : `you may not change the folder ${path}`, 'forbidden', 403);
                    const known = secrets.folders().some((f) => f.path === path);
                    await secrets.putFolder(path, {
                        ...(body.description !== undefined ? { description: body.description as string | null } : {}),
                        ...(body.rules !== undefined ? { rules: body.rules as never } : {}),
                        ...(body.inherit !== undefined ? { inherit: body.inherit as boolean } : {}),
                    });
                    audit(req, 'secrets.folder.put', rulesChange ? `${path} (rules)` : path);
                    return void res.status(known ? 200 : 201).json(folderDetail(req, path));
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
        bad(res, 'no such route', 'not_found', 404);
    };

    router.all('/*', async (req, res) => {
        const segments = String((req.params as Record<string, string>)[0] ?? '').split('/');
        if (segments[0] === '-') return collection(req, res, segments.slice(1));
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
                    const info = await view.describe(name);
                    if (!info) return bad(res, `no secret ${name}`, 'not_found', 404);
                    return void res.json({ ...listItem(info, []), usedBy: e.env ? [] : options.usedBy(name) });
                }
                if (method === 'PUT') {
                    if (!need(req, res, SECRETS_WRITE)) return;
                    const input = putOf(req, res, actorOf(req));
                    if (!input) return;
                    const existing = await view.describe(name);
                    if (existing?.managed) return bad(res, `${name} is managed by the server: change the setting or connection it belongs to`, 'managed', 409);
                    const info = await view.put(name, input);
                    if (!existing) audit(req, 'secrets.create', name);
                    else if (info.version !== existing.version) audit(req, 'secrets.set', name);
                    else if (info.updatedAt !== existing.updatedAt) audit(req, 'secrets.update', name);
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
                if (kind !== 'usage' && options.auditEntries) {
                    for (const e of await options.auditEntries(name)) {
                        const details = String(e.details ?? '');
                        if (details !== name && !details.startsWith(`${name} `) && !details.startsWith(`${name}#`) && !details.startsWith(`${name}:`)) continue;
                        items.push({ kind: 'audit', at: new Date(e.timestamp ?? Date.now()).toISOString(), event: e.event, actor: e.actor ?? e.username, details });
                    }
                }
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
                if (!Array.isArray(body.rules)) return bad(res, 'rules is a list', 'invalid', 400, { fields: { rules: 'must be a list' } });
                const info = await secrets.setRules(name, body.rules as never, body.inherit as boolean | undefined);
                audit(req, 'secrets.rules', `${name}: ${(body.rules as unknown[]).length} rule(s)${body.inherit === false ? ', not inherited' : ''}`);
                return void res.json({ ...listItem(info, []), access: secrets.explainAccess(name) });
            }
            if (verb === 'access' && action.length === 1 && method === 'GET') {
                if (!need(req, res, SECRETS_READ)) return;
                if (!(await view.describe(name))) return bad(res, `no secret ${name}`, 'not_found', 404);
                return void res.json(secrets.explainAccess(name));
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
