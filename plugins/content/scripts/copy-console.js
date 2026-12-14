const fs = require('fs');
const path = require('path');

// The content page of the Qodalis Console (@qodalis/console-module-content, formerly @qodalis/cli-dashboard-module-content), served at /qcli/content
const dest = path.resolve(__dirname, '..', 'console');

// Start from an empty directory so assets of an older build are not kept
fs.rmSync(dest, { recursive: true, force: true });

// Source 1: sibling repo (development): qodalis-console, else its old name cli-server-dashboard
for (const repo of ['qodalis-console', 'cli-server-dashboard']) {
    const devSrc = path.resolve(__dirname, '..', '..', '..', '..', repo, 'modules', 'content', 'dist');
    if (fs.existsSync(path.join(devSrc, 'extension.js'))) {
        fs.cpSync(devSrc, dest, { recursive: true });
        console.log(`Content page copied from the ${repo} repo`);
        process.exit(0);
    }
}

// Source 2: npm package, the new name first
for (const pkg of ['@qodalis/console-module-content', '@qodalis/cli-dashboard-module-content']) {
    try {
        const npmSrc = path.join(path.dirname(require.resolve(`${pkg}/package.json`)), 'dist');
        if (fs.existsSync(path.join(npmSrc, 'extension.js'))) {
            fs.cpSync(npmSrc, dest, { recursive: true });
            console.log(`Content page copied from ${pkg}`);
            process.exit(0);
        }
    } catch {
        // Not installed
    }
}

console.warn('Warning: the content page was not found; the Console will not show it');
