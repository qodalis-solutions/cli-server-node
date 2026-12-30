/** An unexpected error under /api answers JSON with no detail (sync throw and async rejection alike); the detail goes to the log once; pages outside /api keep the server's 500 page. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { createQdServer } from '../create-qd-server';

const SECRET = 'database password is hunter2';
const disposables: Array<() => void> = [];
afterEach(() => {
    vi.restoreAllMocks();
    for (const dispose of disposables.splice(0)) dispose();
});

function setup() {
    const cli = createQdServer({});
    disposables.push(() => {
        cli.eventSocketManager.dispose();
        cli.logSocketManager.dispose();
    });
    cli.app.get('/api/test/sync', () => {
        throw new Error(SECRET);
    });
    cli.app.get('/api/test/async', async () => {
        await Promise.resolve();
        throw new Error(SECRET);
    });
    cli.app.use('/api/test/mw', async () => {
        throw new Error(SECRET);
    });
    cli.app.get('/api/test/bad-request', (_req, _res, next) => next(Object.assign(new Error('nope'), { status: 400 })));
    cli.app.get('/boom', async () => {
        throw new Error(SECRET);
    });
    return cli;
}

describe('an unexpected error under /api', () => {
    it.each(['/api/test/sync', '/api/test/async', '/api/test/mw'])('%s answers JSON with no message and no stack, and the detail is logged once', async (path) => {
        const cli = setup();
        const log = vi.spyOn(console, 'error').mockImplementation(() => {});
        const res = await request(cli.app).get(path).set('Accept', 'text/html,application/json');
        expect(res.status).toBe(500);
        expect(res.headers['content-type']).toMatch(/application\/json/);
        expect(res.body).toEqual({ error: 'Internal server error', code: 'internal' });
        expect(res.text).not.toMatch(/hunter2|at .*\(|<pre>/);
        const lines = log.mock.calls.map((c) => c.map(String).join(' ')).filter((l) => l.includes(SECRET));
        expect(lines).toHaveLength(1);
        expect(lines[0]).toContain('request failed');
        expect(lines[0]).toContain('Error: ' + SECRET); // the detail, with the stack
    });

    it('an error that carries a 4xx status keeps its own answer', async () => {
        const cli = setup();
        vi.spyOn(console, 'error').mockImplementation(() => {});
        const res = await request(cli.app).get('/api/test/bad-request');
        expect(res.status).toBe(400);
    });

    it('a rejected promise outside /api (a browser) gets the server\'s 500 page, never the detail', async () => {
        const cli = setup();
        const log = vi.spyOn(console, 'error').mockImplementation(() => {});
        const res = await request(cli.app).get('/boom').set('Accept', 'text/html,application/xhtml+xml');
        expect(res.status).toBe(500);
        expect(res.text).toContain('Something went wrong');
        expect(res.text).not.toContain('hunter2');
        expect(log.mock.calls.map((c) => c.map(String).join(' ')).filter((l) => l.includes(SECRET))).toHaveLength(1);
    });
});

describe('an unknown path under /api', () => {
    it.each(['get', 'post', 'put', 'patch', 'delete'] as const)('%s answers 404 JSON, not the HTML page', async (method) => {
        const cli = setup();
        const res = await request(cli.app)[method]('/api/v1/qd/nope').set('Accept', 'text/html');
        expect(res.status).toBe(404);
        expect(res.headers['content-type']).toMatch(/json/);
        expect(res.body).toEqual({ error: 'Not found', code: 'not_found' });
    });
    it('a path outside /api keeps the HTML page', async () => {
        const cli = setup();
        const res = await request(cli.app).get('/nope').set('Accept', 'text/html');
        expect(res.status).toBe(404);
        expect(res.headers['content-type']).toMatch(/html/);
    });
});
