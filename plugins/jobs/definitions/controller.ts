import { createHash } from 'crypto';
import { PagingError, hasCliPermission } from '@qodalis/cli-server-abstractions';
import { Router, json, type NextFunction, type Request, type Response } from 'express';
import { JobDefinitionError } from './errors';
import { SYSTEM_JOBS_CALLER, type JobDefinitionsService, type JobsCaller } from './service';

export const DEFINITIONS_PREFIX = '/api/v1/qcli/jobs/definitions';
const MAX_YAML_BODY_BYTES = 256 * 1024;

type AuthLike = { userId?: string; userName?: string; permissions?: string[] };

/** The caller of a request: the signed-in user with their permissions, or (a server without sign-in) the system. */
export function jobsCallerOf(req: Request): JobsCaller {
    return jobsCallerFromAuth((req as Request & { qcliServerAuth?: AuthLike }).qcliServerAuth);
}

export function jobsCallerFromAuth(auth: AuthLike | undefined): JobsCaller {
    if (!auth) return SYSTEM_JOBS_CALLER;
    return { userId: auth.userId, userName: auth.userName, can: (permission) => hasCliPermission(auth.permissions, permission), permissions: auth.permissions };
}

/** Answers a {@link JobDefinitionError} as `{ error, message, field?, ...details }`. */
export function definitionsErrorHandler(err: unknown, _req: Request, res: Response, next: NextFunction): void {
    if (err instanceof JobDefinitionError) {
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
const versionOf = (value: string): number => (/^\d+$/.test(value) ? Number(value) : Number.NaN);

/** The API of section 17 over the service: thin, every decision (permissions, limits, errors) is the service's. */
export function createJobDefinitionsController(service: JobDefinitionsService): Router {
    const router = Router();
    router.use(['/yaml', '/yaml/check', '/import'], (req, res, next) => {
        if (Number(req.headers['content-length'] ?? 0) > MAX_YAML_BODY_BYTES) {
            res.status(413).json({ error: 'too_large', message: `the body is at most ${MAX_YAML_BODY_BYTES / 1024} KB` });
            return;
        }
        next();
    });
    router.use(json({ limit: '2mb' }));

    // The schema depends on the server (flows installed, their steps): the ETag follows its content
    router.get(
        '/schema',
        wrap(async (req, res) => {
            const text = JSON.stringify(service.schema(jobsCallerOf(req)));
            const etag = `"${createHash('sha1').update(text).digest('hex').slice(0, 20)}"`;
            res.setHeader('ETag', etag);
            res.setHeader('Cache-Control', 'private, max-age=0, must-revalidate');
            if (req.headers['if-none-match'] === etag) {
                res.status(304).end();
                return;
            }
            res.type('application/json').send(text);
        }),
    );
    router.post('/yaml/check', wrap(async (req, res) => void res.json(await service.yamlCheck(jobsCallerOf(req), body(req)))));
    router.post('/yaml', wrap(async (req, res) => void res.json(await service.toYaml(jobsCallerOf(req), body(req)))));
    router.post('/import', wrap(async (req, res) => void res.status(201).json(await service.importYaml(jobsCallerOf(req), body(req)))));

    router.get('/', wrap(async (req, res) => void res.json(await service.list(jobsCallerOf(req), req.query as Record<string, unknown>))));
    router.post('/', wrap(async (req, res) => void res.status(201).json(await service.create(jobsCallerOf(req), body(req)))));
    router.get('/:id', wrap(async (req, res) => void res.json(await service.get(jobsCallerOf(req), req.params.id))));
    router.put('/:id', wrap(async (req, res) => void res.json(await service.update(jobsCallerOf(req), req.params.id, body(req)))));
    router.delete(
        '/:id',
        wrap(async (req, res) => {
            await service.remove(jobsCallerOf(req), req.params.id);
            res.status(204).end();
        }),
    );
    router.post('/:id/test', wrap(async (req, res) => void res.json(await service.test(jobsCallerOf(req), req.params.id, { params: (req.body as { params?: unknown } | undefined)?.params }))));
    router.get('/:id/versions', wrap(async (req, res) => void res.json(await service.versions(jobsCallerOf(req), req.params.id, req.query as Record<string, unknown>))));
    router.get(
        '/:id/versions/:n',
        wrap(async (req, res) => {
            const n = versionOf(req.params.n);
            if (Number.isNaN(n)) throw JobDefinitionError.notFound('version');
            res.json(await service.version(jobsCallerOf(req), req.params.id, n));
        }),
    );
    router.post(
        '/:id/versions/:n/restore',
        wrap(async (req, res) => {
            const n = versionOf(req.params.n);
            if (Number.isNaN(n)) throw JobDefinitionError.notFound('version');
            res.json(await service.restore(jobsCallerOf(req), req.params.id, n));
        }),
    );

    router.use(definitionsErrorHandler);
    return router;
}
