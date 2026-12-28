import { Router, type Request, type Response } from 'express';
import {
    CLI_SECRET_NAME_PATTERN,
    CliSecretError,
    pagingOf,
    sendPagingError,
    type AuditEntry,
    type CliSecretInfo,
} from '@qodalis/cli-server-abstractions';
import type { CliPlainTextSetting, CliSecretUse, CliSecrets } from './cli-secrets';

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
}

export const SECRETS_READ = 'secrets:read';
export const SECRETS_WRITE = 'secrets:write';
export const SECRETS_REVEAL = 'secrets:reveal';
export const SECRETS_ADMIN = 'secrets:admin';

/** The audit entry of a change: the event, who did it and what (a name, a reason), never a value. */
export function secretAuditEntry(event: string, actor: string, details: string): AuditEntry & { timestamp: number } {
    return { timestamp: Date.now(), event, username: actor, actor, details } as AuditEntry & { timestamp: number };
}

const bad = (res: Response, message: string, code = 'invalid_request', status = 400): void => void res.status(status).json({ error: message, code });

/** A secret as the list shows it: metadata, `readable` and how many settings and connections use it. */
function listItem(info: CliSecretInfo, uses: CliSecretUse[]) {
    return { ...info, usedBy: { settings: uses.filter((u) => u.kind === 'setting').length, connections: uses.filter((u) => u.kind === 'connection').length } };
}

/**
 * `/api/v1/qcli/secrets` (the gate requires `secrets:read`; each route checks its own permission): the vault's secrets, its status,
 * writing, deleting, revealing one value (with a reason, audited), moving plain-text settings in and re-wrapping the keys. A value is
 * in no answer except `POST /{name}/reveal`.
 */
export function createSecretsRouter(options: CliSecretsApiOptions): Router {
    const router = Router();
    const { secrets } = options;
    const actorOf = (req: Request): string => req.qcliServerAuth?.userName ?? 'anonymous';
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
        if (err instanceof CliSecretError) {
            const status = err.code === 'invalid' ? 400 : err.code === 'scope' ? 403 : 409;
            return bad(res, err.message, err.code, status);
        }
        throw err;
    };
    const nameOf = (req: Request, res: Response): string | undefined => {
        const name = String(req.params.name ?? '');
        if (!CLI_SECRET_NAME_PATTERN.test(name)) {
            bad(res, 'not a valid secret name', 'invalid_name');
            return undefined;
        }
        return name;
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
        const filter: { page: number; size: number; q?: string; owner?: string | null; managed?: boolean } = { page: paging.page, size: paging.size };
        if (typeof req.query.q === 'string' && req.query.q) filter.q = req.query.q;
        // `owner=` (empty) or `owner=none`: the shared secrets
        if (typeof req.query.owner === 'string') filter.owner = req.query.owner === '' || req.query.owner === 'none' ? null : req.query.owner;
        if (req.query.managed === 'true' || req.query.managed === 'false') filter.managed = req.query.managed === 'true';
        const result = await secrets.list(filter);
        res.json({ items: result.items.map((i) => listItem(i, options.usedBy(i.name))), total: result.total });
    });

    router.get('/status', async (req, res) => {
        if (!need(req, res, SECRETS_READ)) return;
        const status = secrets.status();
        const plain = await options.plainTextSettings();
        res.json({
            backend: options.backend ?? 'file',
            keySource: status.keySource,
            ...(status.kid ? { kid: status.kid } : {}),
            previousKids: status.previousKids,
            unreadable: status.unreadable,
            needsRekey: status.needsRekey,
            writable: status.writable,
            plainTextSettings: plain,
        });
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

    router.get('/:name', async (req, res) => {
        if (!need(req, res, SECRETS_READ)) return;
        const name = nameOf(req, res);
        if (!name) return;
        const info = await secrets.describe(name);
        if (!info) return bad(res, `no secret ${name}`, 'not_found', 404);
        res.json({ ...info, usedBy: options.usedBy(name) });
    });

    router.put('/:name', async (req, res) => {
        if (!need(req, res, SECRETS_WRITE)) return;
        const name = nameOf(req, res);
        if (!name) return;
        const body = (req.body ?? {}) as { value?: unknown; description?: unknown; owner?: unknown };
        if (body.value !== undefined && typeof body.value !== 'string') return bad(res, 'value is text');
        if (body.description !== undefined && typeof body.description !== 'string') return bad(res, 'description is text');
        if (body.owner !== undefined && body.owner !== null && (typeof body.owner !== 'string' || !body.owner)) return bad(res, 'owner is a plugin id or null');
        const existing = await secrets.describe(name);
        if (existing?.managed) return bad(res, `${name} is managed by the server: change the setting or connection it belongs to`, 'managed', 409);
        try {
            if (body.value === undefined) {
                // Metadata only: the same value, sealed again at the next version
                if (!existing) return bad(res, 'value is required to create a secret');
                // Nothing to change (the same description and owner): the secret is not sealed again and keeps its version
                if ((body.description === undefined || body.description === (existing.description ?? '')) && (body.owner === undefined || body.owner === existing.owner)) return void res.json(existing);
                const current = await secrets.get(name);
                if (current === undefined) return bad(res, `${name} cannot be read with this server's keys (it needs ${existing.kid})`, 'unreadable', 409);
                const info = await secrets.set(name, current, {
                    ...(body.description !== undefined ? { description: body.description as string } : {}),
                    ...(body.owner !== undefined ? { owner: body.owner as string | null } : {}),
                });
                audit(req, 'secrets.update', name);
                return void res.json(info);
            }
            const info = await secrets.set(name, body.value, {
                ...(body.description !== undefined ? { description: body.description as string } : {}),
                ...(body.owner !== undefined ? { owner: body.owner as string | null } : {}),
            });
            audit(req, existing ? 'secrets.set' : 'secrets.create', name);
            res.status(existing ? 200 : 201).json(info);
        } catch (err) {
            fail(res, err);
        }
    });

    router.delete('/:name', async (req, res) => {
        if (!need(req, res, SECRETS_WRITE)) return;
        const name = nameOf(req, res);
        if (!name) return;
        const existing = await secrets.describe(name);
        if (!existing) return bad(res, `no secret ${name}`, 'not_found', 404);
        if (existing.managed) return bad(res, `${name} is managed by the server: it is removed with the setting or connection it belongs to`, 'managed', 409);
        const uses = options.usedBy(name);
        if (uses.length && req.query.force !== 'true') {
            return void res.status(409).json({ error: `${name} is used by ${uses.length} setting(s) or connection(s)`, code: 'in_use', usedBy: uses });
        }
        try {
            await secrets.delete(name);
        } catch (err) {
            return fail(res, err);
        }
        audit(req, 'secrets.delete', uses.length ? `${name} (forced, used by ${uses.length})` : name);
        res.json({ deleted: true });
    });

    router.post('/:name/reveal', async (req, res) => {
        if (!need(req, res, SECRETS_REVEAL)) return;
        const name = nameOf(req, res);
        if (!name) return;
        const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';
        if (reason.length < 3 || reason.length > 200) return bad(res, 'reason is required: 3 to 200 characters');
        const info = await secrets.describe(name);
        if (!info) return bad(res, `no secret ${name}`, 'not_found', 404);
        const value = await secrets.get(name);
        if (value === undefined) return bad(res, `${name} cannot be read with this server's keys (it needs ${info.kid})`, 'unreadable', 409);
        // The value leaves only when the reveal is on record
        try {
            await auditNow(req, 'secrets.reveal', `${name}: ${reason}`);
        } catch {
            return bad(res, 'the reveal could not be audited, so the value is not returned', 'audit_failed', 500);
        }
        res.json({ value });
    });

    return router;
}
