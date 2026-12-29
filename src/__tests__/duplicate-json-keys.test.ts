/** A JSON body with a key given twice is refused with 400 `invalid` on the write routes of the vault, the connections and the data explorer sources. */
import { afterEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createCliServer } from '../create-cli-server';
import { findDuplicateKey } from '../utils/duplicate-keys';
import { V1, protect } from './command-test-helpers';

const closers: Array<() => void> = [];
afterEach(() => {
    for (const c of closers.splice(0).reverse()) c();
});

async function rig() {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qcli-dupkeys-'));
    const cli = createCliServer({ dataDir } as never);
    const { plugin, tokens } = await protect(cli, { admin: ['secrets:read', 'secrets:write', 'secrets:reveal', 'secrets:admin', 'connections:read', 'connections:write', 'data:admin', 'commands:execute'] });
    closers.push(() => plugin.dispose());
    await cli.serverPlugins.ready();
    closers.push(() => {
        cli.builder.connections?.stop();
        cli.builder.secrets?.stop();
        fs.rmSync(dataDir, { recursive: true, force: true });
    });
    const raw = (method: 'post' | 'put', url: string, body: string) => request(cli.app)[method](url).set('Authorization', `Bearer ${tokens.admin}`).set('Content-Type', 'application/json').send(body);
    return { cli, raw };
}

describe('findDuplicateKey', () => {
    it('sees the top level and one level of settings / fields', () => {
        expect(findDuplicateKey('{"value":"a","value":"b"}')).toBe('value');
        expect(findDuplicateKey('{"settings":{"host":"a","host":"b"}}')).toBe('settings.host');
        expect(findDuplicateKey('{"fields":{"a":1,"a":2}}')).toBe('fields.a');
        expect(findDuplicateKey('{"value":"a","other":{"x":1,"x":2}}')).toBeUndefined();
        expect(findDuplicateKey('{"settings":{"a":{"b":1,"b":2}}}')).toBeUndefined();
        expect(findDuplicateKey('{"v":"a\\"v","\\u0076":"b"}')).toBe('v');
        expect(findDuplicateKey('{"a":[{"x":1,"x":2}],"b":null,"c":1.5e3,"d":true}')).toBeUndefined();
        expect(findDuplicateKey('not json')).toBeUndefined();
        expect(findDuplicateKey('[{"a":1,"a":2}]')).toBeUndefined();
    });
});

describe('a body with a key given twice', () => {
    it('is refused on a secret PUT and nothing is stored', async () => {
        const { cli, raw } = await rig();
        const res = await raw('put', `${V1}/secrets/dup-one`, '{"value":"some-value-123","value":"other-value-456"}');
        expect(res.status).toBe(400);
        expect(res.body).toEqual({ error: 'the key value is given twice', code: 'invalid', fields: { value: 'given twice' } });
        expect(cli.builder.secrets!.describeSync('dup-one')).toBeUndefined();
        // the same body without the duplicate works
        await raw('put', `${V1}/secrets/dup-one`, '{"value":"some-value-123"}').expect(201);
    });

    it('is refused on a connection POST', async () => {
        const { raw } = await rig();
        const res = await raw('post', `${V1}/connections`, '{"name":"a","type":"postgres","name":"b"}');
        expect(res.status).toBe(400);
        expect(res.body).toEqual({ error: 'the key name is given twice', code: 'invalid', fields: { name: 'given twice' } });
    });

    it('is refused on a mount POST, also one level down in settings', async () => {
        const { raw } = await rig();
        const top = await raw('post', `${V1}/secrets/-/mounts`, '{"id":"m","id":"n","path":"p/v","backend":"fake","settings":{}}');
        expect(top.status).toBe(400);
        expect(top.body).toEqual({ error: 'the key id is given twice', code: 'invalid', fields: { id: 'given twice' } });
        const nested = await raw('post', `${V1}/secrets/-/mounts`, '{"id":"m","path":"p/v","backend":"fake","settings":{"address":"a","address":"b"}}');
        expect(nested.status).toBe(400);
        expect(nested.body).toEqual({ error: 'the key settings.address is given twice', code: 'invalid', fields: { 'settings.address': 'given twice' } });
    });

    it('is refused on a data explorer source POST', async () => {
        const { raw } = await rig();
        const res = await raw('post', '/api/qcli/data-explorer/admin/sources', '{"name":"s","name":"t","type":"x"}');
        expect(res.status).toBe(400);
        expect(res.body.code).toBe('invalid');
        expect(res.body.fields).toEqual({ name: 'given twice' });
    });

    it('is no problem outside these routes (the same body parses as before)', async () => {
        const { raw } = await rig();
        const res = await raw('post', `${V1}/execute`, '{"command":"echo a","command":"echo b"}');
        expect(res.body.code).not.toBe('invalid');
    });
});
