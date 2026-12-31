/**
 * Block packs: blocks that other server plugins add to the site builder (`site.blocks`, spec "Blocks from other plugins" of `2026-12-30-site-themes-design.md`). A pack is a
 * theme's own blocks without the look (`{ id, name, blocks, css?, js?, files, publicRoutes? }`); it lives in memory and dies with its plugin. The rules the ports copy are in
 * "Block packs" of CHOICES.md.
 */
import { checkBlockPack, type BlockPack, type PackageFile, type PackageIssue } from '@qodalis/site-engine';
import { createHash } from 'crypto';
import { canonicalJson } from './bundle';
import { SiteError } from './model';
import { isServedThemePath, themeContentType } from './themes';

/** The most packs a server holds (a plugin registers one). */
export const MAX_BLOCK_PACKS = 100;

/** A pack route is the address of an anonymous API of its plugin: `/api/...`, ending in `/` or a name, no query, no `..`, no `*`, never the Console's or an `/api/v1` route. */
const PUBLIC_ROUTE = /^\/api\/qd\/[a-z0-9][a-z0-9-]{0,39}(\/[A-Za-z0-9._~-]{1,64}){0,6}\/?$/;

export interface RegisterResult {
    ok: boolean;
    /** The problems of a refused pack (`path`, `code`, `message`), also written to the log. */
    errors: PackageIssue[];
    warnings: PackageIssue[];
}

/** What `GET /block-packs` shows of a pack. */
export interface BlockPackInfo {
    id: string;
    name: string;
    blocks: Array<{ type: string; name: string; description?: string; needsStorage: boolean }>;
    scripts: boolean;
    publicRoutes: string[];
    registeredAt: string;
    warnings: PackageIssue[];
}

interface Held {
    pack: BlockPack;
    registeredAt: string;
    warnings: PackageIssue[];
}

/** A hash of everything a pack builds into a page (its blocks, templates, stylesheets, scripts, files and routes): two packs with one hash build the same pages. */
export function packHash(pack: BlockPack): string {
    const files = [...pack.files].sort((a, b) => (a.path < b.path ? -1 : 1)).map((f) => [f.path, createHash('sha256').update(typeof f.content === 'string' ? Buffer.from(f.content, 'utf8') : Buffer.from(f.content)).digest('hex')]);
    return createHash('sha256').update(canonicalJson({ blocks: pack.blocks, css: pack.css ?? [], js: pack.js ?? [], files, publicRoutes: pack.publicRoutes ?? [] })).digest('hex').slice(0, 20);
}

const textOf = (file: PackageFile): string => (typeof file.content === 'string' ? file.content : Buffer.from(file.content).toString('utf8'));

export class SiteBlockPacks {
    private readonly packs = new Map<string, Held>();
    /** Whether a page of the origin is served by a site on its own host name (set by the service): plugins use it to send CORS headers to exactly those pages. */
    originAllowed?: (origin: string) => Promise<boolean>;
    /** Bumped on every change: the caches that depend on the packs. */
    revision = 0;

    constructor(private readonly o: { now: () => Date; warn: (message: string) => void; onChange?: () => void }) {}

    /**
     * `site.blocks.register(pack)`: checks the pack with the engine and holds it (the same id again replaces it). A bad pack is refused, its errors are logged and returned; this
     * never throws, so a plugin that registers a bad pack still loads. The pack is copied: a later change of the object the plugin kept changes nothing here.
     */
    register(pack: BlockPack): RegisterResult {
        const fail = (errors: PackageIssue[]): RegisterResult => {
            this.o.warn(`site: the block pack ${String((pack as { id?: unknown })?.id).slice(0, 60)} was refused: ${errors.map((e) => `${e.path}: ${e.message}`).join('; ').slice(0, 1000)}`);
            return { ok: false, errors, warnings: [] };
        };
        const issue = (message: string, code = 'invalid_pack'): PackageIssue => ({ path: 'pack', code, message });
        if (!pack || typeof pack !== 'object') return fail([issue('the pack must be an object')]);
        if (!this.packs.has(pack.id) && this.packs.size >= MAX_BLOCK_PACKS) return fail([issue(`at most ${MAX_BLOCK_PACKS} block packs`, 'too_many_packs')]);
        const routes = pack.publicRoutes ?? [];
        if (!Array.isArray(routes) || routes.length > 10 || routes.some((r) => typeof r !== 'string' || !PUBLIC_ROUTE.test(r))) {
            return fail([issue('publicRoutes is at most 10 addresses of the form /api/qd/<plugin>/<name>/ (no query, no wildcard)', 'invalid_public_routes')]);
        }
        let result: ReturnType<typeof checkBlockPack>;
        try {
            result = checkBlockPack(pack);
        } catch (err) {
            return fail([issue(`the pack could not be checked: ${err instanceof Error ? err.message : String(err)}`)]);
        }
        if (result.errors.length) return fail(result.errors);
        const copy: BlockPack = {
            id: pack.id, name: pack.name, blocks: structuredClone(pack.blocks), ...(pack.css ? { css: [...pack.css] } : {}), ...(pack.js ? { js: [...pack.js] } : {}),
            files: pack.files.map((f) => ({ path: f.path, content: typeof f.content === 'string' ? f.content : new Uint8Array(f.content) })), ...(routes.length ? { publicRoutes: [...routes] } : {}),
        };
        this.packs.set(pack.id, { pack: copy, registeredAt: this.o.now().toISOString(), warnings: result.warnings });
        this.revision++;
        this.o.onChange?.();
        return { ok: true, errors: [], warnings: result.warnings };
    }

    /** `site.blocks.unregister(id)`: true when the pack was there. Sites that use its blocks show placeholders and publish with a warning. */
    unregister(id: string): boolean {
        const had = this.packs.delete(id);
        if (had) {
            this.revision++;
            this.o.onChange?.();
        }
        return had;
    }

    /** The registered pack (as held: a copy of what the plugin gave), or undefined. */
    pack(id: string): BlockPack | undefined {
        return this.packs.get(id)?.pack;
    }

    has(id: string): boolean {
        return this.packs.has(id);
    }

    /** The packs as the bundle carries them, sorted by id. */
    bundlePacks(): BlockPack[] {
        return [...this.packs.values()].map((h) => h.pack).sort((a, b) => (a.id < b.id ? -1 : 1));
    }

    /** The public routes a pack's scripts may call (what the page policy puts in `connect-src`); empty for a pack that is not registered. */
    routesOf(id: string): string[] {
        return this.packs.get(id)?.pack.publicRoutes ?? [];
    }

    /** `GET /block-packs`: the packs by id, paged. */
    list(page: number, size: number): { items: BlockPackInfo[]; total: number } {
        const all = [...this.packs.values()].sort((a, b) => (a.pack.id < b.pack.id ? -1 : 1));
        return { items: all.slice((page - 1) * size, page * size).map((h) => this.info(h)), total: all.length };
    }

    get(id: string): BlockPackInfo {
        const held = this.packs.get(id);
        if (!held) throw new SiteError('block pack not found', 404, undefined, 'not_found');
        return this.info(held);
    }

    private info(h: Held): BlockPackInfo {
        const { pack } = h;
        return {
            id: pack.id, name: pack.name,
            blocks: pack.blocks.map((b) => ({ type: b.type, name: b.name, ...(b.description ? { description: b.description } : {}), needsStorage: !!b.needsStorage })),
            scripts: !!pack.js?.length, publicRoutes: pack.publicRoutes ?? [], registeredAt: h.registeredAt, warnings: h.warnings,
        };
    }

    /** `GET /block-packs/{id}/files/{path}`: a stylesheet, script, picture or font of a pack (the templates are never sent). */
    file(id: string, path: string): { contentType: string; bytes: Buffer; hash: string } {
        const held = this.packs.get(id);
        const file = held && isServedThemePath(path) ? held.pack.files.find((f) => f.path === path) : undefined;
        if (!file) throw new SiteError('file not found', 404, undefined, 'not_found');
        const bytes = typeof file.content === 'string' ? Buffer.from(file.content, 'utf8') : Buffer.from(file.content);
        return { contentType: themeContentType(path), bytes, hash: createHash('sha256').update(bytes).digest('hex') };
    }

    /** The text of a pack's script (for the known scripts). */
    scriptText(id: string, path: string): string | undefined {
        const file = this.packs.get(id)?.pack.files.find((f) => f.path === path);
        return file ? textOf(file) : undefined;
    }
}
