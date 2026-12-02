const fs = require('fs');
const path = require('path');

// The Qodalis Console (the admin SPA) bundled into this package, served at /qcli/admin
const dest = path.resolve(__dirname, '..', 'console');

// Start from an empty directory so assets of an older build are not kept
fs.rmSync(dest, { recursive: true, force: true });

// Source 1: sibling repo (development): qodalis-console, else its old name cli-server-dashboard
for (const repo of ['qodalis-console', 'cli-server-dashboard']) {
    const devSrc = path.resolve(__dirname, '..', '..', '..', '..', repo, 'dist');
    if (fs.existsSync(path.join(devSrc, 'index.html'))) {
        fs.cpSync(devSrc, dest, { recursive: true });
        console.log(`Console copied from the ${repo} repo`);
        process.exit(0);
    }
}

// Source 2: npm package: @qodalis/console, else its old name @qodalis/cli-server-dashboard
for (const pkg of ['@qodalis/console', '@qodalis/cli-server-dashboard']) {
    try {
        const npmSrc = path.join(path.dirname(require.resolve(`${pkg}/package.json`)), 'dist');
        if (fs.existsSync(path.join(npmSrc, 'index.html'))) {
            fs.cpSync(npmSrc, dest, { recursive: true });
            console.log(`Console copied from ${pkg}`);
            process.exit(0);
        }
    } catch {
        // Not installed
    }
}

console.warn('Warning: the Console build was not found; the Qodalis Console will not be available');
