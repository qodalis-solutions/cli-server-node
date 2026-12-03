const fs = require('fs');
const path = require('path');

// The Weather page of the Qodalis Console (@qodalis/console-module-weather), served at /qcli/modules/weather
const dest = path.resolve(__dirname, '..', 'console');

// Start from an empty directory so assets of an older build are not kept
fs.rmSync(dest, { recursive: true, force: true });

// Source 1: sibling repo (development): qodalis-console
for (const repo of ['qodalis-console']) {
    const devSrc = path.resolve(__dirname, '..', '..', '..', '..', repo, 'modules', 'weather', 'dist');
    if (fs.existsSync(path.join(devSrc, 'extension.js'))) {
        fs.cpSync(devSrc, dest, { recursive: true });
        console.log(`Weather page copied from the ${repo} repo`);
        process.exit(0);
    }
}

// Source 2: npm package
for (const pkg of ['@qodalis/console-module-weather']) {
    try {
        const npmSrc = path.join(path.dirname(require.resolve(`${pkg}/package.json`)), 'dist');
        if (fs.existsSync(path.join(npmSrc, 'extension.js'))) {
            fs.cpSync(npmSrc, dest, { recursive: true });
            console.log(`Weather page copied from ${pkg}`);
            process.exit(0);
        }
    } catch {
        // Not installed
    }
}

console.warn('Warning: the Weather page was not found; the Console will not show it');
