import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'crypto';
import type { NextFunction, Request, Response } from 'express';
import express, { Router } from 'express';
import type { CliPluginLogger } from '@qodalis/cli-server-abstractions';
import { FlowsError } from './errors';
import { TRIGGER_NODE_ID } from './model';
import type { FlowRecord, FlowRunRecord, FlowsStore } from './store';

/** Public, so outside the versioned API (the server does not let a plugin open a prefix under /api/v1/qcli, as messaging and reports files do). */
export const HOOKS_PREFIX = '/api/qcli/flows/hooks';
export const MAX_HOOK_BODY_BYTES = 256 * 1024;
export const HOOK_CALLS_PER_MINUTE = 60;
const DROPPED_HEADERS = new Set(['authorization', 'cookie']);
const TOKEN = /^[0-9a-f]{64}$/;
const SECRET_REF = /^\{\{\s*secrets\.([A-Za-z0-9_]+)\s*\}\}$/;

export interface FlowWebhooksOptions {
    store: FlowsStore;
    clock: () => Date;
    /** `secrets.<NAME>` for a signature secret written as `{{ secrets.NAME }}`. */
    secrets?: () => Record<string, unknown> | undefined;
    wake?: () => void;
    onDrop?: (flowId: string) => void;
    logger?: CliPluginLogger;
}

/**
 * `trigger.webhook` (contract section 7d): `POST /api/qcli/flows/hooks/<token>` starts the flow that owns the token. The token
 * (32 random bytes as hex) is the only credential; a `secret` in the trigger asks for `X-Signature: sha256=<hmac of the body>` as well.
 */
export class FlowWebhooks {
    private readonly calls = new Map<string, { minute: number; count: number }>();

    constructor(private readonly options: FlowWebhooksOptions) {}

    /** The flow's token: made on first use, so a flow without a webhook trigger never gets one. */
    async tokenOf(flowId: string): Promise<string> {
        const have = await this.options.store.hookOfFlow(flowId);
        if (have) return have;
        return this.rotate(flowId);
    }

    /** A new token (the old one stops working). */
    async rotate(flowId: string): Promise<string> {
        for (let attempt = 0; attempt < 3; attempt++) {
            const token = randomBytes(32).toString('hex');
            if (await this.options.store.setHook(flowId, token, this.options.clock().toISOString())) return token;
        }
        throw new FlowsError(500, 'token_failed', 'a webhook token could not be made');
    }

    private sweptMinute = -1;

    /** Counts a call of a known token; true when it is over the limit. The map holds the tokens called this minute only: expired entries are swept once a minute. */
    private limited(token: string): boolean {
        const minute = Math.floor(this.options.clock().getTime() / 60_000);
        if (this.sweptMinute !== minute) {
            for (const [k, v] of this.calls) if (v.minute !== minute) this.calls.delete(k);
            this.sweptMinute = minute;
        }
        const entry = this.calls.get(token);
        if (!entry) {
            this.calls.set(token, { minute, count: 1 });
            return false;
        }
        return ++entry.count > HOOK_CALLS_PER_MINUTE;
    }

    /**
     * The checks that need no body: the token's format, a flow that owns it (an unknown token is 404 and leaves no trace, not even a
     * rate-limit entry), the rate limit of a known token, and that the flow is enabled, published and has a webhook trigger. Either the
     * answer to send, or the flow and its trigger settings (the body is read only after this).
     */
    async admit(token: string): Promise<{ answer: { status: number; body: Record<string, unknown> } } | { flow: FlowRecord; config: Record<string, unknown> }> {
        const notFound = { answer: { status: 404, body: { error: 'not_found', message: 'webhook not found' } } };
        if (!TOKEN.test(token)) return notFound;
        const store = this.options.store;
        const flowId = await store.flowOfHook(token);
        if (!flowId) return notFound;
        if (this.limited(token)) return { answer: { status: 429, body: { error: 'rate_limited', message: `at most ${HOOK_CALLS_PER_MINUTE} calls a minute` } } };
        const flow = await store.getFlow(flowId);
        if (!flow || !flow.enabled || flow.publishedVersion === null || flow.trigger.type !== 'trigger.webhook') return notFound;
        const version = await store.getVersion(flow.id, flow.publishedVersion);
        return { flow, config: version?.definition.nodes.find((n) => n.id === TRIGGER_NODE_ID)?.config ?? {} };
    }

    /** Handles one call: the HTTP status and body. `raw` is the request body as it came. */
    async receive(token: string, headers: Record<string, string | string[] | undefined>, raw: Buffer | undefined): Promise<{ status: number; body: Record<string, unknown> }> {
        const admitted = await this.admit(token);
        return 'answer' in admitted ? admitted.answer : this.accept(admitted.flow, admitted.config, headers, raw);
    }

    /** The rest of a call once the flow is known: the body's size, the signature, JSON (empty: no data; not JSON: 400 `invalid_json`, whatever the content type), the flow's limits, the run. */
    async accept(flow: FlowRecord, config: Record<string, unknown>, headers: Record<string, string | string[] | undefined>, raw: Buffer | undefined): Promise<{ status: number; body: Record<string, unknown> }> {
        const store = this.options.store;
        if ((raw?.length ?? 0) > MAX_HOOK_BODY_BYTES) return { status: 413, body: { error: 'too_large', message: `the body is at most ${MAX_HOOK_BODY_BYTES / 1024} KB` } };
        const secret = this.secretOf(config.secret, flow.name);
        if (secret) {
            const given = String(Array.isArray(headers['x-signature']) ? headers['x-signature'][0] : headers['x-signature'] ?? '');
            const expected = `sha256=${createHmac('sha256', secret).update(raw ?? Buffer.alloc(0)).digest('hex')}`;
            const a = Buffer.from(given);
            const b = Buffer.from(expected);
            if (a.length !== b.length || !timingSafeEqual(a, b)) return { status: 401, body: { error: 'bad_signature', message: 'X-Signature does not match the body' } };
        }

        // The body is JSON whatever the content type; checked after the signature, so a wrong signature is 401 first
        let body: unknown;
        if (raw && raw.length > 0) {
            try {
                body = JSON.parse(raw.toString('utf8'));
            } catch {
                return { status: 400, body: { error: 'invalid_json', message: 'the body is not JSON' } };
            }
        }

        const counts = (await store.runCounts([flow.id])).get(flow.id) ?? { queued: 0, active: 0 };
        const { overlap, maxConcurrentRuns, maxQueued } = flow.limits;
        if ((overlap === 'skip' && counts.queued + counts.active >= maxConcurrentRuns) || counts.queued >= maxQueued) {
            this.options.onDrop?.(flow.id);
            return { status: 429, body: { error: 'flow_busy', message: 'the flow has too many runs queued or running' } };
        }
        const lower: Record<string, string> = {};
        for (const [k, v] of Object.entries(headers)) if (v !== undefined && !DROPPED_HEADERS.has(k.toLowerCase())) lower[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : String(v);
        const data = body === undefined ? {} : body;
        const now = this.options.clock().toISOString();
        const run: FlowRunRecord = {
            id: randomUUID(),
            flowId: flow.id,
            flowName: flow.name,
            flowVersion: flow.publishedVersion as number,
            status: 'queued',
            error: null,
            correlationId: randomUUID(),
            hops: 0,
            cancelRequested: false,
            startedBy: null,
            createdAt: now,
            startedAt: null,
            completedAt: null,
            trigger: { kind: 'webhook', data, headers: lower, input: data },
            input: data,
            state: { tokens: [{ id: randomUUID(), nodeId: TRIGGER_NODE_ID, visit: 1, attempt: 1 }], vars: {}, steps: {}, visits: {}, stepCount: 0 },
            output: null,
            draftDefinition: null,
            dedupKey: null,
            wakeAt: null,
            claimToken: null,
            leaseUntil: null,
        };
        await store.insertRun(run);
        this.options.wake?.();
        return { status: 202, body: { runId: run.id } };
    }

    /**
     * The signature secret: a reference `{{ secrets.NAME }}` to a server secret. A secret that is missing, or written out as a literal (a
     * definition older than that rule), makes the webhook unusable: 503 `not_configured` with no detail for the caller, the name in the log.
     */
    private secretOf(value: unknown, flowName: string): string | undefined {
        if (typeof value !== 'string' || value === '') return undefined;
        const ref = SECRET_REF.exec(value.trim());
        const resolved = ref ? this.options.secrets?.()?.[ref[1]] : undefined;
        if (typeof resolved !== 'string' || resolved === '') {
            this.options.logger?.warn(`flows: the webhook of flow ${flowName} is not configured: ${ref ? `the secret ${ref[1]} is not set` : 'its secret is not a reference {{ secrets.NAME }}'}`);
            throw new FlowsError(503, 'not_configured', 'the webhook is not configured');
        }
        return resolved;
    }

    /** The Express handler mounted (public) at {@link HOOKS_PREFIX}: the body is read only once the token and the flow checked out, and never past 256 KB. */
    handler(): Router {
        const router = Router();
        const fail = (res: Response, err: unknown) => {
            this.options.logger?.warn(`flows: a webhook call failed: ${String(err)}`);
            const e = err instanceof FlowsError ? err : undefined;
            res.status(e?.status ?? 500).json(e ? e.toBody() : { error: 'internal_error', message: 'the webhook failed' });
        };
        router.post(
            '/:token',
            (req: Request, res: Response, next: NextFunction) => {
                this.admit(req.params.token).then(
                    (admitted) => {
                        if ('answer' in admitted) return void res.status(admitted.answer.status).json(admitted.answer.body);
                        (req as Request & { hook?: { flow: FlowRecord; config: Record<string, unknown> } }).hook = admitted;
                        next();
                    },
                    (err) => fail(res, err),
                );
            },
            // The raw bytes, whatever the content type: the server's JSON parser leaves this path alone (see create-cli-server)
            express.raw({ type: () => true, limit: MAX_HOOK_BODY_BYTES }),
            (err: unknown, _req: Request, res: Response, next: (e?: unknown) => void) => {
                if ((err as { type?: string })?.type === 'entity.too.large') return void res.status(413).json({ error: 'too_large', message: `the body is at most ${MAX_HOOK_BODY_BYTES / 1024} KB` });
                next(err);
            },
            (req: Request, res: Response) => {
                const hook = (req as Request & { hook: { flow: FlowRecord; config: Record<string, unknown> } }).hook;
                const raw = Buffer.isBuffer(req.body) ? req.body : undefined;
                this.accept(hook.flow, hook.config, req.headers, raw)
                    .then((answer) => res.status(answer.status).json(answer.body))
                    .catch((err) => fail(res, err));
            },
        );
        return router;
    }
}
