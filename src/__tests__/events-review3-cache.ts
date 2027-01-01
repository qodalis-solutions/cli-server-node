/** The response cache of the review's rules (22): an app with `qdResponseCache` in front of a counting handler. */
import express from 'express';
import request from 'supertest';
import { qdResponseCache } from '@qodalis/server-abstractions';
import { QdCache } from '../cache/qd-cache';
import { MemoryCacheStore } from '../cache/memory-cache-store';

export function cached(options: { tags?: string[] } = {}) {
    const cache = new QdCache({ store: new MemoryCacheStore() });
    const calls = { n: 0 };
    const app = express();
    app.use('/api', qdResponseCache({ cache, ttl: 60, tags: options.tags ?? ['t'] }) as never);
    app.get('/api/*', (_req, res) => {
        calls.n++;
        res.setHeader('Access-Control-Allow-Origin', 'https://one.example');
        res.setHeader('Access-Control-Allow-Credentials', 'true');
        res.json({ n: calls.n });
    });
    return { app, calls, cache };
}
export const settle = () => new Promise((r) => setTimeout(r, 30));
