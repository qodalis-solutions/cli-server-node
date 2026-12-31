/**
 * `npm run pack-themes` (run by `prebuild` and `prepublishOnly`) fails with a non-zero exit when it finds no themes to pack, so a package is never built or published without its
 * ten bundled themes. The script runs from a copy in an empty folder, where neither source (the site-engine repo, the installed package) exists.
 */
import { describe, expect, it } from 'vitest';
import { spawnSync } from 'child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

describe('pack-themes.js', () => {
    it('exits 1 with an error message when no theme source is found, and leaves no bundled-themes folder', () => {
        const root = mkdtempSync(join(tmpdir(), 'qd-pack-themes-'));
        try {
            const scripts = join(root, 'a', 'b', 'plugins', 'site', 'scripts');
            mkdirSync(scripts, { recursive: true });
            copyFileSync(join(__dirname, '..', '..', 'plugins', 'site', 'scripts', 'pack-themes.js'), join(scripts, 'pack-themes.js'));
            const run = spawnSync(process.execPath, [join(scripts, 'pack-themes.js')], { encoding: 'utf8' });
            expect(run.status).toBe(1);
            expect(run.stderr).toContain('bundled themes were not found');
            expect(existsSync(join(root, 'a', 'b', 'plugins', 'site', 'bundled-themes'))).toBe(false);
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });
});
