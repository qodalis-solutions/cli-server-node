/** `server.mounts`: the first segments the server answers itself, for plugins that serve the root of a host. */
import { describe, expect, it } from 'vitest';
import { Router } from 'express';
import { createQdServer } from '../create-qd-server';

describe('server.mounts segments', () => {
    it('lists the Console prefix of a mounted admin plugin even when the CLI routes are off, and skips a first segment that is a parameter or a wildcard', () => {
        const cli = createQdServer({ qdRoutes: false } as never);
        cli.mountPlugin({ prefix: '/api/v1/qd/zed', router: Router(), consolePrefix: '/qdx/admin', consoleRouter: Router() } as never);
        cli.mountPlugin({ prefix: '/:tenant/zed', router: Router() } as never);
        cli.mountPlugin({ prefix: '/*/wild', router: Router() } as never);
        const segments = (cli.builder.pluginServices.get('server.mounts') as { segments(): string[] }).segments();
        expect(segments).toContain('qdx');
        expect(segments).toContain('api');
        expect(segments.some((s) => s.startsWith(':') || s.includes('*'))).toBe(false);
    });
});
