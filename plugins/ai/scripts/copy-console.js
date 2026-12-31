const fs = require('fs');
const path = require('path');

// The ai page of the Qodalis Console (@qodalis/console-module-ai), served at /qd/modules/ai
const dest = path.resolve(__dirname, '..', 'console');

// Start from an empty directory so assets of an older build are not kept
fs.rmSync(dest, { recursive: true, force: true });

// Source 0: a build named by AI_CONSOLE_DIST (a folder with extension.js: the modules/ai/dist of a Console checkout, a worktree)
const named = process.env.AI_CONSOLE_DIST;
if (named && fs.existsSync(path.join(path.resolve(named), 'extension.js'))) {
    fs.cpSync(path.resolve(named), dest, { recursive: true });
    console.log(`AI page copied from ${named}`);
    process.exit(0);
}

// Source 1: sibling repo (development): qodalis-console
for (const repo of ['qodalis-console']) {
    const devSrc = path.resolve(__dirname, '..', '..', '..', '..', repo, 'modules', 'ai', 'dist');
    if (fs.existsSync(path.join(devSrc, 'extension.js'))) {
        fs.cpSync(devSrc, dest, { recursive: true });
        console.log(`AI page copied from the ${repo} repo`);
        process.exit(0);
    }
}

// Source 2: npm package
for (const pkg of ['@qodalis/console-module-ai']) {
    try {
        const npmSrc = path.join(path.dirname(require.resolve(`${pkg}/package.json`)), 'dist');
        if (fs.existsSync(path.join(npmSrc, 'extension.js'))) {
            fs.cpSync(npmSrc, dest, { recursive: true });
            console.log(`AI page copied from ${pkg}`);
            process.exit(0);
        }
    } catch {
        // Not installed
    }
}

console.warn('Warning: the ai page was not found; the Console will not show it');
