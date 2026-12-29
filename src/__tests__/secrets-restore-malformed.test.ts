/** A restore file that is not an export, however it is damaged, answers 400 `invalid` with a plain message, never a 500. */
import { afterEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createCliServer } from '../create-cli-server';
import { V1, protect } from './command-test-helpers';

const PASS = 'a-long-passphrase-123';
const closers: Array<() => void> = [];
afterEach(() => {
    for (const c of closers.splice(0).reverse()) c();
});

async function rig() {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qcli-restore-bad-'));
    closers.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const cli = createCliServer({ dataDir } as never);
    const { plugin, tokens } = await protect(cli, { admin: ['secrets:read', 'secrets:write', 'secrets:reveal', 'secrets:admin', 'commands:execute'] });
    closers.push(() => plugin.dispose());
    await cli.serverPlugins.ready();
    closers.push(() => cli.builder.secrets?.stop());
    const post = (url: string, body: object) => request(cli.app).post(`${V1}/secrets${url}`).set({ Authorization: `Bearer ${tokens.admin}` }).send(body);
    return { cli, post };
}

describe('restore with a file that is not an export', () => {
    it('answers 400 with a plain message for every shape, on the preview and on the restore', async () => {
        const shapes: Array<[string, unknown]> = [
            ['plain text', 'this is not a file'],
            ['empty text', ' '],
            ['truncated json', '{"format":1,"kdf":{"name":"pbkdf2-sha256","iterations":600000,"salt":"AAAA"},"iv":"AAAA","da'],
            ['wrong magic', '{"format":9,"kdf":{"name":"pbkdf2-sha256","iterations":600000,"salt":"AAAA"},"iv":"AAAA","data":"AAAA"}'],
            ['json of another shape (array)', '[1,2,3]'],
            ['json of another shape (null)', 'null'],
            ['json of another shape (number)', '42'],
            ['json of another shape (object)', '{"hello":"world"}'],
            ['object file without its parts', { format: 1 }],
            ['object file with parts of the wrong type', { format: 1, kdf: 'x', iv: 5, data: {} }],
            ['object file with a kdf of another kind', { format: 1, kdf: { name: 'scrypt', iterations: 1, salt: 'AAAA' }, iv: 'AAAA', data: 'AAAA' }],
            ['absurd iterations', { format: 1, kdf: { name: 'pbkdf2-sha256', iterations: 1e12, salt: 'AAAA' }, iv: 'AAAA', data: 'AAAA' }],
            ['base64 that is not', { format: 1, kdf: { name: 'pbkdf2-sha256', iterations: 1000, salt: '***' }, iv: '%%%', data: '!!!' }],
            ['an array as the file', [1, 2]],
            ['zero iterations', { format: 1, kdf: { name: 'pbkdf2-sha256', iterations: 0, salt: 'AAAAAAAAAAAAAAAAAAAAAA==' }, iv: 'AAAAAAAAAAAAAAAA', data: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' }],
            ['negative iterations', { format: 1, kdf: { name: 'pbkdf2-sha256', iterations: -5, salt: 'AAAAAAAAAAAAAAAAAAAAAA==', }, iv: 'AAAAAAAAAAAAAAAA', data: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' }],
            ['fractional iterations', { format: 1, kdf: { name: 'pbkdf2-sha256', iterations: 1.5, salt: 'AAAAAAAAAAAAAAAAAAAAAA==' }, iv: 'AAAAAAAAAAAAAAAA', data: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' }],
            ['text iterations', { format: 1, kdf: { name: 'pbkdf2-sha256', iterations: 'many', salt: 'AAAAAAAAAAAAAAAAAAAAAA==' }, iv: 'AAAAAAAAAAAAAAAA', data: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' }],
            ['empty parts', { format: 1, kdf: { name: 'pbkdf2-sha256', iterations: 1000, salt: '' }, iv: '', data: '' }],
            ['a data part shorter than the tag', { format: 1, kdf: { name: 'pbkdf2-sha256', iterations: 1000, salt: 'AAAAAAAAAAAAAAAAAAAAAA==' }, iv: 'AAAAAAAAAAAAAAAA', data: 'AAAA' }],
            ['a short iv', { format: 1, kdf: { name: 'pbkdf2-sha256', iterations: 1000, salt: 'AAAAAAAAAAAAAAAAAAAAAA==' }, iv: 'AA', data: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' }],
            ['a number as the file', 42],
            ['true as the file', true],
            ['truncated seal text', JSON.stringify({ format: 1, kdf: { name: 'pbkdf2-sha256', iterations: 600000, salt: 'AAAAAAAAAAAAAAAAAAAAAA==' }, iv: 'AAAAAAAAAAAAAAAA', data: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' }).slice(0, 60)],
        ];
        for (const [what, file] of shapes) {
            // the tries at opening a file are limited per person: one server for each shape
            const { post } = await rig();
            for (const url of ['/restore/preview', '/restore']) {
                const res = await post(url, { file, passphrase: PASS });
                expect([what, url, res.status, res.body.code]).toEqual([what, url, 400, expect.stringMatching(/^(invalid|invalid_export_file)$/)]);
                expect(typeof res.body.error).toBe('string');
                expect(res.body.error).not.toMatch(/undefined|TypeError|SyntaxError|at /);
            }
        }
    });

    it('a well-sealed file whose plain text is not an export is a 400 too', async () => {
        const { sealExportFile } = await import('../secrets/secret-transfer');
        for (const plain of ['not json', '[]', '{"format":2,"items":[]}', '{"format":1}', '{"format":1,"items":"x"}']) {
            const file = await sealExportFile(plain, PASS);
            const { post } = await rig();
            for (const url of ['/restore/preview', '/restore']) {
                const res = await post(url, { file, passphrase: PASS });
                expect([plain, url, res.status]).toEqual([plain, url, 400]);
            }
        }
    });

    it('records of a well-sealed file that are not secrets are rows that cannot be written (or 400), never a 500', async () => {
        const { sealExportFile } = await import('../secrets/secret-transfer');
        const items: unknown[] = [
            { name: 'ok', fields: 5 },
            { name: 'ok', fields: [1] },
            { name: 'ok', fields: { value: 5 } },
            { name: 'ok', fields: null },
            { name: 'ok', type: 'nonsense', fields: { value: 'some-value-123' } },
            { name: 'ok', type: 5, fields: { value: 'some-value-123' } },
            { name: 'ok', environment: 5, fields: { value: 'some-value-123' } },
            { name: 'ok', environment: {}, fields: { value: 'some-value-123' } },
            { name: 'ok', environment: 'Not Valid', fields: { value: 'some-value-123' } },
            { name: '../x', fields: { value: 'some-value-123' } },
            { name: 'a@b', fields: { value: 'some-value-123' } },
            { name: 'x'.repeat(300), fields: { value: 'some-value-123' } },
            { name: 'ok', description: 5, fields: { value: 'some-value-123' } },
            { name: 'ok', owner: [], fields: { value: 'some-value-123' } },
            { name: 'ok', expiresAt: 'tomorrow-ish', fields: { value: 'some-value-123' } },
            { name: 'ok', expiresAt: 5, fields: { value: 'some-value-123' } },
            { name: 'ok', rotateEveryDays: 'weekly', fields: { value: 'some-value-123' } },
            { name: 'ok', onExpiry: 'explode', fields: { value: 'some-value-123' } },
            { name: 'ok', type: 'login', fields: { username: 5, password: {} } },
            { name: 'ok', type: 'keyvalue', fields: { '': 'x' } },
            { name: 'ok', type: 'text', fields: { value: 'x'.repeat(2_000_000) } },
        ];
        for (const item of items) {
            const file = await sealExportFile(JSON.stringify({ format: 1, items: [item] }), PASS);
            const { post } = await rig();
            for (const url of ['/restore/preview', '/restore']) {
                const res = await post(url, { file, passphrase: PASS });
                expect([JSON.stringify(item).slice(0, 80), url, res.status < 500]).toEqual([JSON.stringify(item).slice(0, 80), url, true]);
            }
        }
    });
});
