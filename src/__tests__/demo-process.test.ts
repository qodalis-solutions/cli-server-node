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
const dir = mkdtempSync(join(tmpdir(), 'qcli-demo-proc-'));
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
            env: { ...process.env, PORT: String(port), QCLI_DEMO_DB: join(dir, 'demo.sqlite'), QCLI_DEMO_CONFIG: join(dir, 'config.json') },
            detached: true,
            stdio: ['ignore', 'pipe', 'pipe'],
        });
        child.stdout?.on('data', (d) => log.push(String(d)));
        child.stderr?.on('data', (d) => log.push(String(d)));
        const base = `http://localhost:${port}/api/v1/qcli`;
        const call = async (path: string, init: RequestInit & { token?: string } = {}) => {
            const res = await fetch(`${base}${path}`, { ...init, headers: { 'content-type': 'application/json', ...(init.token ? { authorization: `Bearer ${init.token}` } : {}) } });
            return { status: res.status, body: (await res.json().catch(() => undefined)) as any };
        };
        let token = '';
        const end = Date.now() + 90_000;
        while (!token) {
            if (Date.now() > end) throw new Error(`the demo did not start:\n${log.join('')}`);
            token = await call('/auth/login', { method: 'POST', body: JSON.stringify({ username: 'root', password: 'admin' }) }).then((r) => r.body?.token ?? '', () => '');
            if (!token) await sleep(300);
        }
        // every source: no error (a bad file would stop the worker and the triggers)
        const sources = (await call('/flows/sources', { token })).body as Array<{ id: string; flows: number; error?: string }>;
        expect(sources.filter((s) => s.error).map((s) => `${s.id}: ${s.error}`)).toEqual([]);
        expect(sources.find((s) => s.id === 'demo-flows')!.flows).toBeGreaterThanOrEqual(10);
        expect(log.join('')).not.toMatch(/flows: startup failed|failed to load/i);
        const hello = (await call('/flows?size=100', { token })).body.items.find((f: { name: string }) => f.name === 'hello');
        const started = await call(`/flows/${hello.id}/run`, { method: 'POST', token, body: '{}' });
        expect(started.status).toBeLessThan(300);
        let status = '';
        for (let i = 0; i < 100 && status !== 'completed'; i++) {
            status = (await call(`/flows/runs/${started.body.runId}`, { token })).body?.status ?? '';
            if (status !== 'completed') await sleep(200);
        }
        expect(status).toBe('completed');
        const history = await call('/events/history?type=flow:run-completed', { token });
        expect(history.body.items.length).toBeGreaterThan(0);
    }, 150_000);
});
