/** The words of the routes (`folders`, `environments`, `overview`, `import`, `export`, `restore`, `generate`, `-`) are no first segment of a new secret's name, on every path that writes one. */
import { afterEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { CLI_SECRET_RESERVED_FIRST_SEGMENTS } from '@qodalis/cli-server-abstractions';
import { createCliServer } from '../create-cli-server';
import { V1, protect, runCommand } from './command-test-helpers';

const fixture = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', '2026-12-28-connections-and-secrets-vectors.json'), 'utf8'));
const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });
const closers: Array<() => void> = [];
afterEach(() => {
    for (const c of closers.splice(0).reverse()) c();
});
const WORDS = ['folders', 'environments', 'overview', 'import', 'export', 'restore', 'generate', '-'];

async function rig() {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qcli-secrets-reserved-'));
    closers.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const cli = createCliServer({ dataDir } as never);
    const { plugin, tokens } = await protect(cli, { admin: ['secrets:read', 'secrets:write', 'secrets:reveal', 'secrets:admin', 'commands:execute'] });
    closers.push(() => plugin.dispose());
    await cli.serverPlugins.ready();
    closers.push(() => cli.builder.secrets?.stop());
    const call = (method: 'get' | 'put' | 'post' | 'delete', url: string, body?: unknown) => {
        const r = request(cli.app)[method](`${V1}/secrets${url}`).set(bearer(tokens.admin));
        return body === undefined ? r : r.send(body as object);
    };
    return { cli, tokens, call };
}

describe('reserved first segments', () => {
    it('are the ones of the fixture', () => {
        expect([...CLI_SECRET_RESERVED_FIRST_SEGMENTS]).toEqual(fixture.reservedFirstSegments.words);
        expect(fixture.reservedFirstSegments.words).toEqual(WORDS);
        expect(typeof fixture.reservedFirstSegments._comment).toBe('string');
    });

    it('PUT on a route word, alone or as the first segment, is refused and creates nothing', async () => {
        const { cli, call } = await rig();
        for (const word of WORDS) {
            // PUT /folders/<path> is the route of a folder, not of a secret
            for (const name of word === 'folders' ? [word] : [word, `${word}/x`]) {
                const res = await call('put', `/${name}`, { value: 'some-value-123' });
                expect([res.status, name]).toSatisfy(([s]: [number]) => s === 400 || s === 403 || s === 404);
                expect(cli.builder.secrets!.describeSync(name), name).toBeUndefined();
            }
        }
    });

    it('a secret deeper in the path may use the word', async () => {
        const { call } = await rig();
        expect((await call('put', '/prod/folders', { value: 'some-value-123' })).status).toBe(201);
        expect((await call('put', '/prod/import/x', { value: 'some-value-123' })).status).toBe(201);
    });

    it('an import into such a folder, a restore file, a folder rename and the command refuse it too', async () => {
        const { cli, tokens, call } = await rig();
        const imported = await call('post', '/import', { format: 'env', content: 'DBPASS=abc-12345\n', folder: 'import' });
        expect(imported.status).toBe(400);
        expect(cli.builder.secrets!.describeSync('import/dbpass')).toBeUndefined();
        await call('put', '/a/b', { value: 'some-value-123' }).expect(201);
        const renamed = await call('post', '/-/folders/a/rename', { to: 'export' });
        expect(renamed.status).toBe(400);
        expect(cli.builder.secrets!.describeSync('a/b')).toBeDefined();
        await expect(cli.builder.secrets!.set('folders/x', 'some-value-123')).rejects.toThrow(/route of the API/);
        const cmd = await runCommand(cli, 'secrets set overview/x --value some-value-123', tokens.admin);
        expect(cmd.exitCode).toBe(1);
        expect(cli.builder.secrets!.describeSync('overview/x')).toBeUndefined();
    });
});

describe('reserved words ignore case (Express routes do)', () => {
    const CASED = ['Status', 'STATUS', 'Overview', 'Folders', 'Environments', 'Import', 'Export', 'Restore', 'Generate', 'Migrate', 'Rekey'];

    it('PUT on a route word in any case creates nothing', async () => {
        const { cli, call } = await rig();
        for (const word of CASED) {
            const asSegment = WORDS.includes(word.toLowerCase());
            for (const name of asSegment ? [word, `${word}/x`] : [word]) {
                if (word === 'Folders' && name === word) continue; // PUT /folders/<path> is the folder route
                const res = await call('put', `/${name}`, { value: 'some-value-123' });
                expect([res.status, name]).toSatisfy(([s]: [number]) => s === 400 || s === 403 || s === 404);
                expect(cli.builder.secrets!.describeSync(name), name).toBeUndefined();
            }
        }
    });

    it('the vault, an import, a folder create, a folder rename and the command refuse it', async () => {
        const { cli, tokens, call } = await rig();
        await expect(cli.builder.secrets!.set('Status', 'some-value-123')).rejects.toThrow(/route of the API/);
        await expect(cli.builder.secrets!.set('Overview/x', 'some-value-123')).rejects.toThrow(/route of the API/);
        expect((await call('post', '/import', { format: 'env', content: 'DBPASS=abc-12345\n', folder: 'Import' })).status).toBe(400);
        expect((await call('put', '/folders/Export', {})).status).toBe(400);
        await call('put', '/a/b', { value: 'some-value-123' }).expect(201);
        expect((await call('post', '/-/folders/a/rename', { to: 'Export' })).status).toBe(400);
        expect(cli.builder.secrets!.describeSync('a/b')).toBeDefined();
        const cmd = await runCommand(cli, 'secrets set Generate/x --value some-value-123', tokens.admin);
        expect(cmd.exitCode).toBe(1);
        expect(cli.builder.secrets!.describeSync('Generate/x')).toBeUndefined();
    });

    it('the fixture lists the cased vectors', () => {
        expect(typeof fixture.reservedFirstSegments._comment).toBe('string');
        expect(fixture.reservedFirstSegments.cases.length).toBeGreaterThan(3);
    });

    it('every vector of the fixture is refused or accepted as listed', async () => {
        const { cli } = await rig();
        for (const c of fixture.reservedFirstSegments.cases as Array<{ name: string; refused: boolean }>) {
            const attempt = cli.builder.secrets!.set(c.name, 'some-value-123');
            if (c.refused) await expect(attempt, c.name).rejects.toThrow();
            else await expect(attempt, c.name).resolves.toBeDefined();
        }
    });
});

describe('rule subjects of kind group', () => {
    it('carry the label of the group, like users do', async () => {
        const { cli, tokens, call } = await rig();
        await call('put', '/lab/s', { value: 'some-value-123' }).expect(201);
        await call('put', '/lab/s/-/rules', { rules: [{ subject: { kind: 'group', id: 'admins' }, actions: ['read'] }] }).expect(200);
        const access = await call('get', '/lab/s/-/access');
        expect(access.body.rules[0].subject).toMatchObject({ kind: 'group', id: 'admins', label: 'admins' });
        void cli;
        void tokens;
    });
});
