import { PagingError, hasCliPermission, isFlowCaller } from '@qodalis/cli-server-abstractions';
import { Router, json, type NextFunction, type Request, type Response } from 'express';
import { TasksError } from './errors';
import { SYSTEM_CALLER, type TasksCaller, type TasksService } from './service';
import { TASKS_PERMISSIONS, TASKS_PREFIX } from './model';

type AuthLike = { userId?: string; userName?: string; permissions?: string[]; flow?: { id: string; name: string; runId?: string; hops?: number; correlationId?: string } };

/** The caller of a request: the signed-in user with their permissions, or (a server without sign-in) the system, who may do everything. */
export function callerOf(req: Request): TasksCaller {
    return callerFromAuth((req as Request & { qcliServerAuth?: AuthLike }).qcliServerAuth);
}

/** The caller of an auth context (a request's, a terminal command's, an MCP call's): the user, or without one the system. */
export function callerFromAuth(auth: AuthLike | undefined): TasksCaller {
    if (!auth) return SYSTEM_CALLER;
    // A command or a tool that a step of a flow runs: the flow is the caller (its memberships, "Flow: <name>", one level deeper), not an account
    if (auth.flow && isFlowCaller(auth)) return { userName: `flow:${auth.flow.name}`, can: (permission) => hasCliPermission(auth.permissions, permission), permissions: auth.permissions, flow: { ...auth.flow } };
    return { userId: auth.userId, userName: auth.userName, can: (permission) => hasCliPermission(auth.permissions, permission), permissions: auth.permissions };
}

/** Answers a {@link TasksError} as `{ error, message, field?, ...details }`, a paging error and a bad body as 400; the rest goes on to the server's handler. */
export function tasksErrorHandler(err: unknown, _req: Request, res: Response, next: NextFunction): void {
    if (err instanceof TasksError) {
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

const body = (req: Request): unknown => req.body;
const query = (req: Request): Record<string, unknown> => req.query as Record<string, unknown>;

/** The API of section 6 over the service: thin, every decision (permissions, limits, errors) is the service's. */
export function createTasksController(service: TasksService): Router {
    const router = Router();
    router.use(json({ limit: '2mb' }));
    const c = callerOf;

    // ---- projects
    router.get('/projects', wrap(async (req, res) => void res.json(await service.listProjects(c(req), query(req)))));
    router.post('/projects', wrap(async (req, res) => void res.status(201).json(await service.createProject(c(req), body(req)))));
    router.get('/projects/:key', wrap(async (req, res) => void res.json(await service.getProject(c(req), req.params.key))));
    router.put('/projects/:key', wrap(async (req, res) => void res.json(await service.updateProject(c(req), req.params.key, body(req)))));
    router.delete(
        '/projects/:key',
        wrap(async (req, res) => {
            await service.deleteProject(c(req), req.params.key, req.query.confirm);
            res.status(204).end();
        }),
    );
    router.post('/projects/:key/archive', wrap(async (req, res) => void res.json(await service.archive(c(req), req.params.key, true))));
    router.post('/projects/:key/unarchive', wrap(async (req, res) => void res.json(await service.archive(c(req), req.params.key, false))));
    router.get('/projects/:key/members', wrap(async (req, res) => void res.json(await service.getMembers(c(req), req.params.key))));
    router.put('/projects/:key/members', wrap(async (req, res) => void res.json(await service.setMembers(c(req), req.params.key, body(req)))));

    // ---- the workflow and the labels
    router.get('/projects/:key/statuses', wrap(async (req, res) => void res.json(await service.listStatuses(c(req), req.params.key))));
    router.post('/projects/:key/statuses', wrap(async (req, res) => void res.status(201).json(await service.addStatus(c(req), req.params.key, body(req)))));
    router.put('/projects/:key/statuses/order', wrap(async (req, res) => void res.json(await service.orderStatuses(c(req), req.params.key, body(req)))));
    router.put('/projects/:key/statuses/:id', wrap(async (req, res) => void res.json(await service.updateStatus(c(req), req.params.key, req.params.id, body(req)))));
    router.delete(
        '/projects/:key/statuses/:id',
        wrap(async (req, res) => {
            await service.deleteStatus(c(req), req.params.key, req.params.id, req.query.moveTo);
            res.status(204).end();
        }),
    );
    router.get('/projects/:key/labels', wrap(async (req, res) => void res.json(await service.listLabels(c(req), req.params.key))));
    router.post('/projects/:key/labels', wrap(async (req, res) => void res.status(201).json(await service.addLabel(c(req), req.params.key, body(req)))));
    router.put('/projects/:key/labels/:id', wrap(async (req, res) => void res.json(await service.updateLabel(c(req), req.params.key, req.params.id, body(req)))));
    router.delete(
        '/projects/:key/labels/:id',
        wrap(async (req, res) => {
            await service.deleteLabel(c(req), req.params.key, req.params.id);
            res.status(204).end();
        }),
    );

    // ---- the board
    router.get('/projects/:key/board', wrap(async (req, res) => void res.json(await service.board(c(req), req.params.key))));
    router.get('/projects/:key/board/:statusId', wrap(async (req, res) => void res.json(await service.boardPage(c(req), req.params.key, req.params.statusId, query(req)))));

    // ---- tasks (`bulk` before `:ref`)
    router.get('/tasks', wrap(async (req, res) => void res.json(await service.listTasks(c(req), query(req)))));
    router.post('/tasks', wrap(async (req, res) => void res.status(201).json(await service.createTask(c(req), body(req)))));
    router.post('/tasks/bulk', wrap(async (req, res) => void res.json(await service.bulk(c(req), body(req)))));
    router.get('/tasks/:ref', wrap(async (req, res) => void res.json(await service.getTask(c(req), req.params.ref))));
    router.put('/tasks/:ref', wrap(async (req, res) => void res.json(await service.updateTask(c(req), req.params.ref, body(req)))));
    router.delete(
        '/tasks/:ref',
        wrap(async (req, res) => {
            const b = body(req);
            const fromBody = b && typeof b === 'object' ? (b as Record<string, unknown>).expectedVersion : undefined;
            await service.deleteTask(c(req), req.params.ref, req.query.expectedVersion ?? fromBody);
            res.status(204).end();
        }),
    );
    router.post('/tasks/:ref/move', wrap(async (req, res) => void res.json(await service.moveTask(c(req), req.params.ref, body(req)))));
    router.get('/tasks/:ref/comments', wrap(async (req, res) => void res.json(await service.listComments(c(req), req.params.ref, query(req)))));
    router.post('/tasks/:ref/comments', wrap(async (req, res) => void res.status(201).json(await service.addComment(c(req), req.params.ref, body(req)))));
    router.put('/tasks/:ref/comments/:id', wrap(async (req, res) => void res.json(await service.editComment(c(req), req.params.ref, req.params.id, body(req)))));
    router.delete(
        '/tasks/:ref/comments/:id',
        wrap(async (req, res) => {
            await service.deleteComment(c(req), req.params.ref, req.params.id);
            res.status(204).end();
        }),
    );
    router.get('/tasks/:ref/activity', wrap(async (req, res) => void res.json(await service.listActivity(c(req), req.params.ref, query(req)))));
    router.put('/tasks/:ref/watch', wrap(async (req, res) => void res.json(await service.watch(c(req), req.params.ref, true))));
    router.delete('/tasks/:ref/watch', wrap(async (req, res) => void res.json(await service.watch(c(req), req.params.ref, false))));

    // ---- one inbox, and who can be named
    router.get('/my-work', wrap(async (req, res) => void res.json(await service.myWorkList(c(req), query(req)))));
    router.get('/my-work/count', wrap(async (req, res) => void res.json(await service.myWorkCount(c(req)))));
    router.post('/my-work/mentions/read', wrap(async (req, res) => void res.json(await service.markMentionsRead(c(req), body(req)))));
    router.get('/people', wrap(async (req, res) => void res.json(await service.peopleList(c(req), query(req)))));

    router.use(tasksErrorHandler);
    return router;
}

/** The permissions of the plugin (catalog group "Tasks"). */
export const TASKS_PERMISSION_ENTRIES = [
    { name: TASKS_PERMISSIONS.use, description: 'See and work in the task projects the account is a member of (and the public ones), create projects', group: 'Tasks' },
    { name: TASKS_PERMISSIONS.admin, description: 'Every task project, including private ones, delete projects, and the plugin settings', group: 'Tasks' },
];

export { TASKS_PREFIX };
