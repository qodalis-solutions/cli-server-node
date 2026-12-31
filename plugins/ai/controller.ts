/**
 * The HTTP API of the assistant (spec 4.6, 6.3, 6.4): thin over the store, the turn runner and the completion service. Every route passes the full
 * auth context of the request as the caller (a server without an auth provider: the anonymous administrator); a conversation is its owner's, and
 * `ai:audit` reads another person's without writing to it. What is stored as the identity of a conversation is never sent back.
 */
import { randomUUID } from 'crypto';
import { PagingError, hasQdPermission, pageOf, pagingOf, type PageRequest } from '@qodalis/server-abstractions';
import { Router, json, type NextFunction, type Request, type Response } from 'express';
import { AiCapabilityError, type AiConversation, type AiPart, type AiStoredMessage } from './model';
import { AiError } from './errors';
import { approvalView, canGrantApproval } from './approvals';
import type { AiCompletion } from './completion';
import { UNKNOWN_CAPABILITIES } from './completion';
import type { AiStreams } from './events';
import type { AiIdentity, QdServerAuthContext } from './identity';
import type { AiPageContext } from './instructions';
import type { AiProviders } from './providers';
import type { AiStore } from './store';
import type { AiSettings, AiTurnRunner } from './turn';
import { utcDayRange } from './budget';
import { SENTENCES } from './sentences';

export const MAX_ATTACHMENTS = 4;
export const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;
export const MAX_CONTEXT_BYTES = 2048;
const MAX_TEXT = 100_000;
const MAX_TITLE = 200;
const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
const DAY = 86_400_000;

/** What the audit log is told (`ai.conversation.deleted`). */
export interface AiApiAudit {
    event: 'ai.conversation.deleted';
    conversationId: string;
    userId: string;
    userName: string;
}

export interface AiApiDeps {
    store: AiStore;
    /** Undefined when the server has no tool service: nothing can run, the routes that start a turn answer `not_configured`. */
    runner?: AiTurnRunner;
    completion: AiCompletion;
    providers: AiProviders;
    settings: () => AiSettings;
    connection: () => import('@qodalis/server-abstractions').QdResolvedConnection | undefined;
    identity: AiIdentity;
    streams: AiStreams;
    /** The context of the server's anonymous administrator, for a request without an auth context. */
    anonymous: () => QdServerAuthContext;
    audit: (entry: AiApiAudit) => void;
    /** Tells the Console's socket that a conversation of the person changed. */
    announce: (userId: string, conversationId: string) => void;
    now: () => Date;
    logger?: { error(message: string): void; debug(message: string): void };
}

const asContext = (req: Request, deps: AiApiDeps): QdServerAuthContext => (req as Request & { qdServerAuth?: QdServerAuthContext }).qdServerAuth ?? deps.anonymous();
const can = (context: QdServerAuthContext, permission: string): boolean => hasQdPermission(context.permissions, permission);

const wrap = (fn: (req: Request, res: Response) => Promise<void>) => (req: Request, res: Response, next: NextFunction) => {
    fn(req, res).catch(next);
};

const bad = (message: string, field?: string): AiError => new AiError('bad_request', message, 400, field ? { field } : undefined);
const notFound = (): AiError => new AiError('not_found', 'Conversation not found.', 404);

/** The conversation as a client sees it: never the stored identity, nor which copy of the server owns it; the provider type and model id only with `ai:admin`. */
export function viewOf(c: AiConversation, admin: boolean): Omit<AiConversation, 'auth' | 'ownerId' | 'leaseUntil' | 'providerType' | 'model'> & Partial<Pick<AiConversation, 'providerType' | 'model'>> {
    const { auth: _auth, ownerId: _ownerId, leaseUntil: _leaseUntil, providerType, model, ...rest } = c;
    void _auth;
    void _ownerId;
    void _leaseUntil;
    return admin ? { ...rest, providerType, model } : rest;
}

/** A stored message as a client sees it (the provider's own data stays on the server). */
function messageView(m: AiStoredMessage): Omit<AiStoredMessage, 'providerData'> {
    const { providerData: _providerData, ...rest } = m;
    void _providerData;
    return rest;
}

const text = (value: unknown, name: string, max: number, required = false): string | undefined => {
    if (value === undefined || value === null) {
        if (required) throw bad(`${name} is required`, name);
        return undefined;
    }
    if (typeof value !== 'string') throw bad(`${name} must be text`, name);
    if (value.length > max) throw bad(`${name} is longer than ${max} characters`, name);
    return value;
};

/** The language the person reads the Console in: the header the Console sends, else the browser's first language. */
function languageOf(req: Request): string | undefined {
    const raw = String(req.headers['x-qd-language'] ?? req.headers['accept-language'] ?? '').split(',')[0]?.split(';')[0]?.trim();
    return raw && /^[A-Za-z]{2,3}(-[A-Za-z0-9]{1,8})*$/.test(raw) ? raw : undefined;
}

/** The page context of a message: at most 2 KiB as sent, with only the keys of the spec kept. */
function contextOf(raw: unknown): AiPageContext | undefined {
    if (raw === undefined || raw === null) return undefined;
    if (typeof raw !== 'object' || Array.isArray(raw)) throw bad('context must be an object', 'context');
    if (Buffer.byteLength(JSON.stringify(raw), 'utf8') > MAX_CONTEXT_BYTES) throw bad('The page context is over 2 KiB.', 'context');
    const c = raw as { route?: unknown; page?: { plugin?: unknown; kind?: unknown; id?: unknown; title?: unknown } };
    const context: AiPageContext = {};
    if (c.route !== undefined) context.route = text(c.route, 'context.route', 512)!;
    if (c.page !== undefined) {
        if (!c.page || typeof c.page !== 'object') throw bad('context.page must be an object', 'context');
        context.page = {
            plugin: text(c.page.plugin, 'context.page.plugin', 100, true)!,
            ...(c.page.kind !== undefined ? { kind: text(c.page.kind, 'context.page.kind', 100)! } : {}),
            ...(c.page.id !== undefined ? { id: text(c.page.id, 'context.page.id', 200)! } : {}),
            ...(c.page.title !== undefined ? { title: text(c.page.title, 'context.page.title', 300)! } : {}),
        };
    }
    return context;
}

/** The attachments of a message as parts: checked for number, kind, type and size, and against what the model takes. */
async function attachmentsOf(raw: unknown, deps: AiApiDeps): Promise<AiPart[]> {
    if (raw === undefined || raw === null) return [];
    if (!Array.isArray(raw)) throw bad('attachments must be a list', 'attachments');
    if (raw.length > MAX_ATTACHMENTS) throw bad(`At most ${MAX_ATTACHMENTS} attachments.`, 'attachments');
    if (raw.length === 0) return [];
    const parsed = raw.map((a, i) => {
        const item = a as { kind?: unknown; name?: unknown; mediaType?: unknown; data?: unknown };
        if (!item || typeof item !== 'object') throw bad(`attachments[${i}] must be an object`, 'attachments');
        const kind = item.kind;
        const mediaType = typeof item.mediaType === 'string' ? item.mediaType.toLowerCase().split(';')[0].trim() : '';
        const name = typeof item.name === 'string' && item.name.trim() ? item.name.trim().slice(0, 200) : `attachment-${i + 1}`;
        if (kind !== 'image' && kind !== 'file') throw new AiError('attachment_refused', `attachments[${i}]: kind must be image or file`, 400);
        if (typeof item.data !== 'string' || !BASE64.test(item.data)) throw new AiError('attachment_refused', `${name}: the data must be base64`, 400);
        const bytes = Math.floor((item.data.length * 3) / 4) - (item.data.endsWith('==') ? 2 : item.data.endsWith('=') ? 1 : 0);
        if (bytes > MAX_ATTACHMENT_BYTES) throw new AiError('attachment_refused', `${name} is over 5 MiB.`, 400);
        const accepted = kind === 'image' ? IMAGE_TYPES.has(mediaType) : mediaType === 'application/pdf' || mediaType.startsWith('text/');
        if (!accepted) throw new AiError('attachment_refused', `${name}: ${mediaType || 'this type'} is not accepted (images: PNG, JPEG, WebP, GIF; files: PDF and text).`, 400);
        return { kind, name, mediaType, data: item.data };
    });
    const capabilities = (await deps.completion.target('assistant')).capabilities ?? UNKNOWN_CAPABILITIES;
    return parsed.map((a): AiPart => {
        if (a.kind === 'image') {
            if (!capabilities.images) throw new AiError('capability_missing', 'The model of the assistant cannot read images.', 400, { capability: 'images' });
            return { kind: 'image', mediaType: a.mediaType, data: a.data };
        }
        if (capabilities.files) return { kind: 'file', name: a.name, mediaType: a.mediaType, data: a.data };
        // A text file goes as text for a model that takes no files; a PDF cannot
        if (a.mediaType.startsWith('text/')) return { kind: 'text', text: `Attachment ${a.name}:\n${Buffer.from(a.data, 'base64').toString('utf8')}` };
        throw new AiError('capability_missing', 'The model of the assistant cannot read files.', 400, { capability: 'files' });
    });
}

/** The date of a `from` or `to` query value (a day or a time), or the default. */
function instantOf(raw: unknown, name: string, fallback: Date): Date {
    if (raw === undefined || raw === '') return fallback;
    const at = typeof raw === 'string' && /^\d{4}-\d{2}-\d{2}(T[\d:.]+Z?)?$/.test(raw) ? new Date(raw.length === 10 ? `${raw}T00:00:00.000Z` : raw) : undefined;
    if (!at || Number.isNaN(at.getTime())) throw new PagingError(`${name} must be a date (2026-12-30)`, name);
    return at;
}

const SUMS = ['input', 'output', 'cacheRead', 'cacheWrite', 'billable'] as const;
type Totals = Record<(typeof SUMS)[number], number> & { cost: number | null };
function sumInto(map: Map<string, Totals & Record<string, unknown>>, key: string, label: Record<string, unknown>, row: Totals): void {
    const t = map.get(key) ?? { ...label, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, billable: 0, cost: null };
    for (const k of SUMS) t[k] += row[k];
    if (row.cost !== null) t.cost = (t.cost ?? 0) + row.cost;
    map.set(key, t);
}

export function createAiController(deps: AiApiDeps): Router {
    const router = Router();
    const small = json({ limit: '100kb' });
    // Four attachments of 5 MiB each go inside the message as base64
    const big = json({ limit: '30mb' });
    const { store } = deps;

    /** A conversation of the caller's; with `audit` an auditor reads others' as well. Anything else is "not found". */
    const find = async (req: Request, options: { audit?: boolean } = {}): Promise<{ conversation: AiConversation; context: QdServerAuthContext }> => {
        const context = asContext(req, deps);
        const conversation = await store.conversations.get(String(req.params.id));
        if (!conversation) throw notFound();
        if (conversation.userId !== context.userId && !(options.audit && can(context, 'ai:audit'))) throw notFound();
        return { conversation, context };
    };
    const runner = (): AiTurnRunner => {
        if (!deps.runner) throw new AiError('not_configured', SENTENCES.notConfigured, 503);
        return deps.runner;
    };

    router.get(
        '/status',
        wrap(async (req, res) => {
            const context = asContext(req, deps);
            const admin = can(context, 'ai:admin');
            const target = await deps.completion.target('assistant').catch(() => undefined);
            const settings = deps.settings();
            if (!target) {
                res.json({ configured: false, canAdmin: admin });
                return;
            }
            res.json({
                configured: true,
                assistant: { capabilities: target.capabilities ?? UNKNOWN_CAPABILITIES },
                shell: settings.shell,
                budget: { usedToday: await deps.completion.usedToday(context.userId), dailyLimit: settings.dailyTokensPerUser },
                canAdmin: admin,
                ...(admin ? { providerType: target.provider.type, model: settings.model.trim(), smallModel: settings.smallModel?.trim() || settings.model.trim() } : {}),
            });
        }),
    );

    router.get(
        '/models',
        wrap(async (req, res) => {
            if (!can(asContext(req, deps), 'ai:admin')) throw new AiError('forbidden', 'This needs the permission ai:admin.', 403);
            const paging = pagingOf(req.query as Record<string, unknown>);
            const connection = deps.connection();
            const models = connection ? await deps.providers.models(connection, deps.settings().models).catch(() => deps.settings().models) : deps.settings().models;
            res.json(pageOf(models, paging));
        }),
    );

    router.get(
        '/conversations',
        wrap(async (req, res) => {
            const context = asContext(req, deps);
            const query = req.query as Record<string, unknown>;
            const paging = pagingOf(query);
            let userId = context.userId;
            if (typeof query.user === 'string' && query.user && query.user !== context.userId) {
                if (!can(context, 'ai:audit')) throw new AiError('forbidden', 'This needs the permission ai:audit.', 403);
                userId = query.user;
            }
            const q = typeof query.q === 'string' && query.q.trim() ? query.q.trim() : undefined;
            const page = await store.conversations.list(userId, paging, q);
            res.json({ items: page.items.map((c) => viewOf(c, can(context, 'ai:admin'))), total: page.total });
        }),
    );

    router.post(
        '/conversations',
        small,
        wrap(async (req, res) => {
            const context = asContext(req, deps);
            const body = (req.body ?? {}) as { title?: unknown };
            const title = text(body.title, 'title', MAX_TITLE)?.trim() ?? '';
            const target = await deps.completion.target('assistant');
            const now = deps.now().toISOString();
            const conversation: AiConversation = {
                id: randomUUID(),
                userId: context.userId,
                userName: context.userName,
                title,
                status: 'idle',
                auth: deps.identity.capture(context) as unknown as Record<string, unknown>,
                providerType: target.provider.type,
                model: target.id,
                grants: [],
                loadedTools: [],
                lastSeq: 0,
                tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                createdAt: now,
                updatedAt: now,
            };
            await store.conversations.create(conversation);
            deps.announce(context.userId, conversation.id);
            res.status(201).json(viewOf(conversation, can(context, 'ai:admin')));
        }),
    );

    router.get(
        '/conversations/:id',
        wrap(async (req, res) => {
            const { conversation } = await find(req, { audit: true });
            res.json({ ...viewOf(conversation, can(asContext(req, deps), 'ai:admin')), approvals: (await store.approvals.pending(conversation.id)).map((a) => approvalView(a, canGrantApproval(a.tool, a.class, deps.settings().alwaysAsk))) });
        }),
    );

    router.get(
        '/conversations/:id/messages',
        wrap(async (req, res) => {
            const { conversation } = await find(req, { audit: true });
            const page = await store.messages.list(conversation.id, pagingOf(req.query as Record<string, unknown>));
            res.json({ items: page.items.map(messageView), total: page.total });
        }),
    );

    router.patch(
        '/conversations/:id',
        small,
        wrap(async (req, res) => {
            const { conversation } = await find(req);
            const title = text((req.body ?? {}).title, 'title', MAX_TITLE, true)!.trim();
            if (!title) throw bad('title is required', 'title');
            await store.conversations.update(conversation.id, { title, updatedAt: deps.now().toISOString() });
            deps.announce(conversation.userId, conversation.id);
            res.json(viewOf((await store.conversations.get(conversation.id)) ?? { ...conversation, title }, can(asContext(req, deps), 'ai:admin')));
        }),
    );

    router.delete(
        '/conversations/:id',
        wrap(async (req, res) => {
            const { conversation, context } = await find(req);
            if (conversation.status === 'running' || conversation.status === 'restarting') throw new AiError('turn_running', 'The conversation is running a turn. Stop it first.', 409);
            await store.conversations.delete(conversation.id);
            deps.audit({ event: 'ai.conversation.deleted', conversationId: conversation.id, userId: context.userId, userName: context.userName });
            deps.announce(conversation.userId, conversation.id);
            res.status(204).end();
        }),
    );

    router.post(
        '/conversations/:id/messages',
        big,
        wrap(async (req, res) => {
            const { conversation, context } = await find(req);
            const body = (req.body ?? {}) as { text?: unknown; attachments?: unknown; context?: unknown };
            const message = text(body.text, 'text', MAX_TEXT) ?? '';
            const attachments = await attachmentsOf(body.attachments, deps);
            const page = contextOf(body.context);
            const language = languageOf(req);
            const started = await runner().send(conversation.id, context as never, { text: message, ...(attachments.length ? { attachments } : {}), ...(page ? { context: page } : {}), ...(language ? { language } : {}) });
            deps.announce(conversation.userId, conversation.id);
            res.status(202).json(started);
        }),
    );

    router.get(
        '/conversations/:id/events',
        wrap(async (req, res) => {
            const { conversation } = await find(req, { audit: true });
            const raw = req.query.after ?? req.headers['last-event-id'];
            let after = 0;
            if (raw !== undefined && raw !== '') {
                if (typeof raw !== 'string' || !/^\d{1,15}$/.test(raw)) throw bad('after must be a sequence number (0 or more)', 'after');
                after = Number(raw);
            }
            await deps.streams.serve(req, res, conversation.id, after);
        }),
    );

    router.post(
        '/conversations/:id/approvals/:approvalId',
        small,
        wrap(async (req, res) => {
            const { conversation, context } = await find(req);
            const body = (req.body ?? {}) as { decision?: unknown; scope?: unknown; args?: unknown; reason?: unknown };
            if (body.decision !== 'approve' && body.decision !== 'deny') throw bad("decision must be 'approve' or 'deny'", 'decision');
            if (body.scope !== undefined && body.scope !== 'once' && body.scope !== 'conversation') throw bad("scope must be 'once' or 'conversation'", 'scope');
            if (body.args !== undefined && (body.args === null || typeof body.args !== 'object' || Array.isArray(body.args))) throw bad('args must be an object', 'args');
            const reason = text(body.reason, 'reason', 1000);
            await runner().decide(conversation.id, String(req.params.approvalId), context as never, {
                decision: body.decision,
                ...(body.scope ? { scope: body.scope } : {}),
                ...(body.args ? { args: body.args as Record<string, unknown> } : {}),
                ...(reason ? { reason } : {}),
            });
            deps.announce(conversation.userId, conversation.id);
            res.status(202).json({});
        }),
    );

    router.post(
        '/conversations/:id/stop',
        wrap(async (req, res) => {
            const { conversation } = await find(req);
            // The owner is checked above: the runner's `stop` takes no caller. The turn ends on its own; the stream says when
            void runner().stop(conversation.id).catch((error) => deps.logger?.error(`ai: stopping conversation ${conversation.id} failed: ${(error as Error)?.message ?? error}`));
            res.status(202).json({});
        }),
    );

    router.post(
        '/conversations/:id/continue',
        wrap(async (req, res) => {
            const { conversation, context } = await find(req);
            const started = await runner().continue(conversation.id, context as never);
            deps.announce(conversation.userId, conversation.id);
            res.status(202).json(started);
        }),
    );

    /** The window of a usage query: the last 30 days, or what `from` and `to` name. */
    const window = (query: Record<string, unknown>): { from: Date; to: Date } => {
        const today = utcDayRange(deps.now());
        const to = instantOf(query.to, 'to', today.to);
        const from = instantOf(query.from, 'from', new Date(today.to.getTime() - 30 * DAY));
        if (from >= to) throw new PagingError('from must be before to', 'from');
        return { from, to };
    };

    router.get(
        '/usage',
        wrap(async (req, res) => {
            const context = asContext(req, deps);
            const query = req.query as Record<string, unknown>;
            const paging = pagingOf(query);
            const { from, to } = window(query);
            const rows = await store.usage.byDayModel(context.userId, from.toISOString(), to.toISOString());
            if (can(context, 'ai:admin')) {
                res.json(pageOf(rows, paging));
                return;
            }
            // A model id is for ai:admin only: the rows of a day are one
            const byDay = new Map<string, Totals & Record<string, unknown>>();
            for (const row of rows) sumInto(byDay, row.day, { day: row.day }, row);
            res.json(pageOf([...byDay.values()], paging));
        }),
    );

    router.get(
        '/usage/all',
        wrap(async (req, res) => {
            const context = asContext(req, deps);
            if (!can(context, 'ai:audit')) throw new AiError('forbidden', 'This needs the permission ai:audit.', 403);
            const query = req.query as Record<string, unknown>;
            const paging: PageRequest = pagingOf(query);
            const { from, to } = window(query);
            const people = await store.usage.byUser(from.toISOString(), to.toISOString(), paging);
            const rows = await store.usage.byDayModel(undefined, from.toISOString(), to.toISOString());
            const byModel = new Map<string, Totals & Record<string, unknown>>();
            const byDay = new Map<string, Totals & Record<string, unknown>>();
            for (const row of rows) {
                sumInto(byModel, row.model, { model: row.model }, row);
                sumInto(byDay, row.day, { day: row.day }, row);
            }
            const names = await store.conversations.latestUserNames(people.items.map((p) => p.userId));
            const items = people.items.map((p) => ({ userId: p.userId, ...(names.has(p.userId) ? { userName: names.get(p.userId) } : {}), ...p }));
            // The totals by model (and so the model ids) only with ai:admin as well
            res.json({ items, total: people.total, ...(can(context, 'ai:admin') ? { byModel: [...byModel.values()] } : {}), byDay: [...byDay.values()] });
        }),
    );

    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    router.use((error: unknown, _req: Request, res: Response, next: NextFunction) => {
        if (res.headersSent) {
            // A stream that failed half way: nothing can be said any more
            res.end();
            return;
        }
        if (error instanceof AiError) {
            res.status(error.status).json({ error: error.code, message: error.message, ...(error.extra ?? {}) });
            return;
        }
        if (error instanceof AiCapabilityError) {
            res.status(400).json({ error: 'capability_missing', capability: error.capability, message: error.message });
            return;
        }
        if (error instanceof PagingError) {
            res.status(400).json({ error: 'invalid_field', message: error.message, field: error.field });
            return;
        }
        const type = error && typeof error === 'object' ? (error as { type?: string }).type : undefined;
        if (type === 'entity.parse.failed') {
            res.status(400).json({ error: 'invalid_json', message: 'the body is not valid JSON' });
            return;
        }
        if (type === 'entity.too.large') {
            res.status(413).json({ error: 'too_large', message: 'the body is too large' });
            return;
        }
        next(error);
    });

    return router;
}
