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

// Source 2: the npm packages @qodalis/site-theme-<id> (a package is the theme folder), packed with the installed @qodalis/site-engine
try {
    const bin = path.join(path.dirname(require.resolve('@qodalis/site-engine/package.json')), 'dist', 'bin.js');
    const folders = IDS.map((id) => path.dirname(require.resolve(`@qodalis/site-theme-${id}/package.json`)));
    for (const folder of folders) pack(bin, folder);
    console.log(`Themes packed from the @qodalis/site-theme-* packages (${IDS.length})`);
    process.exit(0);
} catch {
    // Not installed
}

fs.rmSync(dest, { recursive: true, force: true });
console.warn('Warning: the bundled themes were not found; the server starts without them');
