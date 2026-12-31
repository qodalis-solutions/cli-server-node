/**
 * A tiny stand-in for the Plugin store with site themes, for the demo (`QD_DEMO_THEME_STORE=1`): it answers the shape of the real store for
 * `GET /api/v1/qd/marketplace/plugins?kind=site-theme` and `/resolve`, and serves the tarballs from the same port. The themes are packed at start from the
 * bundled theme packages under other names and versions. It listens on 127.0.0.1 only. The address is `http://localhost:<port>` (plain http), so by the rule of the
 * site plugin nothing from this store is trusted: a theme with scripts installs sandboxed and the administrator's trust switch can be tried.
 */
import { createHash } from 'crypto';
import { existsSync, readdirSync, readFileSync } from 'fs';
import { createServer, type Server } from 'http';
import path from 'path';
import { gzipSync } from 'zlib';
import { readArchive } from '../../plugins/site/theme-archive';

interface DemoFile {
    path: string;
    content: Buffer;
}

interface DemoTheme {
    name: string;
    themeId: string;
    title: string;
    version: string;
    description: string;
    publisher: { id: string; name: string; verified: boolean };
    /** The store's review of the scripts of this version. */
    scriptsReviewed: boolean;
    /** The store says the theme cannot be installed on this server. */
    incompatible?: string;
    files: DemoFile[];
    tarball: Buffer;
    integrity: string;
    scripts: Array<{ path: string; sha256: string; size: number }>;
}

/** A gzip'd ustar archive of `package/<path>` files, as `npm pack` makes it (the shape the servers' strict reader accepts). */
function tarball(files: DemoFile[]): Buffer {
    const blocks: Buffer[] = [];
    for (const f of files) {
        const header = Buffer.alloc(512);
        header.write(`package/${f.path}`, 0, 100);
        header.write('0000644\0', 100);
        header.write('0000000\0', 108);
        header.write('0000000\0', 116);
        header.write(`${f.content.length.toString(8).padStart(11, '0')}\0`, 124);
        header.write('00000000000\0', 136);
        header.write('        ', 148);
        header.write('0', 156);
        header.write('ustar\0', 257);
        header.write('00', 263);
        let sum = 0;
        for (const b of header) sum += b;
        header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
        blocks.push(header, f.content, Buffer.alloc((512 - (f.content.length % 512)) % 512));
    }
    blocks.push(Buffer.alloc(1024));
    return gzipSync(Buffer.concat(blocks));
}

/** The files of a bundled theme package (`plugins/site/bundled-themes/<id>-<version>.zip`). */
function bundled(dir: string, id: string): DemoFile[] {
    const zip = readdirSync(dir).find((n) => n.startsWith(`${id}-`) && n.endsWith('.zip'));
    if (!zip) throw new Error(`the demo theme store needs the bundled theme ${id} in ${dir}`);
    return readArchive(readFileSync(path.join(dir, zip))).files.map((f) => ({ path: f.path, content: Buffer.from(f.content as Uint8Array) }));
}

const edit = (files: DemoFile[], from: string, to: (text: string) => string): DemoFile[] => files.map((f) => (f.path === from ? { path: f.path, content: Buffer.from(to(f.content.toString('utf8'))) } : f));

/** The same theme under another id: the id and the `<id>:` prefix of its blocks change in every text file. */
function renamed(files: DemoFile[], from: string, to: string, name: string, version: string): DemoFile[] {
    const text = /\.(json|html|css|js|md|txt|svg)$/;
    const out = files.map((f) => (text.test(f.path) ? { path: f.path, content: Buffer.from(f.content.toString('utf8').split(`${from}:`).join(`${to}:`).replace(new RegExp(`"id"\\s*:\\s*"${from}"`), `"id": "${to}"`)) } : f));
    const withName = edit(out, 'theme.json', (t) => JSON.stringify({ ...JSON.parse(t), id: to, name, version }, null, 2));
    return edit(withName, 'package.json', (t) => JSON.stringify({ ...JSON.parse(t), version }, null, 2));
}

function pack(theme: Omit<DemoTheme, 'tarball' | 'integrity' | 'scripts'>): DemoTheme {
    const bytes = tarball(theme.files);
    return {
        ...theme,
        tarball: bytes,
        integrity: `sha512-${createHash('sha512').update(bytes).digest('base64')}`,
        scripts: theme.files.filter((f) => f.path.startsWith('js/')).map((f) => ({ path: f.path, sha256: createHash('sha256').update(f.content).digest('hex'), size: f.content.length })),
    };
}

function themesFrom(dir: string): DemoTheme[] {
    const publisher = { id: '@demo', name: 'Demo publisher', verified: false };
    const verified = { id: '@demo-verified', name: 'Demo verified publisher', verified: true };
    const withPackage = (files: DemoFile[], name: string, version: string) =>
        edit(files, 'package.json', (t) => JSON.stringify({ ...JSON.parse(t), name, version, qodalis: { ...(JSON.parse(t).qodalis ?? {}), kind: 'site-theme' } }, null, 2));
    // no scripts: the manifest names none and `js/` is gone
    const quill = renamed(bundled(dir, 'quill'), 'quill', 'quill-lite', 'Quill Lite', '1.2.0');
    const quillLite = edit(quill.filter((f) => !f.path.startsWith('js/')), 'theme.json', (t) => JSON.stringify({ ...JSON.parse(t), js: [] }, null, 2));
    return [
        pack({ name: '@demo/site-theme-harbor-plus', themeId: 'harbor-plus', title: 'Harbor Plus', version: '9.0.0', description: 'Harbor with another name and a version far above the bundled one; it has scripts and an unverified publisher.', publisher, scriptsReviewed: false, files: withPackage(renamed(bundled(dir, 'harbor'), 'harbor', 'harbor-plus', 'Harbor Plus', '9.0.0'), '@demo/site-theme-harbor-plus', '9.0.0') }),
        pack({ name: '@demo/site-theme-quill-lite', themeId: 'quill-lite', title: 'Quill Lite', version: '1.2.0', description: 'A theme without scripts.', publisher, scriptsReviewed: false, files: withPackage(quillLite, '@demo/site-theme-quill-lite', '1.2.0') }),
        pack({ name: '@demo/site-theme-summit-reviewed', themeId: 'summit-reviewed', title: 'Summit Reviewed', version: '2.0.0', description: 'Scripts the store says were reviewed (a plain-http store is still not trusted).', publisher: verified, scriptsReviewed: true, files: withPackage(renamed(bundled(dir, 'summit'), 'summit', 'summit-reviewed', 'Summit Reviewed', '2.0.0'), '@demo/site-theme-summit-reviewed', '2.0.0') }),
        pack({ name: '@demo/site-theme-folio-next', themeId: 'folio-next', title: 'Folio Next', version: '4.0.0', description: 'Needs a newer site theme API than this server has.', publisher, scriptsReviewed: false, incompatible: 'needs site theme API 2 (this server has 1)', files: withPackage(renamed(bundled(dir, 'folio'), 'folio', 'folio-next', 'Folio Next', '4.0.0'), '@demo/site-theme-folio-next', '4.0.0') }),
    ];
}

const colorsOf = (m: Record<string, any>): { primary?: string; background?: string } => {
    const colors = m.tokens?.colors ?? {};
    const hex = (v: unknown) => (typeof v === 'string' && /^#[0-9a-fA-F]{3,8}$/.test(v) ? v : undefined);
    return { ...(hex(colors.primary) ? { primary: hex(colors.primary) } : {}), ...(hex(colors.background) ? { background: hex(colors.background) } : {}) };
};

/** The real store's `theme.schemes`: `{ id, name, primary, background }` of each scheme (its light colours, the theme's own where the scheme does not set them). */
const schemesOf = (m: Record<string, any>): Array<{ id: string; name: string; primary: string; background: string }> => {
    const base = colorsOf(m);
    const hex = (v: unknown) => (typeof v === 'string' && /^#[0-9a-fA-F]{3,8}$/.test(v) ? v : undefined);
    return (Array.isArray(m.schemes) ? m.schemes : [])
        .filter((x: any) => x && typeof x === 'object' && typeof x.id === 'string')
        .map((x: any) => ({ id: x.id, name: String(x.name ?? x.id), primary: hex(x.tokens?.colors?.primary) ?? base.primary ?? '#000000', background: hex(x.tokens?.colors?.background) ?? base.background ?? '#ffffff' }));
};

/** Pages, sections and blocks of the packed theme, counted from its files. */
const countsOf = (files: DemoFile[]) => {
    let blocks = 0;
    try {
        blocks = (JSON.parse(files.find((f) => f.path === 'theme.json')!.content.toString('utf8')).blocks ?? []).length;
    } catch {
        blocks = 0;
    }
    return { pages: files.filter((f) => /^pages\/[^/]+\.json$/.test(f.path)).length, sections: files.filter((f) => /^sections\/[^/]+\.json$/.test(f.path)).length, blocks };
};

/** The pictures of a theme (`screenshots/` of the package), served by this store: the cover and the other screenshots as full addresses. */
const picturesOf = (t: DemoTheme, base: string): { cover?: string; screenshots: string[] } => {
    const pics = t.files.filter((f) => /^screenshots\/[^/]+\.(png|jpe?g|webp)$/.test(f.path));
    const url = (f: DemoFile) => `${base}/pictures/${encodeURIComponent(t.name)}/${t.version}/${f.path.slice('screenshots/'.length)}`;
    const cover = pics.find((f) => /^screenshots\/cover\./.test(f.path));
    return { ...(cover ? { cover: url(cover) } : {}), screenshots: pics.filter((f) => f !== cover).map(url) };
};

/** The item of the real store (`summaryView` + `themeView`) for a theme. */
function item(t: DemoTheme, base: string) {
    const manifest = JSON.parse(t.files.find((f) => f.path === 'theme.json')!.content.toString('utf8')) as Record<string, any>;
    return {
        name: t.name,
        shortName: t.themeId,
        kind: 'site-theme',
        title: t.title,
        description: t.description,
        category: 'themes',
        tags: ['demo'],
        publisher: t.publisher,
        official: false,
        featured: false,
        downloads: { weekly: 0 },
        latest: t.version,
        compatible: !t.incompatible,
        version: t.version,
        ...(t.incompatible ? { reason: t.incompatible } : {}),
        updatedAt: '2026-12-31T00:00:00.000Z',
        siteThemeApi: 1,
        theme: { id: t.themeId, name: t.title, description: t.description, api: 1, ...picturesOf(t, base), engine: String(manifest.engine ?? '1.0.0'), hasScripts: t.scripts.length > 0, schemes: schemesOf(manifest), colors: colorsOf(manifest), counts: countsOf(t.files), validatedBy: 'engine', scriptsReviewed: t.scripts.length > 0 && t.scriptsReviewed, scripts: t.scripts },
        tarball: `${base}/tarballs/${encodeURIComponent(t.name)}-${t.version}.tgz`,
        integrity: t.integrity,
        size: t.tarball.length,
    };
}

export interface DemoThemeStore {
    /** The address to give the server as its Plugin store (`http://localhost:<port>`). */
    url: string;
    close(): Promise<void>;
}

/** Starts the stand-in store on 127.0.0.1:`port`. `themesDir` is the folder of the bundled theme packages. */
export async function startDemoThemeStore(port: number, themesDir: string): Promise<DemoThemeStore> {
    if (!existsSync(themesDir)) throw new Error(`the demo theme store needs the bundled themes folder: ${themesDir}`);
    const base = `http://localhost:${port}`;
    const themes = themesFrom(themesDir);
    const server: Server = createServer((req, res) => {
        const url = new URL(req.url ?? '/', base);
        const json = (status: number, body: unknown) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
        if (req.method !== 'GET') return json(405, { error: 'method not allowed' });
        const tar = /^\/tarballs\/(.+)-(\d+\.\d+\.\d+)\.tgz$/.exec(url.pathname);
        if (tar) {
            const theme = themes.find((t) => t.name === decodeURIComponent(tar[1]) && t.version === tar[2]);
            return theme ? void res.writeHead(200, { 'Content-Type': 'application/gzip', 'Content-Length': theme.tarball.length }).end(theme.tarball) : json(404, { error: 'not found' });
        }
        const picture = /^\/pictures\/([^/]+)\/(\d+\.\d+\.\d+)\/([A-Za-z0-9._-]+)$/.exec(url.pathname);
        if (picture) {
            const theme = themes.find((t) => t.name === decodeURIComponent(picture[1]) && t.version === picture[2]);
            const file = theme?.files.find((f) => f.path === `screenshots/${picture[3]}`);
            const type = /\.png$/.test(picture[3]) ? 'image/png' : /\.webp$/.test(picture[3]) ? 'image/webp' : 'image/jpeg';
            return file ? void res.writeHead(200, { 'Content-Type': type, 'Content-Length': file.content.length, 'Cache-Control': 'public, max-age=3600' }).end(file.content) : json(404, { error: 'not found' });
        }
        const api = '/api/v1/qd/marketplace';
        if (url.pathname === `${api}/plugins`) {
            if (url.searchParams.get('kind') !== 'site-theme') return json(200, { items: [], total: 0, page: 1, pageSize: 24 });
            const q = (url.searchParams.get('query') ?? url.searchParams.get('q') ?? '').toLowerCase();
            const all = themes.filter((t) => `${t.name} ${t.title} ${t.description}`.toLowerCase().includes(q));
            const size = Math.min(100, Math.max(1, Number(url.searchParams.get('size') ?? url.searchParams.get('pageSize') ?? 24)));
            const page = Math.max(1, Number(url.searchParams.get('page') ?? 1));
            return json(200, { items: all.slice((page - 1) * size, page * size).map((t) => item(t, base)), total: all.length, page, pageSize: size });
        }
        if (url.pathname === `${api}/resolve`) {
            const name = (url.searchParams.get('name') ?? '').toLowerCase();
            return json(200, { matches: url.searchParams.get('kind') === 'site-theme' ? themes.filter((t) => t.name === name || t.themeId === name).map((t) => item(t, base)) : [] });
        }
        return json(404, { error: 'not found' });
    });
    await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, '127.0.0.1', () => resolve());
    });
    return { url: base, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}
