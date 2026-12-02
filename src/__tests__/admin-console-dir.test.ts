/**
 * The admin plugin finds the Console's build the same way whether it runs
 * compiled (plugins/admin/dist) or from source (tsx, vitest).
 */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { resolveConsoleDir } from '../../plugins/admin/services/console-dir';

describe('resolveConsoleDir', () => {
    let root: string;
    let pluginDir: string;
    let siblingDist: string;

    const makeBuild = (dir: string) => {
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, 'index.html'), '<html></html>');
    };

    beforeEach(() => {
        // <root>/cli-server-node/plugins/admin and <root>/qodalis-console/dist
        root = mkdtempSync(join(tmpdir(), 'qcli-console-'));
        pluginDir = join(root, 'cli-server-node', 'plugins', 'admin');
        mkdirSync(join(pluginDir, 'dist'), { recursive: true });
        writeFileSync(join(pluginDir, 'package.json'), '{}');
        siblingDist = join(root, 'qodalis-console', 'dist');
    });

    afterEach(() => rmSync(root, { recursive: true, force: true }));

    it('finds the sibling Console build from source and from dist', () => {
        makeBuild(siblingDist);
        expect(resolveConsoleDir(undefined, pluginDir, root)).toBe(siblingDist);
        expect(resolveConsoleDir(undefined, join(pluginDir, 'dist'), root)).toBe(siblingDist);
    });

    it('prefers the sibling build over the bundled copy', () => {
        makeBuild(siblingDist);
        makeBuild(join(pluginDir, 'console'));
        expect(resolveConsoleDir(undefined, pluginDir, root)).toBe(siblingDist);
    });

    it('uses the bundled copy when there is no sibling build', () => {
        makeBuild(join(pluginDir, 'console'));
        expect(resolveConsoleDir(undefined, join(pluginDir, 'dist'), root)).toBe(
            join(pluginDir, 'console'),
        );
    });

    it('prefers an explicit directory', () => {
        makeBuild(siblingDist);
        const custom = join(root, 'custom');
        makeBuild(custom);
        expect(resolveConsoleDir(custom, pluginDir, root)).toBe(custom);
    });

    it('skips a directory without index.html', () => {
        mkdirSync(siblingDist, { recursive: true });
        makeBuild(join(pluginDir, 'console'));
        expect(resolveConsoleDir(undefined, pluginDir, root)).toBe(join(pluginDir, 'console'));
    });

    it('falls back to the sibling repo under its old name, cli-server-dashboard; the new name wins', () => {
        const legacy = join(root, 'cli-server-dashboard', 'dist');
        makeBuild(legacy);
        expect(resolveConsoleDir(undefined, pluginDir, root)).toBe(legacy);
        makeBuild(siblingDist);
        expect(resolveConsoleDir(undefined, pluginDir, root)).toBe(siblingDist);
    });
});
