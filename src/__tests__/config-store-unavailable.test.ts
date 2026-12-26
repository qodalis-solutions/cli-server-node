/**
 * Contract 40: settings routes answer 503 `{ error, code: 'store_unavailable' }` (not 500) while the settings store cannot be reached, the `config`
 * health entry fails and turns ok again by itself once the store answers a ping (every 5 seconds).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { CliStoredConfigProvider, isCliConfigError, CliConfigStoreUnavailableError } from '@qodalis/cli-server-abstractions';
import { CliRedisConfigStore } from '@qodalis/cli-server-plugin-config-redis';
import { createCliServer } from '../create-cli-server';
import { CliAdminBuilder } from '../../plugins/admin';

const V1 = '/api/v1/qcli';
afterEach(() => vi.useRealTimers());

/** An ioredis stand-in: answers while `down` is false, fails after a short delay with `Command timed out` while true. */
class Client {
    down = false;
    private async answer<T>(ok: T): Promise<T> {
        if (!this.down) return ok;
        await new Promise((r) => setTimeout(r, 5));
        throw new Error('Command timed out');
    }
    hgetall = () => this.answer<Record<string, string>>({});
    eval = () => this.answer<unknown>([1, 1]);
    ping = () => this.answer<unknown>('PONG');
}

async function rig() {
    const client = new Client();
    const store = new CliRedisConfigStore({ client: client as never });
    const cli = createCliServer({
        config: { store },
        configure: (b) =>
            b.addConfigProvider(new CliStoredConfigProvider({ id: 'billing', title: 'Billing', sections: [{ id: 'invoices', settings: [{ key: 'dueDays', type: 'number', default: 30 }] }] })),
    });
    const admin = new CliAdminBuilder()
        .setCredentials('admin', 'adminpass')
        .setJwtSecret('jwt-secret-for-tests')
        .build({ registry: cli.registry, eventSocketManager: cli.eventSocketManager, builder: cli.builder, broadcastFn: () => {} });
    admin.logBuffer.restoreConsole();
    cli.mountPlugin(admin);
    await cli.startEvents();
    const token = (await request(cli.app).post(`${V1}/auth/login`).send({ username: 'admin', password: 'adminpass' })).body.token as string;
    const finish = async () => {
        await cli.eventBus.stop();
        await cli.cache.stop();
        cli.builder.stopConfigRecovery();
        admin.dispose();
    };
    return { client, store, cli, token, finish };
}

describe('the settings routes while the store cannot be reached (contract 40)', () => {
    it('PATCH and GET answer 503 store_unavailable with the error shape, and a request that does not need the store still works', async () => {
        const { client, cli, token, finish } = await rig();
        try {
            expect(cli.serviceHealth.get('config')?.state).toBe('ok');
            client.down = true;
            const patch = await request(cli.app).patch(`${V1}/config/billing/invoices`).set({ Authorization: `Bearer ${token}` }).send({ changes: { dueDays: 10 } });
            expect(patch.status).toBe(503);
            expect(patch.body).toEqual({ error: expect.stringMatching(/settings store \(Redis\) cannot be reached/), code: 'store_unavailable' });
            // Fails at once the second time (the store's fail-fast window)
            const again = await request(cli.app).patch(`${V1}/config/billing/invoices`).set({ Authorization: `Bearer ${token}` }).send({ changes: { dueDays: 11 } });
            expect(again.status).toBe(503);
            expect(cli.serviceHealth.get('config')?.state).toBe('failing');
            await request(cli.app).get(`${V1}/config`).set({ Authorization: `Bearer ${token}` }).expect(200);
        } finally {
            await finish();
        }
    });

    it('the config entry is ok again 5 seconds after the store answers a ping, without a request', async () => {
        const { client, cli, token, finish } = await rig();
        try {
            client.down = true;
            await request(cli.app).patch(`${V1}/config/billing/invoices`).set({ Authorization: `Bearer ${token}` }).send({ changes: { dueDays: 10 } }).expect(503);
            expect(cli.serviceHealth.get('config')?.state).toBe('failing');
            vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
            // The timer was made with the real clock: start the recovery again under the fake one
            cli.builder.stopConfigRecovery();
            cli.builder.configStoreFailing('still down');
            await vi.advanceTimersByTimeAsync(5100);
            expect(cli.serviceHealth.get('config')?.state).toBe('failing');
            client.down = false;
            await vi.advanceTimersByTimeAsync(5100);
            expect(cli.serviceHealth.get('config')?.state).toBe('ok');
            expect(vi.getTimerCount()).toBe(0);
        } finally {
            await finish();
        }
    });
});

describe('the store unavailable error', () => {
    it('is a config error with status 503 and the code in its JSON', () => {
        const err = new CliConfigStoreUnavailableError('down');
        expect(isCliConfigError(err)).toBe(true);
        expect(err.status).toBe(503);
        expect(err.toJSON()).toEqual({ error: 'down', code: 'store_unavailable' });
    });
});
