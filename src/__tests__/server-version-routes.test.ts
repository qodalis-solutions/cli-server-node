/**
 * The version routes report the server's package version, not a constant that was never updated.
 */
import { describe, expect, it } from 'vitest';
import request from 'supertest';
import { createQdServer } from '../create-qd-server';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const PACKAGE_VERSION: string = require('../../package.json').version;

describe('server version routes', () => {
    it('/version, /capabilities and /versions carry the package version', async () => {
        const { app } = createQdServer({});
        expect((await request(app).get('/api/v1/qd/version')).body.version).toBe(PACKAGE_VERSION);
        expect((await request(app).get('/api/v1/qd/capabilities')).body.version).toBe(PACKAGE_VERSION);
        const versions = (await request(app).get('/api/qd/versions')).body;
        expect(versions.serverVersion).toBe(PACKAGE_VERSION);
        expect(versions.preferredVersion).toBe(1);
    });
});
