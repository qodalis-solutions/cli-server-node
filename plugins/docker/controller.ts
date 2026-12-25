import { hasCliPermission, matchesText, pageOf, readPaging, sendPagingError } from '@qodalis/cli-server-abstractions';
import { Router, json, type NextFunction, type Request, type Response } from 'express';
import { DockerError } from './engine';
import { CONTAINER_ACTIONS, type ContainerAction, type DockerCaller, type DockerService } from './service';

/** Permissions of the Docker plugin. */
export const DockerPermissions = {
    Read: 'docker:read',
    Manage: 'docker:manage',
    Exec: 'docker:exec',
    Admin: 'docker:admin',
} as const;

export const DOCKER_PREFIX = '/api/v1/qcli/docker';

/** The signed-in caller of a request (protected servers), for the audit log and the operations. */
export function callerOf(req: Request): DockerCaller {
    const auth = (req as Request & { qcliServerAuth?: { userName?: string; permissions?: string[] } }).qcliServerAuth;
    const name = auth?.userName;
    // without an identity (a server that is not protected, allowUnprotected) the caller can do everything
    return { ...(name ? { name } : {}), signedIn: !!auth, admin: auth ? hasCliPermission(auth.permissions, DockerPermissions.Admin) : true };
}

export const CROSS_SITE_TEXT = 'cross-site requests are refused';

/** Whether an `Origin` header names another site than the request's own `Host` (an absent Origin is not cross-site). */
export function isCrossSite(origin: string | string[] | undefined, host: string | undefined): boolean {
    if (origin === undefined) return false;
    const value = Array.isArray(origin) ? origin[0] : origin;
    try {
        return new URL(value).host.toLowerCase() !== String(host ?? '').toLowerCase();
    } catch {
        return true;
    }
}

const str = (value: unknown): string | undefined => (typeof value === 'string' && value !== '' ? value : undefined);

/** `true`/`1` and `false`/`0`; undefined when absent; 400 for anything else. */
function flag(value: unknown, name: string): boolean | undefined {
    if (value === undefined || value === '') return undefined;
    if (value === 'true' || value === '1') return true;
    if (value === 'false' || value === '0') return false;
    throw new DockerError(400, `${name} must be true or false`);
}

function whole(value: unknown, name: string): number | undefined {
    if (value === undefined || value === '') return undefined;
    const n = Number(value);
    if (typeof value !== 'string' || !/^-?\d+$/.test(value) || !Number.isInteger(n)) throw new DockerError(400, `${name} must be a whole number`);
    return n;
}

/**
 * The Docker API (mounted at `/api/v1/qcli/docker`; the permission of each route is in the contract):
 * reads (`docker:read`), container, image and stack actions (`docker:manage`), `POST /exec/:id` (`docker:exec`) and
 * removals, pruning, volumes and networks under `/admin` (`docker:admin`). Errors answer `{ error }`.
 */
export function createDockerController(service: DockerService): Router {
    const router = Router();
    // The sign-in rule, for every route: the socket is root-equivalent (see DockerService.assertCaller)
    router.use((req, _res, next) => {
        try {
            service.assertCaller(callerOf(req));
            next();
        } catch (err) {
            next(err);
        }
    });
    // Without a signed-in caller (allowUnprotected) a page of another site could drive the socket: a change that carries a foreign Origin is refused
    router.use((req, _res, next) => {
        const safe = req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS';
        if (!safe && !callerOf(req).signedIn && isCrossSite(req.headers.origin, req.headers.host)) return next(new DockerError(403, CROSS_SITE_TEXT));
        next();
    });
    router.use(json({ limit: '512kb' }));
    const wrap = (fn: (req: Request, res: Response) => Promise<void> | void) => (req: Request, res: Response, next: NextFunction) => {
        Promise.resolve()
            .then(() => fn(req, res))
            .catch(next);
    };
    const host = (req: Request) => str(req.query.host);
    /**
     * A list endpoint: without `page` the answer is the service's (`{ host, <key>: [...] }`); with `page` the rows are filtered
     * (`matches`), ordered as the service gives them (by name) and answered as `{ host, items, total }`.
     */
    const list = <K extends string, T>(key: K, load: (req: Request) => Promise<{ host: string } & Record<K, T[]>>, matches: (row: T, req: Request) => boolean) =>
        wrap(async (req, res) => {
            const paging = readPaging(req.query);
            const result = await load(req);
            if (!paging) {
                res.json(result);
                return;
            }
            res.json({ host: result.host, ...pageOf(result[key].filter((row) => matches(row, req)), paging) });
        });
    const body = (req: Request): Record<string, unknown> => (req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? (req.body as Record<string, unknown>) : {});

    // ---- read ----
    router.get('/hosts', wrap(async (_req, res) => void res.json(await service.hosts())));
    router.get('/info', wrap(async (req, res) => void res.json(await service.info(host(req)))));
    router.get('/df', wrap(async (req, res) => void res.json(await service.df(host(req)))));
    router.get(
        '/events',
        wrap(async (req, res) => {
            const paging = readPaging(req.query);
            const type = str(req.query.type);
            if (!paging) {
                // As before (`since`, `limit`); `type` filters here too
                const result = await service.events(host(req), { since: whole(req.query.since, 'since'), limit: whole(req.query.limit, 'limit') });
                res.json(type ? { ...result, events: result.events.filter((e) => e.type === type) } : result);
                return;
            }
            // Paged: the newest events (up to the engine's limit of 1000) of `since` seconds, filtered by `type`, newest first
            const result = await service.events(host(req), { since: whole(req.query.since, 'since'), limit: 1000 });
            res.json({ host: result.host, ...pageOf(result.events.filter((e) => !type || e.type === type), paging) });
        }),
    );
    router.get(
        '/containers',
        list(
            'containers',
            (req) => service.listContainers(host(req), { all: flag(req.query.all, 'all'), stack: str(req.query.stack) }),
            (c: any, req) => (!str(req.query.state) || c.state === str(req.query.state)) && matchesText(req.query.q, c.name, c.image, c.id, c.stack, c.status),
        ),
    );
    router.get('/containers/:id', wrap(async (req, res) => void res.json(await service.getContainer(host(req), req.params.id))));
    router.get(
        '/containers/:id/logs',
        wrap(async (req, res) =>
            void res.json(await service.logs(host(req), req.params.id, { tail: whole(req.query.tail, 'tail'), since: str(req.query.since), timestamps: flag(req.query.timestamps, 'timestamps') })),
        ),
    );
    router.get(
        '/stats',
        wrap(async (req, res) => {
            const ids = str(req.query.ids)
                ?.split(',')
                .map((s) => s.trim())
                .filter(Boolean);
            res.json(await service.stats(host(req), ids));
        }),
    );
    router.get(
        '/stats/history',
        wrap(async (req, res) => {
            const ids = str(req.query.ids)
                ?.split(',')
                .map((s) => s.trim())
                .filter(Boolean);
            res.json(await service.statsHistory(host(req), { ids, from: str(req.query.from), to: str(req.query.to), step: str(req.query.step) }));
        }),
    );
    router.get('/events/summary', wrap(async (req, res) => void res.json(await service.eventsSummary(host(req), str(req.query.hours)))));
    router.get('/compose', wrap(async (req, res) => void res.json(await service.compose(host(req)))));
    router.get('/images', list('images', (req) => service.images(host(req)), (i: any, req) => matchesText(req.query.q, i.id, i.shortId, ...(i.tags ?? []))));
    router.get('/stacks', list('stacks', (req) => service.stacks(host(req)), (s: any, req) => matchesText(req.query.q, s.name, ...(s.services ?? []))));
    router.get('/stacks/:name', wrap(async (req, res) => void res.json(await service.stack(host(req), req.params.name))));
    router.get('/stacks/:name/logs', wrap(async (req, res) => void res.json(await service.stackLogs(host(req), req.params.name, { tail: whole(req.query.tail, 'tail'), since: str(req.query.since) }))));
    router.get('/volumes', list('volumes', (req) => service.volumes(host(req)), (v: any, req) => matchesText(req.query.q, v.name, v.driver, v.stack)));
    router.get('/volumes/:name', wrap(async (req, res) => void res.json(await service.volume(host(req), req.params.name))));
    router.get('/networks', list('networks', (req) => service.networks(host(req)), (n: any, req) => matchesText(req.query.q, n.name, n.id, n.driver, n.stack, ...(n.subnets ?? []))));
    router.get('/networks/:id', wrap(async (req, res) => void res.json(await service.network(host(req), req.params.id))));
    router.get('/operations', wrap((req, res) => void res.json(service.operations(callerOf(req)))));
    router.get('/operations/:id', wrap((req, res) => void res.json(service.operation(req.params.id, callerOf(req)))));

    // ---- manage ----
    router.post(
        '/containers/:id/:action',
        wrap(async (req, res) => {
            if (!CONTAINER_ACTIONS.includes(req.params.action as ContainerAction)) throw new DockerError(404, `unknown action: ${req.params.action}`);
            res.json(await service.containerAction(host(req), req.params.id, req.params.action as ContainerAction, callerOf(req)));
        }),
    );
    router.post('/images/pull', wrap(async (req, res) => void res.status(202).json({ operation: await service.pull(host(req), body(req).image, callerOf(req)) })));
    router.post(
        '/stacks/:name/:action',
        wrap(async (req, res) => {
            const action = req.params.action;
            if (action === 'pull') {
                res.status(202).json({ operation: await service.stackPull(host(req), req.params.name, callerOf(req)) });
                return;
            }
            if (action !== 'start' && action !== 'stop' && action !== 'restart') throw new DockerError(404, `unknown action: ${action}`);
            res.json(await service.stackAction(host(req), req.params.name, action, callerOf(req)));
        }),
    );

    // ---- exec ----
    router.post('/exec/:id', wrap(async (req, res) => void res.json(await service.exec(host(req), req.params.id, body(req) as any, callerOf(req)))));

    // ---- admin ----
    router.post('/admin/containers', wrap(async (req, res) => void res.status(202).json({ operation: await service.createContainer(host(req), body(req), callerOf(req)) })));
    router.get('/admin/containers/:id/spec', wrap(async (req, res) => void res.json(await service.containerSpec(host(req), req.params.id))));
    router.put('/admin/containers/:id', wrap(async (req, res) => void res.status(202).json({ operation: await service.updateContainer(host(req), req.params.id, body(req), callerOf(req)) })));
    router.post('/admin/containers/prune', wrap(async (req, res) => void res.json(await service.pruneContainers(host(req), callerOf(req)))));
    router.delete(
        '/admin/containers/:id',
        wrap(async (req, res) => void res.json(await service.removeContainer(host(req), req.params.id, { force: flag(req.query.force, 'force'), volumes: flag(req.query.volumes, 'volumes') }, callerOf(req)))),
    );
    router.post(
        '/admin/images/prune',
        wrap(async (req, res) => {
            const all = body(req).all;
            if (all !== undefined && typeof all !== 'boolean') throw new DockerError(400, 'all must be true or false');
            res.json(await service.pruneImages(host(req), { all }, callerOf(req)));
        }),
    );
    router.delete('/admin/images/:id', wrap(async (req, res) => void res.json(await service.removeImage(host(req), req.params.id, { force: flag(req.query.force, 'force') }, callerOf(req)))));
    router.post('/admin/volumes/prune', wrap(async (req, res) => void res.json(await service.pruneVolumes(host(req), callerOf(req)))));
    router.post('/admin/volumes', wrap(async (req, res) => void res.status(201).json(await service.createVolume(host(req), body(req), callerOf(req)))));
    router.delete('/admin/volumes/:name', wrap(async (req, res) => void res.json(await service.removeVolume(host(req), req.params.name, { force: flag(req.query.force, 'force') }, callerOf(req)))));
    router.get('/admin/registries', wrap((_req, res) => void res.json(service.registries())));
    router.post('/admin/registries', wrap(async (req, res) => void res.status(201).json(await service.addRegistry(host(req), body(req), callerOf(req)))));
    router.put('/admin/registries/:server', wrap(async (req, res) => void res.json(await service.updateRegistry(host(req), req.params.server, body(req), callerOf(req)))));
    router.delete('/admin/registries/:server', wrap(async (req, res) => void res.json(await service.removeRegistry(req.params.server, callerOf(req)))));
    router.post('/admin/registries/:server/test', wrap(async (req, res) => void res.json(await service.testRegistry(host(req), req.params.server, callerOf(req)))));
    router.post('/admin/networks/:id/connect', wrap(async (req, res) => void res.json(await service.changeNetwork(host(req), req.params.id, 'connect', body(req), callerOf(req)))));
    router.post('/admin/networks/:id/disconnect', wrap(async (req, res) => void res.json(await service.changeNetwork(host(req), req.params.id, 'disconnect', body(req), callerOf(req)))));
    router.post('/admin/networks/prune', wrap(async (req, res) => void res.json(await service.pruneNetworks(host(req), callerOf(req)))));
    router.post('/admin/networks', wrap(async (req, res) => void res.status(201).json(await service.createNetwork(host(req), body(req), callerOf(req)))));
    router.delete('/admin/networks/:id', wrap(async (req, res) => void res.json(await service.removeNetwork(host(req), req.params.id, callerOf(req)))));
    router.post('/admin/stacks/:name/down', wrap(async (req, res) => void res.json(await service.stackDown(host(req), req.params.name, callerOf(req), { volumes: body(req).volumes }))));
    router.post('/admin/stacks/:name/up', wrap(async (req, res) => void res.status(202).json({ operation: await service.upStack(host(req), req.params.name, body(req), callerOf(req)) })));
    router.put('/admin/stacks/:name/compose', wrap(async (req, res) => void res.json(await service.writeStackCompose(host(req), req.params.name, body(req), callerOf(req)))));
    router.delete('/admin/stacks/:name/compose', wrap(async (req, res) => void res.json(await service.deleteStackCompose(host(req), req.params.name, callerOf(req)))));

    router.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
        if (sendPagingError(err, res)) return;
        if (err instanceof DockerError) {
            res.status(err.status).json({ error: err.message });
            return;
        }
        const status = (err as { status?: number; statusCode?: number })?.status ?? (err as { statusCode?: number })?.statusCode;
        if (status && status >= 400 && status < 500) {
            res.status(status).json({ error: status === 413 ? 'the request body is too large' : 'invalid request body' });
            return;
        }
        res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    });
    return router;
}
