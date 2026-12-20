import { hasCliPermission } from '@qodalis/cli-server-abstractions';
import { Router, json, type NextFunction, type Request, type Response } from 'express';
import { isDeadlock, isUniqueViolation } from './db-errors';
import { ReportError } from './model';
import { ReportsPermissions as P, type ReportsCaller } from './records';
import { SYSTEM_CALLER, type ExportedFile, type QueuedWork, type ReportsService } from './service';

export const REPORTS_PREFIX = '/api/v1/qcli/reports';
export const REPORTS_FILES_PREFIX = '/api/qcli/reports/files';

type AuthLike = { userId?: string; userName?: string; permissions?: string[] };

/** The caller of a request: the signed-in user with their permissions, or (a server without sign-in) one who may do everything. */
export function callerOf(req: Request): ReportsCaller {
    const auth = (req as Request & { qcliServerAuth?: AuthLike }).qcliServerAuth;
    const ip = req.ip || req.socket?.remoteAddress || undefined;
    if (!auth) return { ...SYSTEM_CALLER, ip, explorer: { remoteAddress: ip } };
    const can = (permission: string) => hasCliPermission(auth.permissions, permission);
    return { name: auth.userName, userId: auth.userId, signedIn: true, can, ip, explorer: { userId: auth.userId, userName: auth.userName, remoteAddress: ip, hasPermission: can } };
}

/** Answers a {@link ReportError} as `{ error, code, ...extra }`; database conflicts as 409; bad bodies as 400. */
export function reportsErrorHandler(err: unknown, _req: Request, res: Response, next: NextFunction): void {
    if (err instanceof ReportError) {
        res.status(err.status).json(err.toBody());
        return;
    }
    if (isDeadlock(err)) {
        res.status(409).json({ error: 'the database was busy with another change; nothing was saved, try again', code: 'conflict' });
        return;
    }
    if (isUniqueViolation(err)) {
        res.status(409).json({ error: 'the same record was created at the same moment; try again', code: 'conflict' });
        return;
    }
    const type = err && typeof err === 'object' ? (err as { type?: string }).type : undefined;
    if (type === 'entity.parse.failed') {
        res.status(400).json({ error: 'the body is not valid JSON', code: 'invalid_definition' });
        return;
    }
    if (type === 'entity.too.large') {
        res.status(413).json({ error: 'the body is too large', code: 'invalid_definition' });
        return;
    }
    next(err);
}

const wrap = (fn: (req: Request, res: Response, next: NextFunction) => Promise<void>) => (req: Request, res: Response, next: NextFunction) => {
    fn(req, res, next).catch(next);
};

const int = (v: unknown): number | undefined => (typeof v === 'string' && /^\d+$/.test(v) ? Number(v) : undefined);
const text = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);

/** `params` of a query string: a JSON object, or repeated `key=value` pairs are not taken (the JSON form is the contract). */
function paramsOf(v: unknown): Record<string, unknown> {
    if (v === undefined || v === '') return {};
    if (typeof v !== 'string') throw ReportError.of('invalid_parameter', 'params must be a JSON object', { parameter: 'params' });
    try {
        const parsed = JSON.parse(v);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    } catch {
        // fall through
    }
    throw ReportError.of('invalid_parameter', 'params must be a JSON object', { parameter: 'params' });
}

/** Sends a file as a download: `Content-Disposition: attachment` with `filename` and the RFC 5987 `filename*`. */
export function sendFile(res: Response, file: Pick<ExportedFile, 'name' | 'contentType' | 'bytes'>): void {
    const ascii = file.name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
    res.status(200);
    res.setHeader('Content-Type', file.contentType);
    res.setHeader('Content-Length', String(file.bytes.length));
    res.setHeader('Content-Disposition', `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(file.name)}`);
    res.setHeader('Cache-Control', 'private, no-store');
    res.end(file.bytes);
}

/** The admin API (`/api/v1/qcli/reports`): reports, runs, exports, links, schedules and favorites (contract section 11). */
export function createReportsController(service: ReportsService): Router {
    const router = Router();
    router.use(json({ limit: '4mb' }));
    const caller = callerOf;

    router.get('/', wrap(async (req, res) => {
        const q = req.query;
        res.json(await service.listReports({ q: text(q.q), category: text(q.category), origin: text(q.origin), favorite: q.favorite === 'true', page: int(q.page), size: int(q.size) }, caller(req)));
    }));
    router.get('/categories', wrap(async (req, res) => {
        res.json(await service.categories(caller(req)));
    }));
    router.post('/', wrap(async (req, res) => {
        res.status(201).json(await service.createReport(req.body, caller(req)));
    }));
    router.post('/preview', wrap(async (req, res) => {
        res.json(await service.preview(req.body, caller(req)));
    }));
    router.post('/compile', wrap(async (req, res) => {
        res.json(await service.compile(req.body, caller(req)));
    }));
    router.post('/import', wrap(async (req, res) => {
        res.status(201).json(await service.importReport(req.body, caller(req)));
    }));
    router.get('/providers', wrap(async (req, res) => {
        res.json(service.listProviders(caller(req)));
    }));
    router.get('/definition-sources', wrap(async (req, res) => {
        res.json(service.listDefinitionSources(caller(req)));
    }));
    router.post('/definition-sources/:id/reload', wrap(async (req, res) => {
        res.json(await service.reloadDefinitionSource(req.params.id, caller(req)));
    }));
    router.get('/sources', wrap(async (req, res) => {
        res.json(await service.sources(text(req.query.provider), caller(req)));
    }));
    router.get('/sources/:provider/:source/schema', wrap(async (req, res) => {
        res.json(await service.sourceSchema(req.params.provider, req.params.source, caller(req)));
    }));

    // `GET /reports/runs/{runId}`: a run handed to a worker (a report whose id is `runs` falls through to its own routes)
    router.get('/runs/:runId', wrap(async (req, res, next) => {
        try {
            res.json(await service.runStatus(req.params.runId, caller(req)));
        } catch (err) {
            if (err instanceof ReportError && err.code === 'not_found') {
                next();
                return;
            }
            throw err;
        }
    }));
    router.get('/:id', wrap(async (req, res) => {
        res.json(await service.getReport(req.params.id, caller(req)));
    }));
    router.put('/:id', wrap(async (req, res) => {
        res.json(await service.updateReport(req.params.id, req.body, caller(req)));
    }));
    router.delete('/:id', wrap(async (req, res) => {
        await service.deleteReport(req.params.id, caller(req));
        res.status(204).end();
    }));
    router.post('/:id/duplicate', wrap(async (req, res) => {
        res.status(201).json(await service.duplicateReport(req.params.id, req.body, caller(req)));
    }));
    router.get('/:id/definition', wrap(async (req, res) => {
        const def = await service.definitionJson(req.params.id, caller(req));
        res.setHeader('Content-Disposition', `attachment; filename="${def.id}.json"; filename*=UTF-8''${encodeURIComponent(`${def.id}.json`)}`);
        res.json(def);
    }));
    router.post('/:id/run', wrap(async (req, res) => {
        res.json(await service.runReportById(req.params.id, req.body, caller(req)));
    }));
    const sendOrQueue = (res: Response, result: { file: ExportedFile } | { queued: QueuedWork }) => {
        if ('queued' in result) {
            const { queued: _flag, ...body } = result.queued;
            res.status(202).json(body);
        } else sendFile(res, result.file);
    };
    router.get('/:id/export', wrap(async (req, res) => {
        const q = req.query;
        sendOrQueue(res, await service.exportReportOrQueue(req.params.id, { format: text(q.format), params: paramsOf(q.params), timeZone: text(q.timeZone), dataset: text(q.dataset), block: text(q.block), separator: text(q.separator) }, caller(req)));
    }));
    router.post('/:id/export', wrap(async (req, res) => {
        const b = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
        if (b.params !== undefined && (!b.params || typeof b.params !== 'object' || Array.isArray(b.params))) throw ReportError.of('invalid_parameter', 'params must be a JSON object', { parameter: 'params' });
        sendOrQueue(res, await service.exportReportOrQueue(req.params.id, { format: text(b.format), params: (b.params as Record<string, unknown> | undefined) ?? {}, timeZone: text(b.timeZone), dataset: text(b.dataset), block: text(b.block), separator: text(b.separator) }, caller(req)));
    }));
    router.get('/:id/runs', wrap(async (req, res) => {
        res.json(await service.listRuns(req.params.id, { page: int(req.query.page), size: int(req.query.size) }, caller(req)));
    }));
    router.get('/:id/runs/:runId', wrap(async (req, res) => {
        res.json(await service.getRun(req.params.id, req.params.runId, caller(req)));
    }));
    router.get('/:id/runs/:runId/export', wrap(async (req, res) => {
        const q = req.query;
        sendOrQueue(res, await service.exportStoredRunOrQueue(req.params.id, req.params.runId, { format: text(q.format), dataset: text(q.dataset), block: text(q.block), separator: text(q.separator) }, caller(req)));
    }));
    router.post('/:id/runs/:runId/link', wrap(async (req, res) => {
        res.status(201).json(await service.createLink(req.params.id, req.params.runId, req.body, caller(req)));
    }));

    router.get('/:id/schedules', wrap(async (req, res) => {
        res.json(await service.listSchedules(req.params.id, caller(req)));
    }));
    router.post('/:id/schedules', wrap(async (req, res) => {
        res.status(201).json(await service.createSchedule(req.params.id, req.body, caller(req)));
    }));
    router.put('/:id/schedules/:sid', wrap(async (req, res) => {
        res.json(await service.updateSchedule(req.params.id, req.params.sid, req.body, caller(req)));
    }));
    router.delete('/:id/schedules/:sid', wrap(async (req, res) => {
        await service.deleteSchedule(req.params.id, req.params.sid, caller(req));
        res.status(204).end();
    }));
    router.post('/:id/schedules/:sid/run-now', wrap(async (req, res) => {
        const result = await service.runScheduleNow(req.params.id, req.params.sid, caller(req));
        if ('queued' in result) {
            const { runId, job } = result;
            res.status(202).json({ queued: true, job, runId });
        } else res.json(result);
    }));

    router.put('/:id/favorite', wrap(async (req, res) => {
        await service.setFavorite(req.params.id, true, caller(req));
        res.status(204).end();
    }));
    router.delete('/:id/favorite', wrap(async (req, res) => {
        await service.setFavorite(req.params.id, false, caller(req));
        res.status(204).end();
    }));

    router.use((_req, res) => {
        res.status(404).json({ error: 'not found', code: 'not_found' });
    });
    router.use(reportsErrorHandler);
    return router;
}

/** `GET /api/qcli/reports/files/{token}`: a stored file by its signed link, without sign-in. */
export function createReportsFilesRouter(service: ReportsService): Router {
    const router = Router();
    router.get('/:token', wrap(async (req, res) => {
        sendFile(res, await service.fileByToken(req.params.token));
    }));
    router.use(reportsErrorHandler);
    return router;
}

/** The permissions the plugin adds to the server's catalog. */
export const REPORTS_PERMISSION_ENTRIES = [
    { name: P.Read, description: 'See reports, their runs and definitions, and favorite them', group: 'Reports' },
    { name: P.Run, description: 'Run reports and download their exports (reads the data sources with the plugin\'s access)', group: 'Reports' },
    { name: P.Write, description: 'Create, edit, import and delete reports, preview and compile queries', group: 'Reports' },
    { name: P.Schedule, description: 'Schedule reports and send them to people', group: 'Reports' },
    { name: P.Admin, description: 'Handler data sources in reports, report settings', group: 'Reports' },
];
