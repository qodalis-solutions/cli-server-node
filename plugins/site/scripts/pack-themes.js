const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

// The ten themes of Qodalis Solutions, packed as `<id>-<version>.zip` into plugins/site/bundled-themes (git-ignored, published with the package).
// The server installs them on its first start; see "Themes rules" in CHOICES.md.
const IDS = ['harbor', 'lumen', 'quill', 'atlas', 'ember', 'folio', 'market', 'summit', 'verde', 'manual'];
const dest = path.resolve(__dirname, '..', 'bundled-themes');

// Start from an empty directory so a package of an older version is not kept
fs.rmSync(dest, { recursive: true, force: true });
fs.mkdirSync(dest, { recursive: true });

function pack(bin, folder) {
    execFileSync(process.execPath, [bin, 'theme', 'pack', folder, '--out', dest], { stdio: ['ignore', 'ignore', 'inherit'] });
}

// Source 1: the sibling repo (development): site-engine/themes/<id>, packed with its own command line
const engine = path.resolve(__dirname, '..', '..', '..', '..', 'site-engine');
if (fs.existsSync(path.join(engine, 'dist', 'bin.js')) && IDS.every((id) => fs.existsSync(path.join(engine, 'themes', id, 'theme.json')))) {
    for (const id of IDS) pack(path.join(engine, 'dist', 'bin.js'), path.join(engine, 'themes', id));
    console.log(`Themes packed from the site-engine repo (${IDS.length})`);
    process.exit(0);
}

// Source 2: the themes shipped inside the installed @qodalis/site-engine package (`@qodalis/site-engine/themes`), packed with its own command line
try {
    const bin = path.join(path.dirname(require.resolve('@qodalis/site-engine/package.json')), 'dist', 'bin.js');
    const { listBundledThemes } = require('@qodalis/site-engine/themes');
    const found = listBundledThemes();
    if (IDS.every((id) => found.some((t) => t.id === id))) {
        for (const id of IDS) pack(bin, found.find((t) => t.id === id).dir);
        console.log(`Themes packed from @qodalis/site-engine/themes (${IDS.length})`);
        process.exit(0);
    }
} catch {
    // Not available
}

fs.rmSync(dest, { recursive: true, force: true });
// A build or a publish with no themes would ship a package whose server starts without its ten themes: that is a failed build, not a warning
console.error('Error: the bundled themes were not found (no site-engine repo next to this one, and @qodalis/site-engine/themes is not installed or lacks one of the ten); nothing was packed');
process.exit(1);
