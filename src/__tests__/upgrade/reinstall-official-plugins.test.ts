import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { officialPackageRename, reinstallOfficialPlugins, type PluginInstaller } from '../../upgrade/qd-upgrade';

const dirs: string[] = [];
afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const quiet = { log: () => undefined, warn: () => undefined };

/** A data folder of 3.0.0 with two installed plugins: an official one and one of another publisher built for the old names. */
function dataDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'qd-reinstall-'));
    dirs.push(dir);
    const plugins = join(dir, 'server-plugins');
    mkdirSync(join(plugins, 'node_modules', '@acme', 'server-plugin-hello'), { recursive: true });
    writeFileSync(join(plugins, 'node_modules', '@acme', 'server-plugin-hello', 'package.json'), JSON.stringify({ name: '@acme/server-plugin-hello', version: '1.0.0', dependencies: { '@qodalis/cli-server-abstractions': '^3.0.0' } }));
    const base = { installedAt: '2026-12-01T00:00:00.000Z', installedBy: 'admin' };
    writeFileSync(
        join(plugins, 'installed.json'),
        JSON.stringify({
            plugins: [
                { name: 'weather', package: '@qodalis/cli-server-plugin-weather', version: '3.0.0', integrity: 'sha512-old', ...base, error: 'old error' },
                { name: 'hello', package: '@acme/server-plugin-hello', version: '1.0.0', integrity: 'sha512-hello', ...base },
            ],
        }),
    );
    return dir;
}
const records = (dir: string) => (JSON.parse(readFileSync(join(dir, 'server-plugins', 'installed.json'), 'utf8')) as { plugins: Array<Record<string, unknown>> }).plugins;
const installer = (calls: string[]): PluginInstaller => ({
    async install(pkg, version) {
        calls.push(`${pkg}@${version}`);
        return { version, integrity: 'sha512-new' };
    },
});

describe('officialPackageRename', () => {
    it('maps the official 3.0.0 plugin packages and nothing else', () => {
        expect(officialPackageRename('@qodalis/cli-server-plugin-weather')).toBe('@qodalis/server-plugin-weather');
        expect(officialPackageRename('@qodalis/server-plugin-weather')).toBeUndefined();
        expect(officialPackageRename('@acme/server-plugin-hello')).toBeUndefined();
    });
});

describe('reinstallOfficialPlugins', () => {
    it('installs the official package under its new name at the server version and rewrites its record; a plugin of another publisher gets one notification', async () => {
        const dir = dataDir();
        const calls: string[] = [];
        const notes: string[] = [];
        const result = await reinstallOfficialPlugins(dir, { version: '3.1.0', installer: installer(calls), notify: (r, m) => void notes.push(`${r.name}: ${m}`), log: quiet });
        expect(calls).toEqual(['@qodalis/server-plugin-weather@3.1.0']);
        expect(result).toMatchObject({ reinstalled: ['weather'], skippedThirdParty: ['@acme/server-plugin-hello'], unreachable: false });
        const [weather, hello] = records(dir);
        expect(weather).toMatchObject({ name: 'weather', package: '@qodalis/server-plugin-weather', version: '3.1.0', integrity: 'sha512-new' });
        expect(weather.error).toBeUndefined();
        expect(hello).toMatchObject({ name: 'hello', package: '@acme/server-plugin-hello' });
        expect(notes).toHaveLength(1);
        expect(notes[0]).toContain('hello');
        // the next start: nothing installed again, no second notification
        const again = await reinstallOfficialPlugins(dir, { version: '3.1.0', installer: installer(calls), notify: (r, m) => void notes.push(`${r.name}: ${m}`), log: quiet });
        expect(again.reinstalled).toEqual([]);
        expect(calls).toHaveLength(1);
        expect(notes).toHaveLength(1);
    });

    it('an unreachable registry changes nothing and the next start tries again', async () => {
        const dir = dataDir();
        const before = readFileSync(join(dir, 'server-plugins', 'installed.json'), 'utf8');
        const down: PluginInstaller = {
            async install() {
                throw new Error('getaddrinfo ENOTFOUND registry.npmjs.org');
            },
        };
        const result = await reinstallOfficialPlugins(dir, { version: '3.1.0', installer: down, log: quiet });
        expect(result.unreachable).toBe(true);
        expect(readFileSync(join(dir, 'server-plugins', 'installed.json'), 'utf8')).toBe(before);
        const calls: string[] = [];
        const retry = await reinstallOfficialPlugins(dir, { version: '3.1.0', installer: installer(calls), log: quiet });
        expect(retry.reinstalled).toEqual(['weather']);
    });

    it('a data folder without installed plugins is left alone', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'qd-reinstall-'));
        dirs.push(dir);
        expect(await reinstallOfficialPlugins(dir, { version: '3.1.0', log: quiet })).toEqual({ reinstalled: [], skippedThirdParty: [], unreachable: false });
    });
});
