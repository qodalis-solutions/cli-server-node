import { existsSync } from 'fs';
import { dirname, join, resolve } from 'path';

/**
 * The plugin's package root: the nearest directory with a package.json,
 * whether this code runs compiled (dist/) or from source (tsx, vitest).
 */
function findPackageRoot(moduleDir: string): string {
    let dir = resolve(moduleDir);
    for (let i = 0; i < 3; i++) {
        if (existsSync(join(dir, 'package.json'))) return dir;
        dir = dirname(dir);
    }
    return resolve(moduleDir);
}

/** The npm packages of the Console, the new name first. */
const CONSOLE_PACKAGES = ['@qodalis/console', '@qodalis/cli-server-dashboard'];
/** The Console repo's folder names (development), the new name first. */
const CONSOLE_REPOS = ['qodalis-console', 'cli-server-dashboard'];

function resolveNpmConsole(name: string): string | null {
    try {
        const pkgPath = require.resolve(`${name}/package.json`);
        return join(dirname(pkgPath), 'dist');
    } catch {
        return null; // Package not installed
    }
}

/**
 * Resolve the Console's build directory (the one with its `index.html`). Looks for:
 * 1. The explicitly set path
 * 2. The sibling Console repo (development: `qodalis-console`, else its old name `cli-server-dashboard`), so a fresh
 *    build is served
 * 3. The Console bundled into this package (`console/`, by `npm run copy-console`)
 * 4. `../qodalis-console/dist`, else `../cli-server-dashboard/dist`, relative to the working directory
 * 5. The npm package `@qodalis/console`, else its old name `@qodalis/cli-server-dashboard` (`dist/`)
 */
export function resolveConsoleDir(
    explicitDir?: string,
    moduleDir: string = __dirname,
    cwd: string = process.cwd(),
): string | null {
    const root = findPackageRoot(moduleDir);
    const candidates = [
        explicitDir,
        ...CONSOLE_REPOS.map((repo) => resolve(root, '..', '..', '..', repo, 'dist')),
        join(root, 'console'),
        ...CONSOLE_REPOS.map((repo) => resolve(cwd, '..', repo, 'dist')),
        ...CONSOLE_PACKAGES.map(resolveNpmConsole),
    ];

    for (const dir of candidates) {
        if (dir && existsSync(join(dir, 'index.html'))) return resolve(dir);
    }
    return null;
}

/** @deprecated Use {@link resolveConsoleDir}. */
export const resolveDashboardDir = resolveConsoleDir;
