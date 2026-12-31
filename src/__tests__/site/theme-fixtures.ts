import { existsSync, lstatSync, readFileSync, readdirSync } from 'fs';
import { join } from 'path';
import type { PackageFile } from '@qodalis/site-engine';
import { writeArchive } from '../../../plugins/site/theme-archive';

/** The engine repo beside the workspace: the ten themes are its sources (`themes/<id>`). */
export const ENGINE_REPO = join(__dirname, '..', '..', '..', '..', '..', 'site-engine');
export const THEMES_DIR = join(ENGINE_REPO, 'themes');
export const hasEngineThemes = existsSync(join(THEMES_DIR, 'harbor', 'theme.json'));

/** The files of a theme folder as `theme pack` reads them: hidden entries, `node_modules` and `*.zip` are left out. */
export function folderFiles(dir: string, prefix = ''): PackageFile[] {
    const out: PackageFile[] = [];
    for (const name of readdirSync(dir).sort()) {
        if (name.startsWith('.') || name === 'node_modules' || name.endsWith('.zip')) continue;
        const full = join(dir, name);
        if (lstatSync(full).isDirectory()) out.push(...folderFiles(full, `${prefix}${name}/`));
        else out.push({ path: `${prefix}${name}`, content: new Uint8Array(readFileSync(full)) });
    }
    return out;
}

/** A theme of the engine repo as a packed `.zip`, optionally changed: `edit` may change the files (and the manifest through `manifest`) before packing. */
export function packTheme(id: string, edit?: (files: PackageFile[], manifest: Record<string, any>) => void): Buffer {
    return writeArchive(themeFiles(id, edit));
}

/** The files of a theme of the engine repo, optionally changed (what a tarball of the theme holds below `package/`). */
export function themeFiles(id: string, edit?: (files: PackageFile[], manifest: Record<string, any>) => void): PackageFile[] {
    const files = folderFiles(join(THEMES_DIR, id));
    const manifest = JSON.parse(Buffer.from(files.find((f) => f.path === 'theme.json')!.content as Uint8Array).toString('utf8'));
    edit?.(files, manifest);
    const at = files.findIndex((f) => f.path === 'theme.json');
    files[at] = { path: 'theme.json', content: JSON.stringify(manifest, null, 2) };
    return files;
}

/** Changes the version in both `theme.json` and `package.json`, as the engine wants them to agree. */
export const withVersion = (version: string) => (files: PackageFile[], manifest: Record<string, any>) => {
    manifest.version = version;
    const at = files.findIndex((f) => f.path === 'package.json');
    const pkg = JSON.parse(Buffer.from(files[at].content as Uint8Array).toString('utf8'));
    pkg.version = version;
    files[at] = { path: 'package.json', content: JSON.stringify(pkg, null, 2) };
};

/** Like `withVersion`, and the theme's script (`js/harbor.js`) gets other bytes: the hash the store listed for the reviewed one no longer matches. */
export const withVersionAndScript = (version: string, extra: string) => (files: PackageFile[], manifest: Record<string, any>) => {
    withVersion(version)(files, manifest);
    const at = files.findIndex((f) => f.path === 'js/harbor.js');
    files[at] = { path: 'js/harbor.js', content: `${Buffer.from(files[at].content as Uint8Array).toString('utf8')}\n/* ${extra} */\n` };
};
