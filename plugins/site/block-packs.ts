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

/** The most public routes a pack names (the engine's own limit). */
export const MAX_PACK_ROUTES = 8;
const OWNER = /^[a-z][a-z0-9-]{1,39}$/;
/** A pack route is under the anonymous prefix of its own plugin, `/api/qd/<plugin>/public/`: letters, digits and `._~-`, no query, no `..`, no `*`. */
const publicRoute = (owner: string) => new RegExp(`^/api/qd/${owner}/public(/[A-Za-z0-9._~-]{1,64}){0,6}/?$`);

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
    /** The plugin that registered the pack (its id; `registered by` in the administrator's list). */
    plugin: string;
    /** Switched off by the administrator (setting `disabledBlockPacks`): its blocks are placeholders and its scripts do not run. */
    disabled: boolean;
    registeredAt: string;
    warnings: PackageIssue[];
}

interface Held {
    pack: BlockPack;
    owner: string;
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

    constructor(
        private readonly o: {
            now: () => Date;
            warn: (message: string) => void;
            onChange?: () => void;
            /** Whether an installed theme has this id (a pack and a theme never share one: their block types share the prefix). */
            hasTheme?: (id: string) => boolean;
            /** The capabilities a plugin the server loaded declared (undefined: not loaded by the server, the host's own code). */
            capabilitiesOf?: (plugin: string) => string[] | undefined;
            /** The ids the administrator switched off (read on every use, so a change is effective at once), and how to save a change. */
            disabled?: () => string[];
            saveDisabled?: (ids: string[]) => Promise<void> | void;
        },
    ) {}
    private readonly off = new Set<string>();

    /** Whether the administrator switched the pack off. */
    isDisabled(id: string): boolean {
        return (this.o.disabled ? this.o.disabled() : [...this.off]).includes(id);
    }

    /** Switches a pack off or on (the setting `disabledBlockPacks`); the pack need not be registered at the moment. */
    async setDisabled(id: string, disabled: boolean): Promise<void> {
        const now = new Set(this.o.disabled ? this.o.disabled() : this.off);
        if (disabled) now.add(id);
        else now.delete(id);
        if (this.o.saveDisabled) await this.o.saveDisabled([...now].sort());
        else {
            this.off.clear();
            for (const x of now) this.off.add(x);
        }
        this.revision++;
        this.o.onChange?.();
    }

    /**
     * `site.blocks.register(pack, plugin?)`: checks the pack with the engine and holds it (the same plugin registering the same id again replaces it). `plugin` is the id of the
     * registering plugin. A plugin the loader initialised gets `site.blocks` bound to its own identity (`boundPluginServices`): the owner is then the loader's word and an argument
     * of the plugin is ignored. A host that registers in code names the owner itself (default: the first part of the pack id, up to the first `-`). The pack id must be that id or start with `<plugin>-`, its `publicRoutes` must be
     * under `/api/qd/<plugin>/public/`, and a pack held for another plugin is never replaced. A bad pack is refused, its errors are logged and returned; this never throws,
     * so a plugin that registers a bad pack still loads. The pack is copied (known properties only): a later change of the object the plugin kept changes nothing here.
     */
    register(pack: BlockPack, plugin?: string): RegisterResult {
        const fail = (errors: PackageIssue[]): RegisterResult => {
            this.o.warn(`site: the block pack ${String((pack as { id?: unknown })?.id).slice(0, 60)} was refused: ${errors.map((e) => `${e.path}: ${e.message}`).join('; ').slice(0, 1000)}`);
            return { ok: false, errors, warnings: [] };
        };
        const issue = (message: string, code = 'invalid_pack'): PackageIssue => ({ path: 'pack', code, message });
        try {
            if (!pack || typeof pack !== 'object' || typeof pack.id !== 'string') return fail([issue('the pack must be an object with an id')]);
            const owner = plugin ?? pack.id.split('-')[0];
            if (!OWNER.test(owner)) return fail([issue('the plugin id is [a-z][a-z0-9-]{1,39}', 'invalid_plugin')]);
            if (pack.id !== owner && !pack.id.startsWith(`${owner}-`)) return fail([issue(`the pack id must be the plugin id "${owner}" or start with "${owner}-"`, 'invalid_pack_id')]);
            // a pack with scripts runs code in the visitors' browsers: the plugin must have declared `visitor-scripts` (a pack without scripts: `site-blocks`)
            const declared = this.o.capabilitiesOf?.(owner);
            if (declared) {
                const missing = [...(pack.js?.length ? ['visitor-scripts'] : []), 'site-blocks'].filter((c) => !declared.includes(c));
                if (missing.length) return fail([issue(`the plugin "${owner}" did not declare the capabilit${missing.length === 1 ? 'y' : 'ies'} ${missing.join(', ')} (capabilities in its plugin entry): its block pack is refused`, 'capability_missing')]);
            }
            const held = this.packs.get(pack.id);
            if (held && held.owner !== owner) return fail([issue(`the pack id "${pack.id}" is held by the plugin "${held.owner}"`, 'pack_id_taken')]);
            if (this.o.hasTheme?.(pack.id)) return fail([issue(`a theme with the id "${pack.id}" is installed: a pack and a theme cannot share an id`, 'pack_id_is_theme')]);
            if (!held && this.packs.size >= MAX_BLOCK_PACKS) return fail([issue(`at most ${MAX_BLOCK_PACKS} block packs`, 'too_many_packs')]);
            const routes = pack.publicRoutes ?? [];
            const pattern = publicRoute(owner);
            if (!Array.isArray(routes) || routes.length > MAX_PACK_ROUTES || routes.some((r) => typeof r !== 'string' || !pattern.test(r) || r.split('/').some((seg) => seg === '.' || seg === '..'))) {
                return fail([issue(`publicRoutes is at most ${MAX_PACK_ROUTES} addresses under /api/qd/${owner}/public/ (no query, no wildcard)`, 'invalid_public_routes')]);
            }
            const result = checkBlockPack(pack);
            if (result.errors.length) return fail(result.errors);
            const known = ['type', 'name', 'category', 'icon', 'description', 'template', 'container', 'needsStorage'] as const;
            const copy: BlockPack = {
                id: pack.id, name: pack.name,
                blocks: pack.blocks.map((b) => ({ ...Object.fromEntries(known.filter((k) => b[k] !== undefined).map((k) => [k, b[k]])), fields: structuredClone(b.fields) }) as BlockPack['blocks'][number]),
                ...(pack.css ? { css: [...pack.css] } : {}), ...(pack.js ? { js: [...pack.js] } : {}),
                files: pack.files.map((f) => ({ path: f.path, content: typeof f.content === 'string' ? f.content : new Uint8Array(f.content) })), ...(routes.length ? { publicRoutes: [...routes] } : {}),
            };
            if (held && packHash(held.pack) !== packHash(copy)) this.o.warn(`site: the block pack "${pack.id}" of the plugin "${owner}" was replaced by a new version of itself (pages built with the old one need a publish)`);
            this.packs.set(pack.id, { pack: copy, owner, registeredAt: this.o.now().toISOString(), warnings: result.warnings });
            this.revision++;
            this.o.onChange?.();
            return { ok: true, errors: [], warnings: result.warnings };
        } catch (err) {
            return fail([issue(`the pack could not be read: ${err instanceof Error ? err.message : String(err)}`)]);
        }
    }

    /** `site.blocks.unregister(id)`: true when the pack was there. Sites that use its blocks show placeholders and publish with a warning. */
    unregister(id: string, plugin?: string): boolean {
        // a plugin the loader bound removes only its own packs
        if (plugin !== undefined && this.packs.get(id)?.owner !== plugin) return false;
        const had = this.packs.delete(id);
        if (had) {
            this.revision++;
            this.o.onChange?.();
        }
        return had;
    }

    /** The registered pack (as held: a copy of what the plugin gave), or undefined. */
    pack(id: string): BlockPack | undefined {
        return this.isDisabled(id) ? undefined : this.packs.get(id)?.pack;
    }

    /** Whether the pack is registered and not switched off (its script may run, its blocks are offered). */
    has(id: string): boolean {
        return this.packs.has(id) && !this.isDisabled(id);
    }

    /**
     * A gate for the public routes a plugin declares for its pack (`publicRoutes`): `(req, res, next)` answers 404 while the pack is not registered or is switched off
     * (Settings, Plugin blocks), else goes on. A plugin puts it in front of its own handler (or tests `has` in its own `enabled` hook): the site plugin decides, the plugin's route obeys.
     */
    gate(id: string): (req: unknown, res: { status(code: number): { json(body: unknown): unknown } }, next: () => void) => void {
        return (_req, res, next) => (this.has(id) ? next() : void res.status(404).json({ error: 'not found' }));
    }

    /** Whether a plugin has registered the pack (switched off or not). */
    registered(id: string): boolean {
        return this.packs.has(id);
    }

    /** The packs as the bundle carries them, sorted by id. */
    bundlePacks(): BlockPack[] {
        return [...this.packs.values()].filter((h) => !this.isDisabled(h.pack.id)).map((h) => h.pack).sort((a, b) => (a.id < b.id ? -1 : 1));
    }

    /** The public routes a pack's scripts may call (what the page policy puts in `connect-src`); empty for a pack that is not registered. */
    routesOf(id: string): string[] {
        return this.has(id) ? (this.packs.get(id)?.pack.publicRoutes ?? []) : [];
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
            scripts: !!pack.js?.length, publicRoutes: pack.publicRoutes ?? [], plugin: h.owner, disabled: this.isDisabled(pack.id), registeredAt: h.registeredAt, warnings: h.warnings,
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

    /** The hashes (first 20 hex characters of SHA-256) of the scripts of a registered pack that is on: a page may link only these. */
    scriptHashes(id: string): Set<string> {
        const held = this.has(id) ? this.packs.get(id) : undefined;
        const out = new Set<string>();
        for (const path of held?.pack.js ?? []) {
            const file = held!.pack.files.find((f) => f.path === path);
            if (file) out.add(createHash('sha256').update(textOf(file), 'utf8').digest('hex').slice(0, 20));
        }
        return out;
    }

    /** The text of a pack's script (for the known scripts). */
    scriptText(id: string, path: string): string | undefined {
        const file = this.packs.get(id)?.pack.files.find((f) => f.path === path);
        return file ? textOf(file) : undefined;
    }
}
