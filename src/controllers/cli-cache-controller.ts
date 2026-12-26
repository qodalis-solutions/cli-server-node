import { Router, type Request, type Response } from 'express';
import { pagingOf, sendPagingError } from '@qodalis/cli-server-abstractions';
import type { CliCache } from '../cache/cli-cache';

export interface CliCacheControllerDeps {
    cache: CliCache;
    /** Whether the caller holds the permission (every one on a server without sign-in, except admin ones for an anonymous caller). */
    can(req: Request, permission: string): boolean;
    audit?(req: Request, event: string, details: string): void;
    /** The name of this copy, as its heartbeats say it (`instanceId`): a registered cache is cleared on this copy only and the answer names it (contract 36). */
    copy?: string;
}

const READ = 'cache:read';
const MANAGE = 'cache:manage';
const MAX_VALUE_CHARS = 4096;

/**
 * `/api/v1/qcli/cache` (contract section 14; the gate requires `cache:read`): stats, keys, one entry (`cache:manage`, it shows values)
 * and clearing (`cache:manage`, audited).
 */
export function createCliCacheController(deps: CliCacheControllerDeps): Router {
    const router = Router();
    const need = (req: Request, res: Response, permission: string): boolean => {
        if (deps.can(req, permission)) return true;
        res.status(403).json({ error: `forbidden: missing permission ${permission}` });
        return false;
    };

    /** The cache a request names with `store` (`main` by default); answers 400 `unknown_store` itself and gives undefined. */
    const storeOf = (req: Request, res: Response, source: Record<string, unknown>): CliCache | undefined => {
        const id = typeof source.store === 'string' && source.store ? source.store : 'main';
        const cache = deps.cache.forStore(id);
        if (!cache) res.status(400).json({ error: `unknown store ${id}: the stores of this server are ${deps.cache.storeIds().join(', ')}`, code: 'unknown_store' });
        return cache;
    };

    router.get('/stats', async (req, res) => {
        if (!need(req, res, READ)) return;
        const cache = storeOf(req, res, req.query);
        if (!cache) return;
        const stats = await cache.statistics();
        res.json({ ...stats, store: typeof req.query.store === 'string' && req.query.store ? req.query.store : 'main', stores: await deps.cache.storesStats() });
    });

    router.get('/keys', async (req, res) => {
        if (!need(req, res, READ)) return;
        let paging;
        try {
            paging = pagingOf(req.query);
        } catch (err) {
            if (sendPagingError(err, res)) return;
            throw err;
        }
        const namespace = typeof req.query.namespace === 'string' && req.query.namespace ? req.query.namespace : undefined;
        const q = typeof req.query.q === 'string' ? req.query.q : '';
        const cache = storeOf(req, res, req.query);
        if (!cache) return;
        const page = await cache.keys(namespace, q, paging.page, paging.size);
        res.json({ ...page, items: page.items.map((k) => (cache.isPrivate(k.key) ? { ...k, private: true } : k)) });
    });

    router.get('/entry', async (req, res) => {
        if (!need(req, res, MANAGE)) return;
        const key = typeof req.query.key === 'string' ? req.query.key : '';
        if (!key) return void res.status(400).json({ error: 'key is required', code: 'invalid_request' });
        const cache = storeOf(req, res, req.query);
        if (!cache) return;
        let entry;
        try {
            entry = await cache.entry(key);
        } catch (err) {
            return void res.status(400).json({ error: (err as Error).message, code: 'invalid_request' });
        }
        if (!entry) return void res.status(404).json({ error: 'cache entry not found', code: 'not_found' });
        // A private entry (an answer kept for one token, a private namespace such as the step results): it exists and has a size, its value stays in the cache
        if (cache.isPrivate(entry.key)) return void res.json({ key: entry.key, private: true, size: entry.bytes, bytes: entry.bytes, expiresAt: entry.expiresAt, tags: entry.tags, value: '' });
        const truncated = entry.value.length > MAX_VALUE_CHARS;
        res.json({ ...entry, value: truncated ? entry.value.slice(0, MAX_VALUE_CHARS) : entry.value, ...(truncated ? { truncated: true } : {}) });
    });

    router.post('/clear', async (req, res) => {
        if (!need(req, res, MANAGE)) return;
        const body = (req.body ?? {}) as { key?: unknown; tag?: unknown; namespace?: unknown; all?: unknown; store?: unknown; registered?: unknown };
        const given = (['key', 'tag', 'namespace', 'all', 'registered'] as const).filter((k) => body[k] !== undefined);
        const invalid = (message: string) => res.status(400).json({ error: message, code: 'invalid_request' });
        if (given.length !== 1) return void invalid('give exactly one of key, tag, namespace, all and registered');
        if (given[0] === 'registered') {
            // A cache a plugin keeps in its own process (contract 35.4): this copy only
            if (typeof body.registered !== 'string' || !body.registered) return void invalid('registered is text');
            const found = deps.cache.registered(body.registered);
            if (!found) return void res.status(404).json({ error: `no registered cache ${body.registered}`, code: 'not_found' });
            if (!found.clear) return void invalid(`the cache ${body.registered} cannot be cleared`);
            const before = deps.cache.registeredStats().find((s) => s.id === body.registered)?.entries ?? 0;
            try {
                await found.clear();
            } catch (err) {
                return void res.status(500).json({ error: `clearing ${body.registered} failed: ${(err as Error).message}`, code: 'clear_failed' });
            }
            const after = deps.cache.registeredStats().find((s) => s.id === body.registered)?.entries ?? 0;
            const cleared = Math.max(0, before - after);
            deps.audit?.(req, 'cache.clear', `registered ${body.registered} (this copy only): ${cleared} cleared`);
            return void res.json({ cleared: true, copy: deps.copy ?? '', deleted: cleared });
        }
        const cache = storeOf(req, res, body as Record<string, unknown>);
        if (!cache) return;
        let deleted: number;
        let what: string;
        try {
            if (given[0] === 'key') {
                if (typeof body.key !== 'string') return void invalid('key is text');
                deleted = (await cache.delete(body.key)) ? 1 : 0;
                what = `key ${body.key}`;
            } else if (given[0] === 'tag') {
                if (typeof body.tag !== 'string') return void invalid('tag is text');
                deleted = await cache.deleteByTag(body.tag);
                what = `tag ${body.tag}`;
            } else if (given[0] === 'namespace') {
                if (typeof body.namespace !== 'string' || !body.namespace) return void invalid('namespace is text');
                deleted = await cache.clearNamespace(body.namespace);
                what = `namespace ${body.namespace}`;
            } else {
                if (body.all !== true) return void invalid('all is true');
                deleted = await cache.clearAll();
                what = 'everything';
            }
        } catch (err) {
            return void invalid((err as Error).message);
        }
        deps.audit?.(req, 'cache.clear', `${typeof body.store === 'string' && body.store && body.store !== 'main' ? `store ${body.store}, ` : ''}${what}: ${deleted} deleted`);
        res.json({ deleted });
    });

    return router;
}
