/** Every route of the filesystem API that changes something writes one audit entry (`fs.*`), without content or tickets. */
import { describe, it, expect } from 'vitest';
import request from 'supertest';
import { InMemoryFileStorageProvider } from '@qodalis/server-plugin-filesystem';
import { createQdServer } from '../create-qd-server';

const FS = '/api/qd/fs';

function setup() {
    const audit: Array<{ event: string; details?: string; username?: string }> = [];
    const provider = new InMemoryFileStorageProvider();
    const cli = createQdServer({ configure: (b) => b.setFileStorageProvider(provider) });
    cli.builder.setConfigAuditStore({ log: async (entry: unknown) => void audit.push(entry as never) } as never);
    const last = () => audit[audit.length - 1];
    return { app: cli.app, provider, audit, last, cli };
}

describe('filesystem audit', () => {
    it('write: fs.write with the path and size, never the content', async () => {
        const s = setup();
        await request(s.app).put(`${FS}/write?path=/a.txt`).set('If-None-Match', '*').set('Content-Type', 'application/json').send({ content: 'SECRET-BODY' }).expect(200);
        expect(s.audit.map((e) => e.event)).toEqual(['fs.write']);
        expect(s.last().details).toBe('/a.txt (11 bytes)');
        expect(JSON.stringify(s.audit)).not.toContain('SECRET-BODY');
        // a refused write (no precondition) is not audited
        await request(s.app).put(`${FS}/write?path=/a.txt`).set('Content-Type', 'application/json').send({ content: 'x' }).expect(428);
        expect(s.audit).toHaveLength(1);
    });

    it('upload (single, multi, folder): fs.upload per call; a fully failed upload writes nothing', async () => {
        const s = setup();
        await s.provider.mkdir('/up', true);
        await request(s.app).post(`${FS}/upload`).field('path', '/one.txt').attach('file', Buffer.from('1'), 'one.txt').expect(200);
        expect(s.last()).toMatchObject({ event: 'fs.upload', details: '/one.txt (1 bytes)' });
        await request(s.app).post(`${FS}/upload`).field('path', '/up').field('conflict', 'fail').attach('file', Buffer.from('a'), 'a.txt').attach('file', Buffer.from('b'), 'b.txt').expect(200);
        expect(s.last().event).toBe('fs.upload');
        expect(s.last().details).toContain('2 of 2 files into /up');
        expect(s.audit).toHaveLength(2);
        // both exist now: with conflict=fail nothing is stored
        await request(s.app).post(`${FS}/upload`).field('path', '/up').field('conflict', 'fail').attach('file', Buffer.from('a'), 'a.txt').expect(409);
        expect(s.audit).toHaveLength(2);
    });

    it('mkdir and rename: fs.mkdir, fs.rename', async () => {
        const s = setup();
        await request(s.app).post(`${FS}/mkdir`).send({ path: '/d' }).expect(200);
        expect(s.last()).toMatchObject({ event: 'fs.mkdir', details: '/d' });
        await s.provider.writeFile('/d/x.txt', 'x');
        await request(s.app).post(`${FS}/rename`).send({ path: '/d/x.txt', name: 'y.txt' }).expect(200);
        expect(s.last()).toMatchObject({ event: 'fs.rename', details: '/d/x.txt -> /d/y.txt' });
        await request(s.app).post(`${FS}/rename`).send({ path: '/d/y.txt', name: 'a/b' }).expect(400);
        expect(s.audit.map((e) => e.event)).toEqual(['fs.mkdir', 'fs.rename']);
    });

    it('move and copy (batch): one entry per call that moved or copied something', async () => {
        const s = setup();
        await s.provider.mkdir('/to', true);
        await s.provider.writeFile('/m1.txt', '1');
        await s.provider.writeFile('/m2.txt', '2');
        await request(s.app).post(`${FS}/copy`).send({ from: ['/m1.txt', '/m2.txt'], to: '/to' }).expect(200);
        expect(s.last()).toMatchObject({ event: 'fs.copy', details: '2 of 2 into /to: /m1.txt, /m2.txt' });
        await request(s.app).post(`${FS}/move`).send({ from: ['/m1.txt', '/nope.txt'], to: '/to', overwrite: true }).expect(200);
        expect(s.last()).toMatchObject({ event: 'fs.move', details: '1 of 2 into /to: /m1.txt' });
        await request(s.app).post(`${FS}/move`).send({ from: ['/nope.txt'], to: '/to' }).expect(404);
        expect(s.audit.map((e) => e.event)).toEqual(['fs.copy', 'fs.move']);
    });

    it('delete (DELETE /rm and POST /rm): fs.delete', async () => {
        const s = setup();
        await s.provider.writeFile('/r1.txt', '1');
        await s.provider.writeFile('/r2.txt', '2');
        await s.provider.writeFile('/r3.txt', '3');
        await request(s.app).delete(`${FS}/rm?path=/r1.txt`).expect(200);
        expect(s.last()).toMatchObject({ event: 'fs.delete', details: '/r1.txt' });
        await request(s.app).post(`${FS}/rm`).send({ paths: ['/r2.txt', '/r3.txt', '/missing'] }).expect(200);
        expect(s.last()).toMatchObject({ event: 'fs.delete', details: '2 of 3: /r2.txt, /r3.txt' });
        await request(s.app).delete(`${FS}/rm?path=/missing`).expect(404);
        expect(s.audit).toHaveLength(2);
    });

    it('reads and tickets write no audit entry', async () => {
        const s = setup();
        await s.provider.writeFile('/a.txt', 'a');
        await request(s.app).get(`${FS}/ls?path=/`).expect(200);
        await request(s.app).get(`${FS}/download?path=/a.txt`).expect(200);
        await request(s.app).post(`${FS}/ticket`).expect(200);
        expect(s.audit).toHaveLength(0);
    });
});
