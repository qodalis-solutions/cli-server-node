/**
 * The file usage registry is newer than the `^3.1.0` range the site plugin asks of the filesystem plugin: against an older filesystem plugin (no `registerFileUsageProvider`) the site
 * plugin still loads, registers nothing, says so once, and gives back a function that does nothing.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('@qodalis/server-plugin-filesystem', () => ({}));

describe('an older filesystem plugin without the file usage registry', () => {
    it('registerSiteUsageProvider does not throw, logs one line and returns a no-op remover', async () => {
        const { registerSiteUsageProvider } = await import('../../plugins/site/media-usage');
        const lines: string[] = [];
        const remove = registerSiteUsageProvider({} as never, (m) => lines.push(m));
        expect(lines).toHaveLength(1);
        expect(lines[0]).toContain('no file usage registry');
        expect(() => remove()).not.toThrow();
    });
});
