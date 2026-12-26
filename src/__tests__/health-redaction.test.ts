/** Health descriptions and `lastError` texts never show a URL's credentials (user info, query tokens, fragments): only scheme, host, port and path. */
import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { redactUrl, redactUrlsInText } from '@qodalis/cli-server-abstractions';
import { CliServiceHealth } from '../health/service-health';
import { UpdateChecker, type UpdateCheckerDeps } from '../../plugins/admin/index';
import { parseEndpoint } from '../../plugins/docker/engine';
import { rmSync } from 'fs';
import { createCliServer } from '../create-cli-server';
import { CliAdminBuilder } from '../../plugins/admin/index';
import { response, tempDir } from './console-marketplace-test-helpers';

const vectors = JSON.parse(readFileSync(join(__dirname, 'fixtures', '2026-12-26-health-redaction-vectors.json'), 'utf8')) as Array<{ name: string; input: string; shown: string }>;

describe('redactUrl: the vectors shared with the Python and .NET servers', () => {
    for (const v of vectors) it(`${v.name}: ${JSON.stringify(v.input)} shows ${JSON.stringify(v.shown)}`, () => expect(redactUrl(v.input)).toBe(v.shown));
    it('a value that is not a string is "configured"', () => {
        expect(redactUrl(undefined)).toBe('configured');
        expect(redactUrl(null)).toBe('configured');
    });
});

describe('redactUrlsInText', () => {
    it('redacts every URL in an error message and leaves the rest', () => {
        expect(redactUrlsInText('connect to https://u:p@host:8080/x?token=abc failed: ECONNREFUSED, then redis://:pw@cache:6379/0')).toBe(
            'connect to https://host:8080/x failed: ECONNREFUSED, then redis://cache:6379/0',
        );
        expect(redactUrlsInText('plain message')).toBe('plain message');
    });
});

const SECRET_URL = 'https://user:hunter2@plugins.test/api?token=s3cr3t';
const leaks = (text: string | null | undefined) => /hunter2|s3cr3t|user:/.test(text ?? '');

describe('the descriptions the plugins build from a configured target', () => {
    it('a Docker host shows scheme, host and port only, and its parse errors reach the list without credentials', () => {
        expect(parseEndpoint({ endpoint: 'tcp://user:hunter2@docker.internal:2375?token=s3cr3t' } as never).display).toBe('tcp://docker.internal:2375');
        expect(parseEndpoint({ endpoint: 'https://user:hunter2@[::1]:2376/x?token=s3cr3t' } as never).display).toBe('https://[::1]:2376');
        expect(parseEndpoint({ endpoint: 'unix:///var/run/docker.sock' } as never).display).toBe('unix:///var/run/docker.sock');
        let message = '';
        try {
            parseEndpoint({ endpoint: 'ssh://user:hunter2@host?token=s3cr3t' } as never);
        } catch (e) {
            message = (e as Error).message;
        }
        const health = new CliServiceHealth();
        health.reportFailure('docker:x', new Error(`${message} (was https://user:hunter2@host/?token=s3cr3t)`));
        expect(leaks(health.get('docker:x')?.lastError)).toBe(false);
    });
});

describe('the health list', () => {
    it('shows no credentials in a description or a lastError, whoever registered or reported them', () => {
        const health = new CliServiceHealth();
        health.register('x', 'X', `reads ${SECRET_URL}`);
        health.reportFailure('x', new Error(`GET ${SECRET_URL} failed with 500`));
        const entry = health.get('x')!;
        expect(leaks(entry.description)).toBe(false);
        expect(leaks(entry.lastError)).toBe(false);
        expect(entry.lastError).toContain('https://plugins.test/api');
    });

    it('the admin plugin lists the Plugin store and the npm registry without the credentials of the configured URLs', () => {
        const cli = createCliServer({ allowAnonymousAdmin: true });
        const dir = tempDir();
        const admin = new CliAdminBuilder()
            .setCredentials('admin', 'pass')
            .setJwtSecret('redaction-test')
            .setMarketplace({ url: SECRET_URL, dir, fetch: (async () => response(200, {})) as never })
            .build({ registry: cli.registry, eventSocketManager: cli.eventSocketManager, builder: cli.builder, executor: cli.executor, broadcastFn: () => {} });
        admin.logBuffer.restoreConsole();
        admin.statusSampler.stop();
        try {
            cli.mountPlugin(admin);
            const store = cli.serviceHealth.get('plugin-store');
            expect(store?.description).toBe('https://plugins.test/api');
            expect(leaks(cli.serviceHealth.get('npm-registry')?.description)).toBe(false);
        } finally {
            admin.dispose();
            cli.eventSocketManager.dispose();
            cli.logSocketManager.dispose();
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it('an update check that fails on a URL with credentials reports an error without them', async () => {
        const health = new CliServiceHealth();
        health.register('npm-registry', 'npm registry', 'https://registry.test');
        const checker = new UpdateChecker({
            serverVersion: () => '1.0.0',
            npmRegistry: 'https://user:hunter2@registry.test/?token=s3cr3t',
            fetch: vi.fn(async () => {
                throw new TypeError(`fetch failed for https://user:hunter2@registry.test/@qodalis%2fcli-server-node?token=s3cr3t`);
            }),
            server: { npmRegistry: 'https://registry.test', search: async () => ({ items: [], total: 0, page: 1, pageSize: 100 }), installedRecords: () => [] } as never,
            health: () => health,
        } as UpdateCheckerDeps);
        await checker.check();
        const entry = health.get('npm-registry')!;
        expect(entry.state).toBe('failing');
        expect(leaks(entry.lastError)).toBe(false);
    });
});
