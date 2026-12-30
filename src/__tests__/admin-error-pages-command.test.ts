/** `admin maintenance` and `admin error-pages`: the settings console / errorPages from the terminal, through the config service. */
import { describe, it, expect, afterEach } from 'vitest';
import request from 'supertest';
import { InMemoryFileStorageProvider } from '@qodalis/server-plugin-filesystem';
import { createQdServer } from '../create-qd-server';
import { QdAdminBuilder } from '../../plugins/admin/index';
import type { FileService } from './../filesystem/file-service';
import { protect, runCommand } from './command-test-helpers';

const disposables: Array<() => void> = [];
afterEach(() => {
    for (const dispose of disposables.splice(0)) dispose();
});

async function setup(users: Record<string, string[]> = {}) {
    const cli = createQdServer({ app: { name: 'Demo Server' }, configure: (b) => b.setFileStorageProvider(new InMemoryFileStorageProvider()) });
    const admin = new QdAdminBuilder().setCredentials('admin', 'adminpass').setJwtSecret('cmd-test').build({ registry: cli.registry, eventSocketManager: cli.eventSocketManager, builder: cli.builder, broadcastFn: () => {} });
    cli.mountPlugin(admin);
    disposables.push(() => {
        admin.dispose();
        cli.eventSocketManager.dispose();
        cli.logSocketManager.dispose();
    });
    // Changing a setting needs a signed-in caller: the users plugin protects the server, `root` may do everything
    const { plugin, tokens } = await protect(cli, users);
    disposables.push(() => plugin.dispose());
    return { cli, tokens, run: (line: string, as = tokens.root) => runCommand(cli, line, as) };
}

describe('admin maintenance', () => {
    it('status, on (sites answer 503), off; --json', async () => {
        const { cli, run } = await setup();
        expect((await run('admin maintenance')).plain).toMatch(/Maintenance is off/);
        expect((await run('admin maintenance on')).plain).toMatch(/Maintenance is on/);
        expect((await run('admin maintenance status')).plain).toMatch(/Maintenance is ON/);
        expect(JSON.parse((await run('admin maintenance status --json')).text.replace(/^[^{]*/, '')).maintenance).toBe(true);
        expect((await request(cli.app).get('/nowhere').set('Accept', 'text/html')).status).toBe(503);
        expect((await run('admin maintenance off')).plain).toMatch(/Maintenance is off/);
        expect((await request(cli.app).get('/nowhere').set('Accept', 'text/html')).status).toBe(404);
    });

    it('needs config:write to switch', async () => {
        const { run, tokens } = await setup({ viewer: ['commands:execute', 'admin:access', 'config:read'] });
        const refused = await run('admin maintenance on', tokens.viewer);
        expect(refused.plain + JSON.stringify(refused.body)).toMatch(/config:write/);
        expect((await run('admin maintenance status', tokens.viewer)).exitCode).toBe(0);
    });
});

describe('admin error-pages', () => {
    it('show (the list, one page, --default), set --html, reset, validation, not found', async () => {
        const { cli, run } = await setup();
        const list = await run('admin error-pages');
        expect(list.plain).toMatch(/notFound/);
        expect(list.plain).toMatch(/built-in/);
        expect((await run('admin error-pages show 404')).plain).toContain('Page not found');
        const custom = '<html><body>Gone: {{path}} {{status}}</body></html>';
        expect((await run(`admin error-pages set 404 --html '${custom}'`)).plain).toMatch(/The 404 page is set/);
        expect((await run('admin error-pages show notFound')).plain).toContain('Gone: {{path}}');
        expect((await run('admin error-pages show 404 --default')).plain).toContain('Page not found');
        expect((await run('admin error-pages')).plain).toMatch(/custom/);
        expect((await request(cli.app).get('/nope').set('Accept', 'text/html')).text).toContain('Gone: /nope 404');
        expect((await run('admin error-pages reset 404')).plain).toMatch(/built-in one again/);
        expect((await run('admin error-pages show 404')).plain).toContain('Page not found');
        const bad = await run('admin error-pages set 404 --html "<script>x</script>"');
        expect(bad.exitCode).toBe(1);
        expect(bad.plain).toMatch(/Error:/);
        expect((await run('admin error-pages set 418 --html x')).plain).toMatch(/name the page/);
        expect((await run('admin error-pages set 404')).plain).toMatch(/usage: admin error-pages set/);
        expect((await run('admin error-pages set 404 --html x --file /a.html')).plain).toMatch(/not both/);
    });

    it('set --file reads a file of Files (files:read); a missing file; the permissions', async () => {
        const { cli, run, tokens } = await setup({ writer: ['commands:execute', 'admin:access', 'config:read', 'config:write'], viewer: ['commands:execute', 'admin:access', 'config:read'] });
        const files = cli.builder.pluginServices.get('filesystem.files') as FileService;
        await files.provider.mkdir('/pages', true);
        await files.provider.writeFile('/pages/503.html', Buffer.from('<html><body>Back soon {{serverName}}</body></html>'));
        expect((await run('admin error-pages set 503 --file /pages/503.html')).plain).toMatch(/The 503 page is set/);
        expect((await run('admin error-pages show 503')).plain).toContain('Back soon');
        expect((await run('admin error-pages set 503 --file /pages/none.html')).exitCode).toBe(1);
        const noFiles = await run('admin error-pages set 503 --file /pages/503.html', tokens.writer);
        expect(noFiles.plain).toMatch(/missing permission files:read/);
        const refused = await run('admin error-pages reset 503', tokens.viewer);
        expect(refused.plain + JSON.stringify(refused.body)).toMatch(/config:write/);
        expect((await run('admin error-pages reset 503', tokens.writer)).exitCode).toBe(0);
    });
});
