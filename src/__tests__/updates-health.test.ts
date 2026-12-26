/** The Plugin store and the npm registry are in the health list from the start; the update check is the check that makes them ok or failing (contract 37). */
import { describe, expect, it, vi } from 'vitest';
import { CliServiceHealth } from '../health/service-health';
import { UpdateChecker, type UpdateCheckerDeps } from '../../plugins/admin/index';
import { response } from './console-marketplace-test-helpers';

const CORE = '@qodalis/cli-server-node';

function rig(store: () => Promise<unknown>, npmDown = false) {
    const health = new CliServiceHealth();
    health.register('plugin-store', 'Plugin store', 'https://plugins.test');
    health.register('npm-registry', 'npm registry', 'https://registry.test');
    const fetch = vi.fn(async () => {
        if (npmDown) throw new TypeError('fetch failed');
        return response(200, { name: CORE, version: '1.0.0' });
    });
    const checker = new UpdateChecker({
        serverVersion: () => '1.0.0',
        npmRegistry: 'https://registry.test',
        fetch,
        server: { npmRegistry: 'https://registry.test', search: store, installedRecords: () => [] } as never,
        health: () => health,
    } as UpdateCheckerDeps);
    return { health, checker };
}

describe('updates health', () => {
    it('both are unknown until the first check, ok after one that read them', async () => {
        const { health, checker } = rig(async () => ({ items: [], total: 0, page: 1, pageSize: 100 }));
        expect(health.get('plugin-store')?.state).toBe('unknown');
        expect(health.get('npm-registry')?.state).toBe('unknown');
        await checker.check();
        expect(health.get('plugin-store')?.state).toBe('ok');
        expect(health.get('npm-registry')?.state).toBe('ok');
    });

    it('a store that cannot be read fails plugin-store only; the next good check restores it', async () => {
        let down = true;
        const { health, checker } = rig(async () => {
            if (down) throw new Error('the Plugin store is unreachable');
            return { items: [], total: 0, page: 1, pageSize: 100 };
        });
        await checker.check();
        expect(health.get('plugin-store')).toMatchObject({ state: 'failing', lastError: 'the Plugin store is unreachable' });
        expect(health.get('npm-registry')?.state).toBe('ok');
        down = false;
        await checker.check();
        expect(health.get('plugin-store')?.state).toBe('ok');
    });

    it('an unreachable registry fails npm-registry only', async () => {
        const { health, checker } = rig(async () => ({ items: [], total: 0, page: 1, pageSize: 100 }), true);
        await checker.check();
        expect(health.get('npm-registry')).toMatchObject({ state: 'failing' });
        expect(health.get('plugin-store')?.state).toBe('ok');
    });
});

describe('updates health when the admin plugin stops', () => {
    it('the Plugin store and the npm registry leave the list, and a late report does not bring them back', async () => {
        const { start, cleanupMarketplaceHosts } = await import('./console-marketplace-test-helpers');
        const h = await start();
        try {
            expect(h.cli.serviceHealth.get('npm-registry')).toBeDefined();
            h.admin.dispose();
            expect(h.cli.serviceHealth.get('npm-registry')).toBeUndefined();
            expect(h.cli.serviceHealth.get('plugin-store')).toBeUndefined();
            h.cli.serviceHealth.reportFailure('npm-registry', 'late');
            expect(h.cli.serviceHealth.get('npm-registry')).toBeUndefined();
        } finally {
            cleanupMarketplaceHosts();
        }
    });
});
