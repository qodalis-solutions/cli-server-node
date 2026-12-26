/** An entry does not outlive what it describes (contract 38): reports after `unregister` are ignored until `register`. */
import { describe, expect, it } from 'vitest';
import { registerPluginHealth } from '@qodalis/cli-server-abstractions';
import { CliServiceHealth } from '../health/service-health';

describe('CliServiceHealth: unregistered ids', () => {
    it('a late report after unregister is ignored until the id is registered again', () => {
        const health = new CliServiceHealth();
        health.register('docker:x', 'Docker: x');
        health.reportOk('docker:x');
        health.unregister('docker:x');
        health.reportFailure('docker:x', 'late');
        health.reportOk('docker:x');
        expect(health.get('docker:x')).toBeUndefined();
        health.register('docker:x', 'Docker: x');
        expect(health.get('docker:x')?.state).toBe('unknown');
        health.reportFailure('docker:x', 'now');
        expect(health.get('docker:x')?.state).toBe('failing');
    });

    it('an id that was never registered is created by its first report (callers that only report keep working)', () => {
        const health = new CliServiceHealth();
        health.reportFailure('only-reports', 'down');
        expect(health.get('only-reports')).toMatchObject({ name: 'only-reports', state: 'failing' });
        health.reportOk('also-new');
        expect(health.get('also-new')?.state).toBe('ok');
    });

    it('a handle that was unregistered stays quiet even when a newer handle registered the same id', () => {
        const health = new CliServiceHealth();
        const services = { get: <T>() => health as unknown as T };
        const old = registerPluginHealth(services, 'weather', 'Weather');
        old.unregister();
        const fresh = registerPluginHealth(services, 'weather', 'Weather');
        old.failing('stale request');
        expect(health.get('weather')?.state).toBe('unknown');
        fresh.ok();
        expect(health.get('weather')?.state).toBe('ok');
    });
});
