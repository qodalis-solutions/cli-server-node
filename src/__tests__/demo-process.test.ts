/**
 * The demo itself: its own entry (`demo/src/index.ts`) started as a process, with the event catalog and every demo source. No flow or job
 * source may report an error, and `hello` runs to completion over HTTP, with `flow:run-completed` in the events history.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'child_process';
import { mkdtempSync, rmSync } from 'fs';
import { createServer } from 'net';
import { tmpdir } from 'os';
import { join, resolve } from 'path';

const ROOT = resolve(__dirname, '..', '..');
const dir = mkdtempSync(join(tmpdir(), 'qd-demo-proc-'));
let child: ChildProcess | undefined;
afterAll(() => {
    // The whole process group, by pid (tsx starts a child of its own)
    if (child?.pid) {
        try {
            process.kill(-child.pid, 'SIGKILL');
        } catch {
            // already gone
        }
    }
    rmSync(dir, { recursive: true, force: true });
});

const freePort = (): Promise<number> =>
    new Promise((ok) => {
        const s = createServer().listen(0, () => {
            const port = (s.address() as { port: number }).port;
            s.close(() => ok(port));
        });
    });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('the demo process', () => {
    it('starts with every source loaded without an error and runs the hello flow to completion', async () => {
        const port = await freePort();
        const log: string[] = [];
        child = spawn(join(ROOT, 'node_modules/.bin/tsx'), ['src/index.ts'], {
            cwd: join(ROOT, 'demo'),
            env: { ...process.env, PORT: String(port), QD_DEMO_DB: join(dir, 'demo.sqlite'), QD_DEMO_CONFIG: join(dir, 'config.json') },
            detached: true,
            stdio: ['ignore', 'pipe', 'pipe'],
        });
        child.stdout?.on('data', (d) => log.push(String(d)));
        child.stderr?.on('data', (d) => log.push(String(d)));
        const base = `http://localhost:${port}/api/v1/qd`;
        const call = async (path: string, init: RequestInit & { token?: string } = {}) => {
            const res = await fetch(`${base}${path}`, { ...init, headers: { 'content-type': 'application/json', ...(init.token ? { authorization: `Bearer ${init.token}` } : {}) } });
            return { status: res.status, body: (await res.json().catch(() => undefined)) as any };
        };
        let token = '';
        const end = Date.now() + 90_000;
        while (!token) {
            if (Date.now() > end) throw new Error(`the demo did not start:\n${log.join('')}`);
            token = await call('/auth/login', { method: 'POST', body: JSON.stringify({ username: 'root', password: 'root' }) }).then((r) => r.body?.token ?? '', () => '');
            if (!token) await sleep(300);
        }
        /** Polls until `done` answers a value, up to `ms` (the demo loads its sources and starts its worker after it starts listening). */
        const until = async <T>(what: string, ms: number, done: () => Promise<T | undefined>): Promise<T> => {
            const stop = Date.now() + ms;
            for (;;) {
                const value = await done().catch(() => undefined);
                if (value !== undefined) return value;
                if (Date.now() > stop) throw new Error(`timed out waiting for ${what}:\n${log.join('').slice(-3000)}`);
                await sleep(300);
            }
        };
        // every source loaded, without an error (a bad file would stop the worker and the triggers)
        const sources = await until('the flow sources', 90_000, async () => {
            const list = (await call('/flows/sources', { token })).body as Array<{ id: string; flows: number; error?: string }> | undefined;
            return Array.isArray(list) && (list.find((s) => s.id === 'demo-flows')?.flows ?? 0) >= 10 ? list : undefined;
        });
        expect(sources.filter((s) => s.error).map((s) => `${s.id}: ${s.error}`)).toEqual([]);
        expect(log.join('')).not.toMatch(/flows: startup failed|failed to load/i);
        // the demo site (it has a public address and a dynamic page) is seeded and served at the root, sitemap included
        const root = `http://localhost:${port}`;
        const served = await until('the demo site to be served', 90_000, async () => ((await fetch(`${root}/`)).status === 200 ? true : undefined));
        expect(served).toBe(true);
        expect(log.join('')).not.toMatch(/seeding the site failed/i);
        const sitemap = await fetch(`${root}/sitemap.xml`);
        expect([sitemap.status, sitemap.headers.get('content-type')]).toEqual([200, expect.stringMatching(/^application\/xml/)]);
        expect(sitemap.headers.get('content-security-policy')).toContain('sandbox');
        expect(await sitemap.text()).not.toContain('<!--qs:');
        const hello = await until('the hello flow', 60_000, async () => (await call('/flows?size=100', { token })).body?.items?.find((f: { name: string }) => f.name === 'hello'));
        const started = await until('the hello run to start', 60_000, async () => {
            const r = await call(`/flows/${hello.id}/run`, { method: 'POST', token, body: '{}' });
            return r.status < 300 && r.body?.runId ? r : undefined;
        });
        await until('the hello run to complete', 90_000, async () => {
            const status = (await call(`/flows/runs/${started.body.runId}`, { token })).body?.status;
            if (status === 'failed' || status === 'cancelled') throw new Error(`the hello run ${status}`);
            return status === 'completed' ? true : undefined;
        });
        const history = await until('flow:run-completed in the history', 30_000, async () => {
            const r = await call('/events/history?type=flow:run-completed', { token });
            return r.body?.items?.length > 0 ? r : undefined;
        });
        expect(history.body.items.length).toBeGreaterThan(0);
    }, 300_000);
});
