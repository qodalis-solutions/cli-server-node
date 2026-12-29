import { Router, type Request, type Response } from 'express';
import {
    CLI_CONNECTION_NAME_PATTERN,
    CliConnectionError,
    CliSecretError,
    pagingOf,
    sendPagingError,
    type AuditEntry,
    type CliConfigSettingDefinition,
    type CliConnectionRecord,
    type CliConnectionTypeDescriptor,
    type CliConnectionUse,
} from '@qodalis/cli-server-abstractions';
import type { CliConnections } from './cli-connections';
import { ActorRateLimit } from './rate-limit';
import type { SecretPerson } from '../secrets/secret-access';

/** What the API and the `connections` command share. */
export interface CliConnectionsApiOptions {
    connections: CliConnections;
    /** Writes an audit entry (create, update, delete, default, test); never carries a value. */
    audit?: (entry: AuditEntry & { timestamp?: number }) => Promise<void>;
    /** The limit of the test routes per caller (default 10 per minute). */
    rateLimit?: { max: number; windowMs: number };
    /** Whether the caller of a request holds the permission (every one on a server without sign-in, except the admin ones for an anonymous caller). */
    can?: (req: Request, permission: string) => boolean;
    /** The same rule for a caller with no request (the commands): may an anonymous caller use the permission? */
    allowAnonymous?: (permission: string) => boolean;
    /** Who the rules of the vault judge for a request (a reference in a connection needs the right to use the secret); default: the signed-in person, an administrator when they hold `secrets:admin`. */
    personOf?: (req: Request) => SecretPerson;
    /** The same for a command (no request): the caller of the command as the rules of the vault judge them. Without it a command's references are not judged by the rules of people. */
    callerPerson?: () => SecretPerson;
}

export const CONNECTIONS_READ = 'connections:read';
export const CONNECTIONS_WRITE = 'connections:write';
/** The permissions that may read the names of the connections for a picker. */
export const CONNECTION_CHOICE_PERMISSIONS = [CONNECTIONS_READ, 'config:read', 'data:admin'];

/** The audit entry of a change: the event, who did it and which connection, never a value. */
export function connectionAuditEntry(event: string, actor: string, details: string): AuditEntry & { timestamp: number } {
    return { timestamp: Date.now(), event, username: actor, actor, details } as AuditEntry & { timestamp: number };
}

/** A field as the API shows it: plain data, no functions. */
export function fieldData(f: CliConfigSettingDefinition): Record<string, unknown> {
    return {
        key: f.key,
        label: f.label ?? f.key,
        description: f.description ?? '',
        type: f.type,
        default: f.default ?? null,
        validation: f.validation ?? {},
        ...(f.placeholder ? { placeholder: f.placeholder } : {}),
        ...(f.advanced ? { advanced: true } : {}),
        ...(f.group ? { group: f.group } : {}),
        ...(f.visibleWhen ? { visibleWhen: f.visibleWhen } : {}),
        ...(f.endpoint === true ? { endpoint: true } : {}),
    };
}

function typeData(connections: CliConnections, d: CliConnectionTypeDescriptor) {
    return {
        id: d.id,
        title: d.title,
        kind: d.kind,
        ...(d.dialect ? { dialect: d.dialect } : {}),
        fields: d.fields.map(fieldData),
        testable: connections.testable(d.id),
    };
}

const STATUS: Record<CliConnectionError['code'], number> = { invalid: 400, not_found: 404, exists: 409, in_use: 409, read_only_origin: 409, default_in_code: 409, version_conflict: 409 };

const bad = (res: Response, message: string, code = 'invalid', status = 400, extra: Record<string, unknown> = {}): void => void res.status(status).json({ error: message, code, ...extra });

/**
 * Answers 400 `invalid` naming the first key of the body that the route does not take (a body that is no object is left to the route):
 * a key that is ignored would let a request look like it worked. True when it answered.
 */
export function refuseUnknownKeys(res: Response, body: unknown, allowed: readonly string[]): boolean {
    if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
    const key = Object.keys(body).find((k) => !allowed.includes(k));
    if (key === undefined) return false;
    bad(res, `${JSON.stringify(key)} is not a field of this request: it takes ${allowed.join(', ')}`, 'invalid', 400, { fields: { [key]: 'is not a field of this request' } });
    return true;
}

/**
 * `/api/v1/qcli/connections` (the gate requires `connections:read` for reads and `connections:write` for the rest, except `/choices`, which any of
 * `connections:read`, `config:read` and `data:admin` may read): types, connections, defaults, tests. A secret value is in no answer.
 */
export function createConnectionsRouter(options: CliConnectionsApiOptions): Router {
    const router = Router();
    const { connections } = options;
    const limit = options.rateLimit ?? { max: 10, windowMs: 60_000 };
    const calls = new ActorRateLimit(limit.max, limit.windowMs);
    const actorOf = (req: Request): string => req.qcliServerAuth?.userName ?? 'anonymous';
    const audit = (req: Request, event: string, details: string): void => {
        void options.audit?.(connectionAuditEntry(event, actorOf(req), details))?.catch?.(() => undefined);
    };
    const allowed = (req: Request, permission: string): boolean => !options.can || options.can(req, permission);
    /** Who the rules of the vault judge: the signed-in person (or the token's owner) and whether they hold `secrets:admin`. */
    const personOf = (req: Request): SecretPerson => {
        if (options.personOf) return options.personOf(req);
        const a = req.qcliServerAuth;
        return {
            kind: 'person',
            ...(a?.userId ? { userId: a.userId } : {}),
            ...(a?.userName ? { userName: a.userName } : {}),
            ...(a?.groups ? { groups: a.groups } : {}),
            ...(a?.tokenId ? { tokenId: a.tokenId } : {}),
            admin: allowed(req, 'secrets:admin'),
        };
    };
    const need = (req: Request, res: Response, permission: string): boolean => {
        if (allowed(req, permission)) return true;
        res.status(403).json({ error: `forbidden: missing permission ${permission}`, code: 'forbidden' });
        return false;
    };
    const fail = (res: Response, err: unknown): void => {
        if (err instanceof CliConnectionError) {
            return bad(res, err.message, err.code, STATUS[err.code], { ...(err.fields ? { fields: err.fields } : {}), ...(err.usedBy ? { usedBy: err.usedBy } : {}) });
        }
        if (err instanceof CliSecretError) {
            const fields = err.code === 'invalid' ? { fields: { settings: err.message } } : {};
            return bad(res, err.message, err.code, err.code === 'invalid' ? 400 : err.code === 'scope' ? 403 : 409, fields);
        }
        throw err;
    };
    const nameOf = (req: Request, res: Response): string | undefined => {
        const name = String(req.params.name ?? '');
        if (!CLI_CONNECTION_NAME_PATTERN.test(name)) {
            bad(res, 'not a valid connection name', 'invalid', 400, { fields: { name: 'not a valid connection name' } });
            return undefined;
        }
        return name;
    };
    const uses = (name: string): CliConnectionUse[] => connections.usedBy(name);
    const withUsage = (record: CliConnectionRecord) => {
        // The counts are the settings and sources that name the connection; an empty setting that falls back to the default is listed in `usedBy` of one connection but not counted
        const list = uses(record.name).filter((u) => !u.implicit);
        return {
            ...record,
            usedBy: { total: list.length, settings: list.filter((u) => u.kind === 'setting').length, sources: list.filter((u) => u.kind === 'source').length },
            ...(record.isDefault && connections.defaultInCode(record.kind) ? { defaultInCode: true } : {}),
        };
    };
    const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

    router.use((_req, res, next) => {
        res.setHeader('Cache-Control', 'no-store');
        next();
    });

    router.get('/types', (req, res) => {
        if (!need(req, res, CONNECTIONS_READ)) return;
        res.json(connections.types().map((d) => typeData(connections, d)));
    });

    router.get('/choices', (req, res) => {
        if (!CONNECTION_CHOICE_PERMISSIONS.some((p) => allowed(req, p))) {
            res.status(403).json({ error: `forbidden: missing permission ${CONNECTION_CHOICE_PERMISSIONS.join(' or ')}`, code: 'forbidden' });
            return;
        }
        const kind = typeof req.query.kind === 'string' && req.query.kind ? req.query.kind : undefined;
        const types = typeof req.query.types === 'string' && req.query.types ? req.query.types.split(',').map((t) => t.trim()).filter(Boolean) : undefined;
        res.json(
            connections
                .list({ ...(kind ? { kind } : {}) })
                .items.filter((c) => !types?.length || types.includes(c.type))
                .map((c) => ({
                    name: c.name,
                    type: c.type,
                    kind: c.kind,
                    ...(c.description ? { description: c.description } : {}),
                    isDefault: c.isDefault,
                    ...(c.lastTest ? { lastTest: c.lastTest } : {}),
                })),
        );
    });

    router.get('/', (req, res) => {
        if (!need(req, res, CONNECTIONS_READ)) return;
        let paging;
        try {
            paging = pagingOf(req.query);
        } catch (err) {
            if (sendPagingError(err, res)) return;
            throw err;
        }
        const text = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);
        const result = connections.list({ page: paging.page, size: paging.size, q: text(req.query.q), kind: text(req.query.kind), type: text(req.query.type) });
        res.json({ items: result.items.map(withUsage), total: result.total });
    });

    router.post('/test', async (req, res) => {
        if (!need(req, res, CONNECTIONS_WRITE)) return;
        if (refuseUnknownKeys(res, req.body, ['type', 'settings', 'name'])) return;
        const body = (req.body ?? {}) as { type?: unknown; settings?: unknown; name?: unknown };
        if (typeof body.type !== 'string') return bad(res, 'type is required', 'invalid', 400, { fields: { type: 'is required' } });
        if (body.settings !== undefined && !isObject(body.settings)) return bad(res, 'settings is an object', 'invalid', 400, { fields: { settings: 'must be an object' } });
        if (body.name !== undefined && typeof body.name !== 'string') return bad(res, 'name is text', 'invalid', 400, { fields: { name: 'must be text' } });
        const slot = calls.reserve(actorOf(req));
        if (slot === undefined) return bad(res, 'too many tests: try again in a minute', 'rate_limited', 429);
        try {
            const result = await connections.test({ type: body.type, settings: (body.settings ?? {}) as never, ...(typeof body.name === 'string' ? { name: body.name } : {}) }, personOf(req));
            audit(req, 'connections.test', typeof body.name === 'string' ? body.name : `(unsaved ${body.type})`);
            res.json(result);
        } catch (err) {
            // Settings that fail validation ran nothing: the slot is given back
            if (err instanceof CliConnectionError && err.code === 'invalid') calls.release(actorOf(req), slot);
            fail(res, err);
        }
    });

    router.get('/:name', (req, res) => {
        if (!need(req, res, CONNECTIONS_READ)) return;
        const name = nameOf(req, res);
        if (!name) return;
        const record = connections.get(name);
        if (!record) return bad(res, `no connection ${name}`, 'not_found', 404);
        res.json({ ...record, usedBy: uses(name), ...(record.isDefault && connections.defaultInCode(record.kind) ? { defaultInCode: true } : {}) });
    });

    router.post('/', async (req, res) => {
        if (!need(req, res, CONNECTIONS_WRITE)) return;
        if (refuseUnknownKeys(res, req.body, ['name', 'type', 'description', 'settings', 'default'])) return;
        const body = (req.body ?? {}) as { name?: unknown; type?: unknown; description?: unknown; settings?: unknown; default?: unknown };
        if (typeof body.name !== 'string') return bad(res, 'name is required', 'invalid', 400, { fields: { name: 'is required' } });
        if (typeof body.type !== 'string') return bad(res, 'type is required', 'invalid', 400, { fields: { type: 'is required' } });
        if (body.settings !== undefined && !isObject(body.settings)) return bad(res, 'settings is an object', 'invalid', 400, { fields: { settings: 'must be an object' } });
        if (body.description !== undefined && typeof body.description !== 'string') return bad(res, 'description is text', 'invalid', 400, { fields: { description: 'must be text' } });
        try {
            const record = await connections.create({
                name: body.name,
                type: body.type,
                ...(typeof body.description === 'string' ? { description: body.description } : {}),
                settings: (body.settings ?? {}) as never,
                ...(body.default === true ? { default: true } : {}),
            }, { caller: personOf(req) });
            audit(req, 'connections.create', record.name);
            res.status(201).json(record);
        } catch (err) {
            fail(res, err);
        }
    });

    router.put('/:name/default', async (req, res) => {
        if (!need(req, res, CONNECTIONS_WRITE)) return;
        const name = nameOf(req, res);
        if (!name) return;
        try {
            await connections.setDefault(name);
            audit(req, 'connections.default', name);
            res.json(connections.get(name));
        } catch (err) {
            fail(res, err);
        }
    });

    router.put('/:name', async (req, res) => {
        if (!need(req, res, CONNECTIONS_WRITE)) return;
        const name = nameOf(req, res);
        if (!name) return;
        if (refuseUnknownKeys(res, req.body, ['description', 'settings', 'expectedVersion'])) return;
        const body = (req.body ?? {}) as { description?: unknown; settings?: unknown; expectedVersion?: unknown };
        if (body.settings !== undefined && !isObject(body.settings)) return bad(res, 'settings is an object', 'invalid', 400, { fields: { settings: 'must be an object' } });
        if (body.description !== undefined && typeof body.description !== 'string') return bad(res, 'description is text', 'invalid', 400, { fields: { description: 'must be text' } });
        if (body.expectedVersion !== undefined && !Number.isInteger(body.expectedVersion)) return bad(res, 'expectedVersion is a number', 'invalid', 400, { fields: { expectedVersion: 'must be a number' } });
        const current = connections.get(name);
        if (!current) return bad(res, `no connection ${name}`, 'not_found', 404);
        try {
            const { record, restartNeeded } = await connections.update(
                name,
                { ...(typeof body.description === 'string' ? { description: body.description } : {}), settings: (body.settings ?? {}) as never },
                typeof body.expectedVersion === 'number' ? body.expectedVersion : current.version,
                personOf(req),
            );
            audit(req, 'connections.update', name);
            res.json({ ...record, restartNeeded });
        } catch (err) {
            fail(res, err);
        }
    });

    router.delete('/:name', async (req, res) => {
        if (!need(req, res, CONNECTIONS_WRITE)) return;
        const name = nameOf(req, res);
        if (!name) return;
        try {
            const force = req.query.force === 'true';
            const list = uses(name);
            if (!(await connections.delete(name, { force }))) return bad(res, `no connection ${name}`, 'not_found', 404);
            audit(req, 'connections.delete', force && list.length ? `${name} (forced, used by ${list.length})` : name);
            res.json({ deleted: true });
        } catch (err) {
            fail(res, err);
        }
    });

    router.post('/:name/test', async (req, res) => {
        if (!need(req, res, CONNECTIONS_WRITE)) return;
        const name = nameOf(req, res);
        if (!name) return;
        if (!connections.get(name)) return bad(res, `no connection ${name}`, 'not_found', 404);
        if (calls.reserve(actorOf(req)) === undefined) return bad(res, 'too many tests: try again in a minute', 'rate_limited', 429);
        try {
            const result = await connections.test(name);
            audit(req, 'connections.test', name);
            res.json(result);
        } catch (err) {
            fail(res, err);
        }
    });

    return router;
}
