/** Review 2026-12-30, H1: the sqlite storage matches a folder's subtree exactly (case-sensitive, `%` and `_` literal). */
import { describe, it, expect, beforeEach } from 'vitest';
import { makeHarness, Harness, sqliteWorks } from './fs-contract-harness';

const available = await sqliteWorks();

describe.skipIf(!available)('sqlite subtree matching (h1)', () => {
    let h: Harness;
    beforeEach(async () => {
        h = await makeHarness('sqlite');
        for (const p of ['a_b/x.txt', 'acb/y.txt', 'Docs/d.txt', 'docs/e.txt', '%/p.txt', 'zz/q.txt', 'zz/r/s.txt']) await h.put(p, p);
    });

    const names = async (): Promise<string[]> => {
        const out: string[] = [];
        const walk = async (dir: string): Promise<void> => {
            for (const e of await h.provider.list(dir)) {
                const p = dir === '/' ? `/${e.name}` : `${dir}/${e.name}`;
                out.push(p);
                if (e.type === 'directory') await walk(p);
            }
        };
        await walk('/');
        return out.sort();
    };

    it('h1-rm: removing /a_b keeps /acb; /Docs keeps /docs; /% keeps everything else', async () => {
        await h.provider.remove('/a_b', true);
        expect(await names()).toContain('/acb/y.txt');
        await h.provider.remove('/Docs', true);
        expect(await names()).toContain('/docs/e.txt');
        await h.provider.remove('/%', true);
        const rest = await names();
        expect(rest).toContain('/zz/r/s.txt');
        expect(rest).toContain('/acb/y.txt');
        expect(rest).not.toContain('/%/p.txt');
    });

    it('h1-move: moving /a_b and /Docs takes only their own children', async () => {
        await h.provider.mkdir('/t', true);
        await h.provider.move('/a_b', '/t/a_b');
        await h.provider.move('/Docs', '/t/Docs');
        const all = await names();
        expect(all).toContain('/t/a_b/x.txt');
        expect(all).toContain('/t/Docs/d.txt');
        expect(all).toContain('/acb/y.txt');
        expect(all).toContain('/docs/e.txt');
        expect(all).not.toContain('/t/Docs/e.txt');
    });

    it('h1-copy: copying /a_b and /Docs copies only their own children', async () => {
        await h.provider.mkdir('/t', true);
        await h.provider.copy('/a_b', '/t/a_b');
        await h.provider.copy('/Docs', '/t/Docs');
        await h.provider.copy('/%', '/t/pct');
        const all = await names();
        expect(all.filter((p) => p.startsWith('/t/'))).toEqual(['/t/Docs', '/t/Docs/d.txt', '/t/a_b', '/t/a_b/x.txt', '/t/pct', '/t/pct/p.txt']);
    });

    it('h1-overwrite: replacing /t/Docs does not delete /t/docs', async () => {
        await h.provider.mkdir('/t/docs', true);
        await h.put('t/docs/keep.txt', 'k');
        await h.provider.mkdir('/t/Docs', true);
        await h.provider.copy('/Docs', '/t/Docs');
        expect(await h.provider.exists('/t/docs/keep.txt')).toBe(true);
    });
});
