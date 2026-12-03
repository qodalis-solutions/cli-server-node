/**
 * The docs plugin's `docs` terminal command through POST /execute: list (grouped, --group, --json), read (markdown
 * with variables, --json, heading from the title), no pages, unknown or missing slugs, and a protected server
 * (no permission beyond commands:execute, like the public pages).
 */
import { describe, it, expect, afterEach } from 'vitest';
import { createCliServer, CliServerResult } from '../create-cli-server';
import { CliDocsBuilder } from '@qodalis/cli-server-plugin-docs';
import { protect, runCommand, subPermissions } from './command-test-helpers';

const disposables: Array<() => void> = [];
afterEach(() => {
    while (disposables.length) disposables.pop()!();
});

function start(configure: (b: CliDocsBuilder) => void = (b) => withPages(b)): CliServerResult {
    const builder = new CliDocsBuilder().setName('RateBell API').setVariable('support', 'help@ratebell.app');
    configure(builder);
    const cli = createCliServer();
    cli.mountPlugin(builder.build());
    disposables.push(() => {
        cli.eventSocketManager.dispose();
        cli.logSocketManager.dispose();
    });
    return cli;
}

function withPages(b: CliDocsBuilder): CliDocsBuilder {
    return b
        .addPage('intro', '---\ntitle: Welcome to {{name}}\norder: 1\n---\nWrite to {{support}}. API at {{baseUrl}}/api.')
        .addPage('auth', '---\ntitle: Authentication\norder: 2\n---\n# Sign in\n\nUse a token.')
        .addPage('limits', '---\ntitle: Rate limits\ngroup: Reference\norder: 10\n---\n')
        .addPage('errors', '---\ntitle: Errors\ngroup: Reference\norder: 10\n---\n{{unknown}} stays.');
}

describe('docs command', () => {
    it('is registered with list and read, needing no permission beyond commands:execute', () => {
        const cli = start();
        expect(cli.registry.findProcessor('docs')!.requiredPermissions).toBeUndefined();
        expect(subPermissions(cli, 'docs')).toEqual({ list: undefined, read: undefined });
    });

    it('docs and docs list: one table Group, Slug, Title in page order, variables replaced', async () => {
        const cli = start();
        const expected = ['Group | Slug | Title', 'Guides | intro | Welcome to RateBell API', 'Guides | auth | Authentication', 'Reference | errors | Errors', 'Reference | limits | Rate limits'].join('\n');
        expect((await runCommand(cli, 'docs')).plain).toBe(expected);
        expect((await runCommand(cli, 'docs list')).plain).toBe(expected);
        expect((await runCommand(cli, 'docs ls')).plain).toBe(expected);
    });

    it('docs list (v2): a table with typed columns, each row opening docs read', async () => {
        const cli = start();
        const res = await runCommand(cli, 'docs list', undefined, { outputVersion: 2 });
        expect(res.exitCode).toBe(0);
        expect(res.body.outputs).toEqual([
            {
                type: 'table',
                headers: ['Group', 'Slug', 'Title'],
                columns: [
                    { key: 'group', title: 'Group', type: 'text' },
                    { key: 'slug', title: 'Slug', type: 'code' },
                    { key: 'title', title: 'Title', type: 'text' },
                ],
                rows: [
                    ['Guides', 'intro', 'Welcome to RateBell API'],
                    ['Guides', 'auth', 'Authentication'],
                    ['Reference', 'errors', 'Errors'],
                    ['Reference', 'limits', 'Rate limits'],
                ],
                rowCommands: ['docs read intro', 'docs read auth', 'docs read errors', 'docs read limits'],
            },
        ]);
    });

    it('docs list --group filters (case-insensitive) and --json prints the list', async () => {
        const cli = start();
        expect((await runCommand(cli, 'docs list --group reference')).plain).toBe('Group | Slug | Title\nReference | errors | Errors\nReference | limits | Rate limits');
        const none = await runCommand(cli, 'docs list --group Nope', undefined, { outputVersion: 2 });
        expect(none.body.outputs).toEqual([{ type: 'text', value: 'No documentation pages in the group Nope.', style: 'info' }]);
        expect(none.exitCode).toBe(0);
        const bad = await runCommand(cli, 'docs list --group');
        expect(bad.plain).toBe('Error: --group needs a group name');
        expect(bad.exitCode).toBe(1);
        expect(bad.body.outputs[0].style).toBe('error');
        const json = await runCommand(cli, 'docs list --json');
        expect(json.body.outputs).toEqual([{ type: 'text', value: JSON.stringify(JSON.parse(json.text), null, 2) }]);
        expect(JSON.parse(json.text)[0]).toEqual({ slug: 'intro', title: 'Welcome to RateBell API', group: 'Guides', order: 1 });
        expect(JSON.parse(json.text)).toHaveLength(4);
        // --json is the same text for a v2 client
        expect((await runCommand(cli, 'docs list --json', undefined, { outputVersion: 2 })).text).toBe(json.text);
    });

    it('lists a group once even when its pages are not next to each other in page order', async () => {
        const cli = start((b) =>
            b.addPage('a', '---\ntitle: A\norder: 1\n---\n').addPage('b', '---\ntitle: B\ngroup: Other\norder: 2\n---\n').addPage('c', '---\ntitle: C\norder: 3\n---\n'),
        );
        expect((await runCommand(cli, 'docs')).plain).toBe('Group | Slug | Title\nGuides | a | A\nGuides | c | C\nOther | b | B');
    });

    it('says so when there are no pages', async () => {
        const cli = start(() => undefined);
        const res = await runCommand(cli, 'docs');
        expect(res.plain).toBe('No documentation pages.');
        expect(res.exitCode).toBe(0);
        expect((await runCommand(cli, 'docs list --json')).text).toBe('[]');
    });

    it('docs read: the markdown with variables, the title as a heading unless the page has its own', async () => {
        const cli = start();
        expect((await runCommand(cli, 'docs read intro')).plain).toBe('# Welcome to RateBell API\n\nWrite to help@ratebell.app. API at /api.');
        expect((await runCommand(cli, 'docs read auth')).plain).toBe('# Sign in\n\nUse a token.');
        expect((await runCommand(cli, 'docs read limits')).plain).toBe('# Rate limits');
        expect((await runCommand(cli, 'docs show errors')).plain).toBe('# Errors\n\n{{unknown}} stays.');
    });

    it('docs read (v2): one code block in markdown with the same text', async () => {
        const cli = start();
        const res = await runCommand(cli, 'docs read auth', undefined, { outputVersion: 2 });
        expect(res.exitCode).toBe(0);
        expect(res.body.outputs).toEqual([{ type: 'code', value: '# Sign in\n\nUse a token.', language: 'markdown' }]);
        // a v1 client gets the markdown as one plain text
        expect((await runCommand(cli, 'docs read auth')).body.outputs).toEqual([{ type: 'text', value: '# Sign in\n\nUse a token.' }]);
    });

    it('docs read uses the configured base URL', async () => {
        const cli = start((b) => withPages(b).setBaseUrl('https://api.example.com/'));
        expect((await runCommand(cli, 'docs read intro')).text).toContain('API at https://api.example.com/api.');
    });

    it('docs read --json: the page as GET /pages/:slug serves it', async () => {
        const cli = start();
        expect(JSON.parse((await runCommand(cli, 'docs read intro --json')).text)).toEqual({
            slug: 'intro',
            title: 'Welcome to RateBell API',
            group: 'Guides',
            order: 1,
            markdown: 'Write to help@ratebell.app. API at /api.',
        });
    });

    it('docs read: missing, unknown or several slugs', async () => {
        const cli = start();
        for (const [line, error] of [
            ['docs read', 'Error: name the page: docs read <slug> (docs list shows them)'],
            ['docs read nope', 'Error: page not found: nope (docs list shows the pages)'],
            ['docs read intro auth', 'Error: one page at a time: docs read <slug>'],
        ]) {
            const res = await runCommand(cli, line);
            expect(res.body.outputs, line).toEqual([{ type: 'text', value: error, style: 'error' }]);
            expect(res.exitCode, line).toBe(1);
        }
    });

    it('on a protected server: signed in with commands:execute is enough, anonymous is refused', async () => {
        const cli = start();
        const { plugin, tokens } = await protect(cli, { runner: ['commands:execute'] });
        disposables.push(() => plugin.dispose());
        expect((await runCommand(cli, 'docs list')).status).toBe(401);
        expect((await runCommand(cli, 'docs read auth', tokens.runner)).plain).toBe('# Sign in\n\nUse a token.');
    });
});
