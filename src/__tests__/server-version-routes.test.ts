/**
 * The version routes report the server's package version, not a constant that was never updated.
 */
import { describe, expect, it } from 'vitest';
import request from 'supertest';
import { createCliServer } from '../create-cli-server';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const PACKAGE_VERSION: string = require('../../package.json').version;

describe('server version routes', () => {
    it('/version, /capabilities and /versions carry the package version', async () => {
        const { app } = createCliServer({});
        expect((await request(app).get('/api/v1/qcli/version')).body.version).toBe(PACKAGE_VERSION);
        expect((await request(app).get('/api/v1/qcli/capabilities')).body.version).toBe(PACKAGE_VERSION);
        const versions = (await request(app).get('/api/qcli/versions')).body;
        expect(versions.serverVersion).toBe(PACKAGE_VERSION);
        expect(versions.preferredVersion).toBe(1);
    });
});
