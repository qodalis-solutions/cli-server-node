import { Router, Request, Response } from 'express';
import { hasCliPermission } from '@qodalis/cli-server-abstractions';
import { ConsoleMarketplaceActor, ConsoleMarketplaceError } from '../services/console-marketplace';
import { PLUGINS_INSTALL_PERMISSION, ServerPluginMarketplace } from '../services/server-plugin-marketplace';
import { callerOf, intParam, nameBelow, sendError } from './console-marketplace-controller';

/**
 * Server plugins from the marketplace (`/api/v1/qcli/server/marketplace`): reading needs `admin:access`, installing,
 * updating and removing `plugins:install`. Every change takes effect after a restart: 202 with `restartRequired`.
 *
 * - `GET /` — `{ marketplaceUrl, install, platform: 'node', serverVersion, enabled }`
 * - `GET /plugins?query=&page=&pageSize=&platform=` — the marketplace's server plugins, annotated (`platform`,
 *   `otherPlatforms`, `autoInstall`, `updateAvailable`, `allowed`, `blockedReason`); `platform`: `this` (default: the
 *   ones with a Node package), `all`, `node`, `python` or `dotnet` (400 for anything else). Plugins without a Node
 *   package are not installable here.
 * - `GET /plugins/{name}` — one plugin with its platforms and versions
 * - `GET /installed` — the installed plugins and how they run (`status`, `loadedVersion`, `error`, `updateAvailable`,
 *   `requires`, `dependencies`, `dependents`)
 * - `GET /plan?action=install|update|remove&name=&version=` — what the change does to the other plugins: installed
 *   or updated with it, already there, conflicts, dependents (`ok` false when it cannot be done as is)
 * - `POST /installed` `{ name, version?, dependencies? }` — 202, the installed plugin with `restartRequired` and
 *   `installed` (its dependencies first); `dependencies: false` installs it alone; 409 `dependency-conflict` with the plan
 * - `PUT /installed/{name}` `{ version?, force? }` — 202 (200 with `changed: false` when it already is that version);
 *   409 `breaks-dependents` with the plan unless `force`
 * - `DELETE /installed/{name}?force=true` — 202, the removed plugin; 409 `has-dependents` with them unless `force`
 */
export function createServerMarketplaceController(marketplace: ServerPluginMarketplace): Router {
    const router = Router();

    const canInstall = (req: Request, res: Response): ConsoleMarketplaceActor | undefined => {
        const caller = callerOf(req);
        if (!hasCliPermission(caller.permissions, PLUGINS_INSTALL_PERMISSION)) {
            res.status(403).json({ error: `forbidden: missing permission ${PLUGINS_INSTALL_PERMISSION}` });
            return undefined;
        }
        return { ...(caller.userId ? { userId: caller.userId } : {}), userName: caller.userName };
    };

    router.use((_req, res, next) => {
        res.setHeader('Cache-Control', 'no-store');
        next();
    });

    router.get('/', (_req, res) => {
        res.json(marketplace.info());
    });

    router.get('/plugins', async (req, res) => {
        try {
            if (['1', 'true'].includes(String(req.query.refresh ?? ''))) await marketplace.lists.refresh('search');
            const query = typeof req.query.query === 'string' ? req.query.query : undefined;
            const page = intParam(req.query.page, 'page', 1_000_000);
            const pageSize = intParam(req.query.pageSize, 'pageSize', 100);
            // `platform=all&platform=node` is `all,node`: invalid
            const raw = req.query.platform;
            const platform = raw === undefined ? undefined : Array.isArray(raw) ? raw.map(String).join(',') : String(raw);
            res.json(await marketplace.search({ query, page, pageSize, platform }));
        } catch (err) {
            sendError(res, err);
        }
    });

    router.get(/^\/plugins\/.+/, async (req, res) => {
        try {
            const name = nameBelow(req, '/plugins/');
            if (['1', 'true'].includes(String(req.query.refresh ?? ''))) await marketplace.lists.refresh(`details:${name}`);
            res.json(await marketplace.details(name));
        } catch (err) {
            sendError(res, err);
        }
    });

    router.get('/plan', async (req, res) => {
        try {
            const one = (v: unknown) => (typeof v === 'string' ? v : undefined);
            res.json(await marketplace.plan(one(req.query.action), one(req.query.name), one(req.query.version)));
        } catch (err) {
            sendError(res, err);
        }
    });

    router.get('/installed', async (_req, res) => {
        try {
            res.json(await marketplace.installed({ checkUpdates: true }));
        } catch (err) {
            sendError(res, err);
        }
    });

    router.post('/installed', async (req, res) => {
        const actor = canInstall(req, res);
        if (!actor) return;
        try {
            const body = (req.body ?? {}) as { name?: unknown; version?: unknown; dependencies?: unknown };
            if (body.dependencies !== undefined && typeof body.dependencies !== 'boolean') throw new ConsoleMarketplaceError(400, 'invalid dependencies (true or false)');
            res.status(202).json(await marketplace.installPlugin(body.name, body.version, actor, { dependencies: body.dependencies !== false }));
        } catch (err) {
            sendError(res, err);
        }
    });

    router.put(/^\/installed\/.+/, async (req, res) => {
        const actor = canInstall(req, res);
        if (!actor) return;
        try {
            const body = (req.body ?? {}) as { version?: unknown; force?: unknown };
            if (body.force !== undefined && typeof body.force !== 'boolean') throw new ConsoleMarketplaceError(400, 'invalid force (true or false)');
            const result = await marketplace.updatePlugin(nameBelow(req, '/installed/'), body.version, actor, { force: body.force === true });
            res.status(result.changed === false ? 200 : 202).json(result);
        } catch (err) {
            sendError(res, err);
        }
    });

    router.delete(/^\/installed\/.+/, async (req, res) => {
        const actor = canInstall(req, res);
        if (!actor) return;
        try {
            const force = req.query.force;
            if (force !== undefined && force !== 'true' && force !== 'false') throw new ConsoleMarketplaceError(400, 'invalid force (true or false)');
            res.status(202).json(await marketplace.removePlugin(nameBelow(req, '/installed/'), actor, { force: force === 'true' }));
        } catch (err) {
            sendError(res, err);
        }
    });

    return router;
}
