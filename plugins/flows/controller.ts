import { qdEtag, qdSendCached, QdCacheControl } from '@qodalis/server-abstractions';
import { PagingError, hasQdPermission } from '@qodalis/server-abstractions';
import { Router, json, type NextFunction, type Request, type Response } from 'express';
import { FlowsError } from './errors';
import { FlowsPermissions, SYSTEM_CALLER, type FlowsCaller, type FlowsService } from './service';
import type { FlowActionsService } from './actions/service';
import type { FlowTasksService } from './tasks/service';
import { HOOKS_PREFIX, type FlowWebhooks } from './webhooks';
import { flowYamlSchema } from './yaml/schema';
import type { FlowStepRegistry } from './steps/registry';

export const FLOWS_PREFIX = '/api/v1/qd/flows';
const MAX_YAML_BODY_BYTES = 256 * 1024;

type AuthLike = { userId?: string; userName?: string; permissions?: string[]; groups?: string[]; tokenId?: string };

/** The caller of a request: the signed-in user with their permissions, or (a server without sign-in) the system, who may do everything. */
/** The recipe marker is set by the plugin that made the flow, in this process, never by a request: whatever a body says about it is dropped. */
const withoutRecipe = <T extends Record<string, unknown>>(b: T): Omit<T, 'recipe'> => {
    const { recipe: _recipe, ...rest } = b;
    return rest;
};

export function callerOf(req: Request): FlowsCaller {
    return callerFromAuth((req as Request & { qdServerAuth?: AuthLike }).qdServerAuth);
}

/** The caller of an auth context (a request's, a terminal command's, an MCP call's): the user, or without one the system. */
export function callerFromAuth(auth: AuthLike | undefined): FlowsCaller {
    if (!auth) return SYSTEM_CALLER;
    return { userId: auth.userId, userName: auth.userName, ...(auth.groups ? { groups: auth.groups } : {}), ...(auth.tokenId ? { tokenId: auth.tokenId } : {}), can: (permission) => hasQdPermission(auth.permissions, permission), permissions: auth.permissions };
}

/** Answers a {@link FlowsError} as `{ error, message, field?, ...details }`, a paging error and a bad body as 400; the rest goes on to the server's handler. */
export function flowsErrorHandler(err: unknown, _req: Request, res: Response, next: NextFunction): void {
    if (err instanceof FlowsError) {
        res.status(err.status).json(err.toBody());
        return;
    }
    if (err instanceof PagingError) {
        res.status(400).json({ error: 'invalid_field', message: err.message, field: err.field });
        return;
    }
    const type = err && typeof err === 'object' ? (err as { type?: string }).type : undefined;
    if (type === 'entity.parse.failed') {
        res.status(400).json({ error: 'invalid_json', message: 'the body is not valid JSON' });
        return;
    }
    if (type === 'entity.too.large') {
        res.status(413).json({ error: 'too_large', message: 'the body is too large' });
        return;
    }
    next(err);
}

const wrap = (fn: (req: Request, res: Response) => Promise<void>) => (req: Request, res: Response, next: NextFunction) => {
    fn(req, res).catch(next);
};

const body = (req: Request): Record<string, unknown> => (req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? (req.body as Record<string, unknown>) : {});
const flag = (value: unknown): boolean => value === true || value === 'true' || value === '1';

/** A version number of a path: a whole number, else 404 (there is no such version). */
const versionOf = (value: string): number => (/^\d+$/.test(value) ? Number(value) : Number.NaN);

/**
 * The API of section 11 over the service: thin, every decision (permissions, limits, errors) is the service's. The
 * routes of YAML, import and sources are added by their own slices.
 */
export function createFlowsController(service: FlowsService, registry: FlowStepRegistry, actions?: FlowActionsService, tasks?: FlowTasksService, webhooks?: FlowWebhooks): Router {
    const router = Router();
    // The YAML routes take at most 256 KB (a bigger body is 413 too_large; the server's own parser has read it by now)
    router.use(['/yaml', '/yaml/check', '/import'], (req, res, next) => {
        if (Number(req.headers['content-length'] ?? 0) > MAX_YAML_BODY_BYTES) {
            res.status(413).json({ error: 'too_large', message: `the body is at most ${MAX_YAML_BODY_BYTES / 1024} KB` });
            return;
        }
        next();
    });
    router.use(json({ limit: '2mb' }));

    // The step catalog is built once per registry change; the ETag lets the Console keep it for the session
    let cached: { signature: string; etag: string; text: string } | undefined;
    router.get(
        '/steps',
        wrap(async (req, res) => {
            const caller = callerOf(req);
            if (!caller.can(FlowsPermissions.read)) throw FlowsError.forbidden(FlowsPermissions.read);
            const signature = registry.signature();
            // Built (and serialized, and hashed) once per registry signature, not on every request
            if (!cached || cached.signature !== signature) {
                const text = JSON.stringify(service.stepCatalog(caller));
                cached = { signature, text, etag: qdEtag(text) };
            }
            const catalog = cached;
            await qdSendCached(req, res, { etag: catalog.etag, cacheControl: QdCacheControl.revalidate }, () => res.type('application/json').send(catalog.text));
        }),
    );

    // Definition sources (flows:admin, checked by the service)
    router.get(
        '/sources',
        wrap(async (req, res) => {
            res.json(service.listSources(callerOf(req)));
        }),
    );
    router.post(
        '/sources/:id/reload',
        wrap(async (req, res) => {
            res.json(await service.reloadSource(callerOf(req), req.params.id));
        }),
    );

    let schemaCache: { signature: string; etag: string; text: string } | undefined;
    router.get(
        '/schema',
        wrap(async (req, res) => {
            const caller = callerOf(req);
            if (!caller.can(FlowsPermissions.read)) throw FlowsError.forbidden(FlowsPermissions.read);
            const signature = registry.signature();
            if (!schemaCache || schemaCache.signature !== signature) {
                const text = JSON.stringify(flowYamlSchema(registry));
                schemaCache = { signature, text, etag: qdEtag(text) };
            }
            const current = schemaCache;
            await qdSendCached(req, res, { etag: current.etag, cacheControl: QdCacheControl.revalidate }, () => res.type('application/json').send(current.text));
        }),
    );
    router.post('/yaml/check', wrap(async (req, res) => void res.json(await service.yamlCheck(callerOf(req), body(req) as never))));
    router.post('/yaml', wrap(async (req, res) => void res.json(await service.toYaml(callerOf(req), body(req)))));
    router.post('/import', wrap(async (req, res) => void res.json(await service.importYaml(callerOf(req), body(req)))));

    if (tasks) {
        // Tasks for people (section 7c), before the `/:id` routes of flows (`tasks` is a reserved flow name)
        router.get('/tasks', wrap(async (req, res) => void res.json(await tasks.list(callerOf(req), req.query as Record<string, unknown>))));
        router.get('/tasks/count', wrap(async (req, res) => void res.json(await tasks.count(callerOf(req)))));
        router.get('/tasks/:id', wrap(async (req, res) => void res.json(await tasks.get(callerOf(req), req.params.id))));
        router.post('/tasks/:id/claim', wrap(async (req, res) => void res.json(await tasks.claim(callerOf(req), req.params.id))));
        router.post('/tasks/:id/release', wrap(async (req, res) => void res.json(await tasks.release(callerOf(req), req.params.id))));
        router.post('/tasks/:id/complete', wrap(async (req, res) => void res.json(await tasks.complete(callerOf(req), req.params.id, body(req)))));
        router.post('/tasks/:id/reassign', wrap(async (req, res) => void res.json(await tasks.reassign(callerOf(req), req.params.id, body(req)))));
        router.post('/tasks/:id/cancel', wrap(async (req, res) => void res.json(await tasks.cancel(callerOf(req), req.params.id))));
    }
    if (actions) {
        // Custom actions (section 7a), before the `/:id` routes of flows (`actions` is a reserved flow name)
        router.get('/actions', wrap(async (req, res) => void res.json(await actions.list(callerOf(req), req.query as Record<string, unknown>))));
        router.post('/actions/validate', wrap(async (req, res) => void res.json(await actions.validate(callerOf(req), body(req)))));
        router.post('/actions', wrap(async (req, res) => void res.status(201).json(await actions.create(callerOf(req), body(req)))));
        router.get('/actions/:id', wrap(async (req, res) => void res.json(await actions.get(callerOf(req), req.params.id))));
        router.put('/actions/:id', wrap(async (req, res) => void res.json(await actions.update(callerOf(req), req.params.id, body(req)))));
        router.delete(
            '/actions/:id',
            wrap(async (req, res) => {
                await actions.remove(callerOf(req), req.params.id, { force: flag(req.query.force) });
                res.status(204).end();
            }),
        );
        router.post('/actions/:id/test', wrap(async (req, res) => void res.json(await actions.test(callerOf(req), req.params.id, body(req)))));
    }
    // Before `/:id`, which would take `stats` for a flow id
    router.get('/stats', wrap(async (req, res) => void res.json(await service.stats(callerOf(req), req.query as Record<string, unknown>))));
    router.get('/runs', wrap(async (req, res) => void res.json(await service.runs(callerOf(req), req.query as Record<string, unknown>))));
    router.get('/runs/:id', wrap(async (req, res) => void res.json(await service.run(callerOf(req), req.params.id))));
    router.get('/runs/:id/steps', wrap(async (req, res) => void res.json(await service.steps(callerOf(req), req.params.id, req.query as Record<string, unknown>))));
    router.post('/runs/:id/cancel', wrap(async (req, res) => void res.json(await service.cancel(callerOf(req), req.params.id))));
    router.post('/runs/:id/debug', wrap(async (req, res) => void res.json(await service.debugAction(callerOf(req), req.params.id, body(req)))));
    router.post('/runs/:id/retry', wrap(async (req, res) => void res.json(await service.retry(callerOf(req), req.params.id))));

    router.get('/', wrap(async (req, res) => void res.json(await service.list(callerOf(req), req.query as Record<string, unknown>))));
    router.post('/', wrap(async (req, res) => void res.status(201).json(await service.create(callerOf(req), withoutRecipe(body(req))))));
    if (webhooks) {
        // The token of the flow's webhook trigger: only for who may edit the flow (it is the credential)
        const hook = async (req: Request, rotate: boolean) => {
            const caller = callerOf(req);
            if (!caller.can(FlowsPermissions.edit)) throw FlowsError.forbidden(FlowsPermissions.edit);
            const flow = await service.get(caller, req.params.id);
            if (flow.definition.nodes.find((n) => n.id === 'trigger')?.type !== 'trigger.webhook') throw FlowsError.invalidField('trigger', 'the flow has no webhook trigger');
            const token = rotate ? await webhooks.rotate(flow.id) : await webhooks.tokenOf(flow.id);
            const path = `${HOOKS_PREFIX}/${token}`;
            // `url` is what a caller posts to: the address this request came in on (behind a proxy, set `trust proxy` for the scheme)
            return { token, path, url: `${req.protocol}://${req.get('host')}${path}`, signed: !!(flow.definition.nodes.find((n) => n.id === 'trigger')?.config as { secret?: unknown } | undefined)?.secret };
        };
        router.get('/:id/webhook', wrap(async (req, res) => void res.json(await hook(req, false))));
        router.post('/:id/webhook/rotate', wrap(async (req, res) => void res.json(await hook(req, true))));
    }
    router.get('/:id', wrap(async (req, res) => void res.json(await service.get(callerOf(req), req.params.id))));
    router.put('/:id', wrap(async (req, res) => void res.json(await service.saveDraft(callerOf(req), req.params.id, withoutRecipe(body(req))))));
    router.delete(
        '/:id',
        wrap(async (req, res) => {
            await service.remove(callerOf(req), req.params.id, { force: flag(req.query.force) });
            res.status(204).end();
        }),
    );
    router.post('/:id/duplicate', wrap(async (req, res) => void res.status(201).json(await service.duplicate(callerOf(req), req.params.id, body(req)))));
    router.post('/:id/validate', wrap(async (req, res) => void res.json(await service.validate(callerOf(req), req.params.id, body(req)))));
    router.post('/:id/publish', wrap(async (req, res) => void res.json(await service.publish(callerOf(req), req.params.id, body(req)))));
    router.post('/:id/enable', wrap(async (req, res) => void res.json(await service.setEnabled(callerOf(req), req.params.id, true))));
    router.post('/:id/disable', wrap(async (req, res) => void res.json(await service.setEnabled(callerOf(req), req.params.id, false))));
    router.get('/:id/versions', wrap(async (req, res) => void res.json(await service.versions(callerOf(req), req.params.id, req.query as Record<string, unknown>))));
    router.get('/:id/versions/:n', wrap(async (req, res) => void res.json(await service.version(callerOf(req), req.params.id, versionOf(req.params.n)))));
    router.post('/:id/versions/:n/restore', wrap(async (req, res) => void res.json(await service.restore(callerOf(req), req.params.id, versionOf(req.params.n)))));
    router.post(
        '/:id/run',
        wrap(async (req, res) => {
            const b = body(req);
            const version = b.version === undefined || b.version === null ? undefined : b.version === 'draft' ? 'draft' : typeof b.version === 'number' ? b.version : Number.NaN;
            if (typeof version === 'number' && !Number.isInteger(version)) throw FlowsError.invalidField('version', "version must be a version number or 'draft'");
            const text = (v: unknown, field: string): string | undefined => {
                if (v === undefined || v === null) return undefined;
                if (typeof v !== 'string') throw FlowsError.invalidField(field, `${field} must be text`);
                return v;
            };
            res.status(202).json(
                await service.startRun(
                    req.params.id,
                    {
                        input: b.input,
                        version,
                        fromRun: text(b.fromRun, 'fromRun'),
                        ...(b.debug === true ? { debug: true } : {}),
                        pause: text(b.pause, 'pause') as 'first' | 'each' | undefined,
                        breakpoints: b.breakpoints as string[] | undefined,
                        mocks: b.mocks as Record<string, { port: string; output?: unknown }> | undefined,
                    },
                    callerOf(req),
                ),
            );
        }),
    );

    router.use(flowsErrorHandler);
    return router;
}

/** The permissions of the plugin (catalog group "Flows"). */
export const FLOWS_PERMISSION_ENTRIES = [
    { name: FlowsPermissions.read, description: 'See flows, their versions, runs and the step catalog', group: 'Flows' },
    { name: FlowsPermissions.edit, description: 'Create, edit, duplicate, restore and delete flows', group: 'Flows' },
    { name: FlowsPermissions.publish, description: 'Publish flows and enable or disable them', group: 'Flows' },
    { name: FlowsPermissions.run, description: 'Run flows by hand, cancel and retry runs', group: 'Flows' },
    { name: FlowsPermissions.tasks, description: 'Work on the tasks of flows', group: 'Flows' },
    { name: FlowsPermissions.cache, description: 'Let flows delete cache entries (the cache.invalidate step): a flow that deletes entries must grant it, and whoever publishes the flow must hold it', group: 'Flows' },
    { name: FlowsPermissions.admin, description: 'Definition sources, pruning, and every task of every flow (reassign, cancel)', group: 'Flows' },
];
