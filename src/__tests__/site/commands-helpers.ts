/** Shared setup of the site command tests: a server with a site and a page, and the command line runner. */
import { afterEach } from 'vitest';
import { protect, runCommand, type CommandResult } from '../command-test-helpers';
import { api, doc, startSite, type Harness } from './site-test-helpers';

export const json = (text: string) => JSON.parse(text.replace(/^[^{[]*/, ''));

/** Registers the clean-up of the servers and plugins a test started; call it once at the top of a test file. */
export function cleanup() {
    const harnesses: Harness[] = [];
    const disposables: Array<() => void> = [];
    afterEach(async () => {
        while (disposables.length) disposables.pop()!();
        while (harnesses.length) await harnesses.pop()!.dispose();
    });
    return {
        async start(options: { render?: 'client'; configure?: Parameters<typeof startSite>[1] extends infer O ? (O extends { configure?: infer F } ? F : never) : never } = {}) {
            const h = await startSite('memory', { configure: options.render ? (b) => b.render('client') : options.configure });
            harnesses.push(h);
            const a = api(h);
            const site = await a.site({ name: 'Demo' });
            const about = await a.page(site.id, { title: 'About', document: doc(['b1', 'About us']) });
            const run = (line: string, token?: string): Promise<CommandResult> => runCommand(h.cli, line, token);
            return { h, a, site, about, run };
        },
        /** A protected server with one user per entry (each holding the permissions listed); the tokens by name. */
        async protectServer(h: Harness, users: Record<string, string[]>) {
            const { plugin, tokens } = await protect(h.cli, users);
            disposables.push(() => plugin.dispose());
            return tokens;
        },
    };
}
