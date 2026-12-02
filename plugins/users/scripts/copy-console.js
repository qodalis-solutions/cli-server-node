const fs = require('fs');
const path = require('path');

// The Console pages of this plugin: API tokens (@qodalis/console-module-tokens, /qcli/modules/tokens) and
// Users + Account (@qodalis/console-module-users, /qcli/modules/users and /qcli/modules/account); formerly
// @qodalis/cli-dashboard-module-tokens and -users
const MODULES = [
    { name: 'tokens', title: 'API tokens page', dest: 'console' },
    { name: 'users', title: 'Users page', dest: 'console-users' },
];

/** Copies the module's build into `dest`: from a sibling repo (development), else an npm package; false when none has it. */
function copyModule(name, title, dest) {
    // Source 1: sibling repo: qodalis-console, else its old name cli-server-dashboard
    for (const repo of ['qodalis-console', 'cli-server-dashboard']) {
        const devSrc = path.resolve(__dirname, '..', '..', '..', '..', repo, 'modules', name, 'dist');
        if (fs.existsSync(path.join(devSrc, 'extension.js'))) {
            fs.cpSync(devSrc, dest, { recursive: true });
            console.log(`${title} copied from the ${repo} repo`);
            return true;
        }
    }
    // Source 2: npm package, the new name first
    for (const pkg of [`@qodalis/console-module-${name}`, `@qodalis/cli-dashboard-module-${name}`]) {
        try {
            const npmSrc = path.join(path.dirname(require.resolve(`${pkg}/package.json`)), 'dist');
            if (fs.existsSync(path.join(npmSrc, 'extension.js'))) {
                fs.cpSync(npmSrc, dest, { recursive: true });
                console.log(`${title} copied from ${pkg}`);
                return true;
            }
        } catch {
            // Not installed
        }
    }
    return false;
}

for (const { name, title, dest: folder } of MODULES) {
    const dest = path.resolve(__dirname, '..', folder);
    // Start from an empty directory so assets of an older build are not kept
    fs.rmSync(dest, { recursive: true, force: true });
    if (!copyModule(name, title, dest)) console.warn(`Warning: the ${title} was not found; the Console will not show it`);
}
