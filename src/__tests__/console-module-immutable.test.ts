/** A Console module file is `immutable` only when `?v=` is the hash of the file this copy serves (contract 20.3). */
import { afterEach, describe, expect, it } from 'vitest';
import express from 'express';
import request from 'supertest';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { consoleModulePage } from '@qodalis/cli-server-abstractions';

const dirs: string[] = [];
afterEach(() => void dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));

describe('console module static files', () => {
    it('v equal to the current hash: immutable; another v, none, or another file: no-cache', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'qcli-module-'));
        dirs.push(dir);
        writeFileSync(join(dir, 'extension.js'), 'console.log(1)');
        writeFileSync(join(dir, 'extension.css'), 'a{}');
        writeFileSync(join(dir, 'other.js'), 'x');
        const page = consoleModulePage(dir, { id: 'demo', title: 'Demo' } as never);
        const app = express();
        app.use(page.prefix, page.handler as never);
        const v = new URL(page.extension.entry, 'http://x').searchParams.get('v')!;
        const cssV = new URL(page.extension.styles![0], 'http://x').searchParams.get('v')!;
        const control = async (path: string) => (await request(app).get(`${page.prefix}${path}`)).headers['cache-control'];
        expect(await control(`/extension.js?v=${v}`)).toBe('public, max-age=31536000, immutable');
        expect(await control(`/extension.css?v=${cssV}`)).toBe('public, max-age=31536000, immutable');
        expect(await control('/extension.js?v=somethingelse')).toBe('no-cache');
        expect(await control(`/extension.css?v=${v}`)).toBe('no-cache');
        expect(await control('/extension.js')).toBe('no-cache');
        expect(await control(`/other.js?v=${v}`)).toBe('no-cache');
    });
});
