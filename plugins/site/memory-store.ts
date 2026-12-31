import {
    BUNDLE_PART_KINDS,
    RevisionConflictError,
    StoreConflictError,
    mediaPatchFeeds,
    siteFeedsDiffer,
    type ActionPressRecord,
    type ActionStats,
    type FormRecord,
    type MediaPatch,
    type MediaRecord,
    type DatasetRecord,
    type MenuRecord,
    type PartRecord,
    type PageRecord,
    type RedirectRecord,
    type RevisionRecord,
    type RoutingEntry,
    type SiteRecord,
    type SubmissionRecord,
    type SubmissionStatus,
    type ThemeFileRecord,
    type ThemeRecord,
    type ThemeTrust,
    type VersionFileRecord,
    type VersionRecord,
} from './model';
import type { PublishCommit, SiteStore } from './store';

const copy = <T>(v: T): T => structuredClone(v);
const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** The site plugin's in-memory store (the default without a database; lost on a restart). */
export class MemorySiteStore implements SiteStore {
    readonly kind = 'memory' as const;
    readonly ready = Promise.resolve();
    private readonly sites = new Map<string, SiteRecord>();
    private readonly pages = new Map<string, PageRecord>();
    private readonly revisions = new Map<string, RevisionRecord>();
    private readonly menus = new Map<string, MenuRecord>();
    private readonly parts = new Map<string, PartRecord>();
    private readonly forms = new Map<string, FormRecord>();
    private readonly submissions = new Map<string, SubmissionRecord>();
    private readonly media = new Map<string, MediaRecord>();
    private readonly versions = new Map<string, VersionRecord>();
    private readonly versionFiles = new Map<string, Map<string, VersionFileRecord>>();
    private readonly versionSources = new Map<string, string>();
    private readonly redirects = new Map<string, RedirectRecord>();
    private readonly datasets = new Map<string, DatasetRecord>();
    private readonly themes = new Map<string, ThemeRecord>();
    private readonly themeFiles = new Map<string, Map<string, ThemeFileRecord>>();
    private presses: ActionPressRecord[] = [];

    // Sites
    async getSite(id: string) {
        const s = this.sites.get(id);
        return s ? copy(s) : undefined;
    }
    async listSites() {
        return [...this.sites.values()].sort((a, b) => byText(a.createdAt, b.createdAt) || byText(a.id, b.id)).map(copy);
    }
    async saveSite(site: SiteRecord, options: { create: boolean; expectedRevision?: number; built?: boolean }) {
        const current = this.sites.get(site.id);
        if (options.create && current) throw new StoreConflictError('site');
        if (!options.create && options.expectedRevision !== undefined && current?.revision !== options.expectedRevision) throw new RevisionConflictError();
        // an ordinary save never writes the publish state (publish and activate own it) nor the source revision (the store raises it)
        if (!current || options.create) {
            this.sites.set(site.id, copy({ ...site, sourceRevision: 0 }));
            return;
        }
        const feeds = !options.built && siteFeedsDiffer(current, site);
        this.sites.set(site.id, copy({ ...site, activeVersionId: current.activeVersionId, sourceRevision: current.sourceRevision + (feeds ? 1 : 0) }));
    }
    async bumpSource(siteIds: string[]) {
        for (const id of siteIds) this.raise(id);
    }
    /** Raises the source revision of a site (a change that feeds its live pages). */
    private raise(siteId: string): void {
        const site = this.sites.get(siteId);
        if (site) site.sourceRevision = (site.sourceRevision ?? 0) + 1;
    }
    async deleteSite(id: string) {
        for (const p of [...this.pages.values()].filter((x) => x.siteId === id)) await this.deletePage(p.id);
        for (const m of [...this.menus.values()].filter((x) => x.siteId === id)) this.menus.delete(m.id);
        for (const m of [...this.parts.values()].filter((x) => x.siteId === id)) this.parts.delete(m.id);
        for (const f of [...this.forms.values()].filter((x) => x.siteId === id)) await this.deleteForm(f.id);
        for (const m of [...this.media.values()].filter((x) => x.siteId === id)) this.media.delete(m.id);
        for (const v of [...this.versions.values()].filter((x) => x.siteId === id)) {
            // the site goes with its versions: no guard about the active one here
            this.versions.delete(v.id);
            this.versionFiles.delete(v.id);
            this.versionSources.delete(v.id);
        }
        for (const r of [...this.redirects.values()].filter((x) => x.siteId === id)) this.redirects.delete(r.id);
        await this.deletePresses(id);
        this.sites.delete(id);
    }
    async routingTable(): Promise<RoutingEntry[]> {
        return [...this.sites.values()].filter((s) => s.activeVersionId).map((s) => ({ siteId: s.id, pathPrefix: s.pathPrefix, hosts: [...s.hosts], ...(s.baseUrl ? { baseUrl: s.baseUrl } : {}), activeVersionId: s.activeVersionId!, ...(s.maintenance ? { maintenance: s.maintenance.message, ...(s.maintenance.retryAfter ? { retryAfter: s.maintenance.retryAfter } : {}) } : {}) }));
    }
    async isolatedHosts() {
        return [...this.sites.values()].filter((s) => s.isolateHost && s.hosts.length > 0).map((s) => ({ siteId: s.id, hosts: [...s.hosts] }));
    }
    async countSites() {
        return this.sites.size;
    }

    // Pages
    async getPage(id: string) {
        const p = this.pages.get(id);
        return p ? copy(p) : undefined;
    }
    async listPages(siteId: string) {
        return [...this.pages.values()]
            .filter((p) => p.siteId === siteId)
            .sort((a, b) => byText(a.parentId, b.parentId) || a.position - b.position || byText(a.slug, b.slug))
            .map(copy);
    }
    async countPages(siteId?: string) {
        return siteId ? [...this.pages.values()].filter((p) => p.siteId === siteId).length : this.pages.size;
    }
    async savePage(page: PageRecord, options: { create: boolean; revision?: RevisionRecord; keepRevisions: number; expectedRevision?: number }) {
        const current = this.pages.get(page.id);
        if (options.create && current) throw new StoreConflictError('page');
        if (!options.create && options.expectedRevision !== undefined && current?.revision !== options.expectedRevision) throw new RevisionConflictError();
        for (const other of this.pages.values()) {
            if (other.id !== page.id && other.siteId === page.siteId && other.parentId === page.parentId && other.slug === page.slug) throw new StoreConflictError('page slug');
        }
        // an ordinary save never writes the publish state (status, published revision and time): publish and unpublish own it
        const merged = current && !options.create ? { ...page, status: current.status, publishedRevision: current.publishedRevision, publishedAt: current.publishedAt } : page;
        this.pages.set(page.id, copy(merged));
        if (options.revision) {
            const r = options.revision;
            this.revisions.set(`${r.pageId}:${r.revision}`, copy(r));
            this.pruneRevisions(merged, options.keepRevisions);
        }
    }
    private pruneRevisions(page: PageRecord, keep: number) {
        const mine = [...this.revisions.values()].filter((r) => r.pageId === page.id).sort((a, b) => b.revision - a.revision);
        for (const r of mine.slice(keep)) if (r.revision !== page.publishedRevision) this.revisions.delete(`${r.pageId}:${r.revision}`);
    }
    async movePages(moves: Array<{ id: string; parentId: string; position: number; touch: boolean }>, updatedAt: string, updatedBy: string | null) {
        // as the SQL store's unique index (site, parent, slug): the whole move or nothing, StoreConflictError('page slug')
        const after = new Map<string, { siteId: string; parentId: string; slug: string }>();
        for (const p of this.pages.values()) after.set(p.id, { siteId: p.siteId, parentId: p.parentId, slug: p.slug });
        for (const m of moves) if (after.has(m.id)) after.get(m.id)!.parentId = m.parentId;
        const seen = new Set<string>();
        for (const q of after.values()) {
            const key = JSON.stringify([q.siteId, q.parentId, q.slug]);
            if (seen.has(key)) throw new StoreConflictError('page slug');
            seen.add(key);
        }
        for (const m of moves) {
            const p = this.pages.get(m.id);
            if (!p) continue;
            p.parentId = m.parentId;
            p.position = m.position;
            if (m.touch) {
                p.updatedAt = updatedAt;
                p.updatedBy = updatedBy;
            }
        }
    }
    async deletePage(id: string) {
        this.pages.delete(id);
        for (const key of [...this.revisions.keys()]) if (key.startsWith(`${id}:`)) this.revisions.delete(key);
    }

    // Revisions
    async listRevisions(pageId: string, skip: number, take: number) {
        const all = [...this.revisions.values()].filter((r) => r.pageId === pageId).sort((a, b) => b.revision - a.revision);
        return { items: all.slice(skip, skip + take).map((r) => ({ revision: r.revision, createdAt: r.createdAt, createdBy: r.createdBy })), total: all.length };
    }
    async getRevision(pageId: string, revision: number) {
        const r = this.revisions.get(`${pageId}:${revision}`);
        return r ? copy(r) : undefined;
    }

    async getRevisions(keys: Array<{ pageId: string; revision: number }>) {
        const out: RevisionRecord[] = [];
        for (const k of keys) {
            const r = this.revisions.get(`${k.pageId}:${k.revision}`);
            if (r) out.push(copy(r));
        }
        return out;
    }

    // Menus
    async listMenus(siteId: string) {
        return [...this.menus.values()].filter((m) => m.siteId === siteId).sort((a, b) => byText(a.name, b.name) || byText(a.id, b.id)).map(copy);
    }
    async getMenu(id: string) {
        const m = this.menus.get(id);
        return m ? copy(m) : undefined;
    }
    async saveMenu(menu: MenuRecord, options: { create: boolean }) {
        if (options.create && this.menus.has(menu.id)) throw new StoreConflictError('menu');
        this.menus.set(menu.id, copy(menu));
        this.raise(menu.siteId);
    }
    async deleteMenu(id: string) {
        const menu = this.menus.get(id);
        this.menus.delete(id);
        if (menu) this.raise(menu.siteId);
    }

    // Parts
    async listParts(siteId: string) {
        return [...this.parts.values()].filter((p) => p.siteId === siteId).sort((a, b) => byText(a.kind, b.kind) || byText(a.name, b.name) || byText(a.id, b.id)).map(copy);
    }
    async getPart(id: string) {
        const p = this.parts.get(id);
        return p ? copy(p) : undefined;
    }
    async savePart(part: PartRecord, options: { create: boolean; expectedRevision?: number }) {
        const current = this.parts.get(part.id);
        if (options.create && current) throw new StoreConflictError('part');
        if (!options.create && options.expectedRevision !== undefined && current?.revision !== options.expectedRevision) throw new RevisionConflictError();
        this.parts.set(part.id, copy(part));
        // only the kinds the engine renders feed pages; `snippet` and `template` are library items for the editor
        if ((BUNDLE_PART_KINDS as readonly string[]).includes(part.kind)) this.raise(part.siteId);
    }
    async deletePart(id: string) {
        const part = this.parts.get(id);
        this.parts.delete(id);
        if (part && (BUNDLE_PART_KINDS as readonly string[]).includes(part.kind)) this.raise(part.siteId);
    }

    // Forms and submissions
    async listForms(siteId: string) {
        return [...this.forms.values()].filter((f) => f.siteId === siteId).sort((a, b) => byText(a.name, b.name) || byText(a.id, b.id)).map(copy);
    }
    async getForm(id: string) {
        const f = this.forms.get(id);
        return f ? copy(f) : undefined;
    }
    async saveForm(form: FormRecord, options: { create: boolean }) {
        if (options.create && this.forms.has(form.id)) throw new StoreConflictError('form');
        this.forms.set(form.id, copy(form));
    }
    async deleteForm(id: string) {
        this.forms.delete(id);
        for (const s of [...this.submissions.values()]) if (s.formId === id) this.submissions.delete(s.id);
    }
    async submissionCounts(formIds: string[]) {
        const out: Record<string, { total: number; new: number }> = {};
        for (const id of formIds) out[id] = { total: 0, new: 0 };
        for (const s of this.submissions.values()) {
            const c = out[s.formId];
            if (!c) continue;
            c.total++;
            if (s.status === 'new') c.new++;
        }
        return out;
    }
    async newSubmissionCount() {
        return [...this.submissions.values()].filter((s) => s.status === 'new').length;
    }
    async getSubmission(id: string) {
        const s = this.submissions.get(id);
        return s ? copy(s) : undefined;
    }
    async saveSubmission(submission: SubmissionRecord) {
        this.submissions.set(submission.id, copy(submission));
    }
    async setSubmissionStatus(id: string, status: SubmissionStatus) {
        const s = this.submissions.get(id);
        if (s) s.status = status;
    }
    async deleteSubmission(id: string) {
        this.submissions.delete(id);
    }
    async setSubmissionData(id: string, data: Record<string, string | boolean>) {
        const s = this.submissions.get(id);
        if (s) s.data = { ...data };
    }
    async listSubmissions(formId: string, status: SubmissionStatus | SubmissionStatus[] | undefined, skip: number, take: number) {
        const wanted = status === undefined ? undefined : Array.isArray(status) ? status : [status];
        const all = [...this.submissions.values()].filter((s) => s.formId === formId && (!wanted || wanted.includes(s.status))).sort((a, b) => byText(b.createdAt, a.createdAt) || byText(b.id, a.id));
        return { items: all.slice(skip, skip + take).map(copy), total: all.length };
    }
    async allSubmissions(formId: string) {
        return [...this.submissions.values()].filter((s) => s.formId === formId).sort((a, b) => byText(a.createdAt, b.createdAt) || byText(a.id, b.id)).map(copy);
    }
    async submissionsAfter(formId: string, after: { createdAt: string; id: string } | undefined, take: number) {
        return [...this.submissions.values()].filter((s) => s.formId === formId).sort((a, b) => byText(a.createdAt, b.createdAt) || byText(a.id, b.id)).map(copy).filter((s) => !after || s.createdAt > after.createdAt || (s.createdAt === after.createdAt && s.id > after.id)).slice(0, take);
    }
    async countSubmissionsByIp(formId: string, ipHash: string, since: string) {
        return [...this.submissions.values()].filter((s) => s.formId === formId && s.ipHash === ipHash && s.createdAt >= since).length;
    }
    private readonly counters = new Map<string, { pressed: number; refused: number; lastPressedAt: string | null; lastRefusedAt: string | null; reason: string | null }>();
    private counterOf(siteId: string, actionId: string) {
        const key = `${siteId}\n${actionId}`;
        let c = this.counters.get(key);
        if (!c) this.counters.set(key, (c = { pressed: 0, refused: 0, lastPressedAt: null, lastRefusedAt: null, reason: null }));
        return c;
    }
    async addPress(press: ActionPressRecord) {
        this.presses.push(copy(press));
        const c = this.counterOf(press.siteId, press.actionId);
        c.pressed++;
        c.lastPressedAt = press.at;
    }
    async addRefusals(siteId: string, actionId: string, count: number, at: string, reason: string) {
        const c = this.counterOf(siteId, actionId);
        c.refused += count;
        c.lastRefusedAt = at;
        c.reason = reason;
    }
    async pressStats(siteId: string, actionId: string, since7Days: string): Promise<ActionStats> {
        const c = this.counters.get(`${siteId}\n${actionId}`);
        return {
            total: c?.pressed ?? 0,
            last7Days: this.presses.filter((p) => p.siteId === siteId && p.actionId === actionId && p.at >= since7Days).length,
            lastAt: c?.lastPressedAt ?? null,
            refused: c?.refused ?? 0,
            lastRefused: c?.lastRefusedAt ? { at: c.lastRefusedAt, reason: c.reason ?? 'refused' } : null,
        };
    }
    async deletePresses(siteId: string, actionId?: string) {
        this.presses = this.presses.filter((p) => !(p.siteId === siteId && (actionId === undefined || p.actionId === actionId)));
        for (const key of [...this.counters.keys()]) if (key.startsWith(`${siteId}\n`) && (actionId === undefined || key === `${siteId}\n${actionId}`)) this.counters.delete(key);
    }
    async purgePresses(before: string) {
        this.presses = this.presses.filter((p) => p.at >= before);
    }
    async purgeSubmissions(formId: string, before: string) {
        let n = 0;
        for (const s of [...this.submissions.values()]) {
            if (s.formId === formId && s.createdAt < before && s.status !== 'approved') {
                this.submissions.delete(s.id);
                n++;
            }
        }
        return n;
    }

    // Media
    async getMedia(id: string) {
        const m = this.media.get(id);
        return m ? copy(m) : undefined;
    }
    async getMediaByPath(siteId: string, path: string) {
        const m = [...this.media.values()].find((x) => x.siteId === siteId && x.path === path);
        return m ? copy(m) : undefined;
    }
    async mediaAtPaths(paths: string[]) {
        const wanted = new Set(paths);
        return [...this.media.values()].filter((m) => wanted.has(m.path)).map(copy);
    }
    async mediaUnder(folder: string) {
        const prefix = folder.endsWith('/') ? folder : `${folder}/`;
        return [...this.media.values()].filter((m) => m.path === folder || m.path.startsWith(prefix)).map(copy);
    }
    async patchMedia(id: string, patch: MediaPatch) {
        const m = this.media.get(id);
        if (!m) return;
        this.media.set(id, { ...m, ...patch });
        // a replaced file (other bytes) or a moved one (other address) changes the pages that show it; a new alt text or a rename of the display name does not
        if (mediaPatchFeeds(m, patch)) this.raise(m.siteId);
    }
    async listMedia(siteId: string, q: string | undefined, skip: number, take: number) {
        const needle = q?.toLowerCase();
        const all = [...this.media.values()]
            .filter((m) => m.siteId === siteId && (!needle || m.fileName.toLowerCase().includes(needle) || m.alt.toLowerCase().includes(needle)))
            .sort((a, b) => byText(b.createdAt, a.createdAt) || byText(b.id, a.id));
        return { items: all.slice(skip, skip + take).map(copy), total: all.length };
    }
    async allMedia(siteId: string) {
        return [...this.media.values()].filter((m) => m.siteId === siteId).map(copy);
    }
    async saveMedia(media: MediaRecord, options: { create: boolean }) {
        if (options.create && this.media.has(media.id)) throw new StoreConflictError('media');
        if ([...this.media.values()].some((m) => m.id !== media.id && m.siteId === media.siteId && m.path === media.path)) throw new StoreConflictError('media path');
        const was = this.media.get(media.id);
        this.media.set(media.id, copy(media));
        if (was && mediaPatchFeeds(was, media)) this.raise(media.siteId);
    }
    async getDataset(id: string) {
        const d = this.datasets.get(id);
        return d ? copy(d) : undefined;
    }
    async allDatasets() {
        return [...this.datasets.values()].sort((a, b) => byText(a.name, b.name) || byText(a.id, b.id)).map(copy);
    }
    async listDatasets(skip: number, take: number) {
        const all = await this.allDatasets();
        return { items: all.slice(skip, skip + take), total: all.length };
    }
    async saveDataset(d: DatasetRecord, options: { create: boolean }) {
        if (options.create && this.datasets.has(d.id)) throw new StoreConflictError('dataset');
        this.datasets.set(d.id, copy(d));
    }
    async deleteDataset(id: string) {
        this.datasets.delete(id);
    }
    async deleteMedia(id: string) {
        this.media.delete(id);
    }

    // Themes
    async getTheme(id: string) {
        const t = this.themes.get(id);
        return t ? copy(t) : undefined;
    }
    async listThemes(q: string | undefined, skip: number, take: number) {
        const needle = q?.trim().toLowerCase();
        const all = [...this.themes.values()]
            .filter((t) => !needle || [t.id, t.name, t.author, t.description].some((x) => x.toLowerCase().includes(needle)))
            .sort((a, b) => byText(a.name, b.name) || byText(a.id, b.id));
        return { items: all.slice(skip, skip + take).map(copy), total: all.length };
    }
    async allThemes() {
        return [...this.themes.values()].sort((a, b) => byText(a.name, b.name) || byText(a.id, b.id)).map(copy);
    }
    async listThemeFiles(themeId: string) {
        return [...(this.themeFiles.get(themeId)?.values() ?? [])].sort((a, b) => byText(a.path, b.path)).map(({ content: _content, ...rest }) => ({ ...rest }));
    }
    async getThemeFile(themeId: string, path: string) {
        const f = this.themeFiles.get(themeId)?.get(path);
        return f ? copy(f) : undefined;
    }
    async readThemeFiles(themeId: string) {
        return [...(this.themeFiles.get(themeId)?.values() ?? [])].sort((a, b) => byText(a.path, b.path)).map(copy);
    }
    async saveTheme(theme: ThemeRecord, files: ThemeFileRecord[], options: { replace: boolean }) {
        if (!options.replace && this.themes.has(theme.id)) throw new StoreConflictError('theme');
        if (new Set(files.map((f) => f.path)).size !== files.length) throw new StoreConflictError('theme file');
        const replaced = this.themes.has(theme.id);
        this.themes.set(theme.id, copy(theme));
        this.themeFiles.set(theme.id, new Map(files.map((f) => [f.path, copy(f)])));
        // a theme is global: the sites that use it get other files (its own update, an upload over it)
        if (replaced) this.bumpThemeUsers(theme.id);
    }
    private bumpThemeUsers(themeId: string): void {
        for (const s of this.sites.values()) if (s.themeId === themeId) this.raise(s.id);
    }
    async setThemeTrust(id: string, trust: ThemeTrust) {
        const t = this.themes.get(id);
        if (!t) return false;
        const changed = (t.trust?.trusted === true) !== (trust.trusted === true);
        t.trust = { ...trust };
        // a change of the trust changes whether the theme's scripts run, so the pages
        if (changed && t.hasScripts) this.bumpThemeUsers(id);
        return true;
    }
    async deleteTheme(id: string, options: { unlessUsed?: boolean } = {}) {
        if (options.unlessUsed && [...this.sites.values()].some((s) => s.themeId === id)) return false;
        this.themes.delete(id);
        this.themeFiles.delete(id);
        return true;
    }
    async sitesUsingTheme(themeId: string) {
        return [...this.sites.values()].filter((s) => s.themeId === themeId).sort((a, b) => byText(a.name, b.name) || byText(a.id, b.id)).map((s) => ({ id: s.id, name: s.name }));
    }
    async themeUsage() {
        const usage: Record<string, number> = {};
        for (const s of this.sites.values()) if (s.themeId) usage[s.themeId] = (usage[s.themeId] ?? 0) + 1;
        return usage;
    }

    // Versions
    async getVersion(id: string) {
        const v = this.versions.get(id);
        return v ? copy(v) : undefined;
    }
    async listVersions(siteId: string, skip: number, take: number) {
        const all = [...this.versions.values()].filter((v) => v.siteId === siteId && v.kind !== 'text').sort((a, b) => b.number - a.number);
        return { items: all.slice(skip, skip + take).map(copy), total: all.length };
    }
    async findTextVariant(baseId: string) {
        const v = [...this.versions.values()].find((x) => x.kind === 'text' && x.baseId === baseId);
        return v ? copy(v) : undefined;
    }
    async lastVersionNumber(siteId: string) {
        return Math.max(0, ...[...this.versions.values()].filter((v) => v.siteId === siteId).map((v) => v.number));
    }
    async getVersionFile(versionId: string, path: string) {
        const f = this.versionFiles.get(versionId)?.get(path);
        return f ? copy(f) : undefined;
    }
    async listVersionFiles(versionId: string) {
        return [...(this.versionFiles.get(versionId)?.values() ?? [])].sort((a, b) => byText(a.path, b.path)).map(copy);
    }
    async getVersionSource(id: string) {
        return this.versionSources.get(id);
    }
    async deleteVersion(id: string) {
        if ([...this.sites.values()].some((s) => s.activeVersionId === id)) throw new StoreConflictError('active version');
        this.versions.delete(id);
        this.versionFiles.delete(id);
        this.versionSources.delete(id);
    }
    async setActiveVersion(siteId: string, versionId: string | null, updatedAt: string) {
        const s = this.sites.get(siteId);
        if (s) {
            s.activeVersionId = versionId;
            s.updatedAt = updatedAt;
        }
    }
    async commitPublish(c: PublishCommit) {
        const site = this.sites.get(c.siteId);
        if (!site) throw new StoreConflictError('site');
        if ([...this.versions.values()].some((v) => v.siteId === c.siteId && v.number === c.version.number)) throw new StoreConflictError('version number');
        if (this.versions.has(c.version.id)) throw new StoreConflictError('version file');
        if (new Set(c.files.map((f) => f.path)).size !== c.files.length) throw new StoreConflictError('version file');
        for (const p of c.publish) {
            const page = this.pages.get(p.pageId);
            if (page) Object.assign(page, { status: 'published', publishedRevision: p.revision, publishedAt: p.at });
        }
        for (const id of c.unpublish) {
            const page = this.pages.get(id);
            if (page) Object.assign(page, { status: 'draft', publishedRevision: null, publishedAt: null });
        }
        if (c.replaceVersionId) {
            this.versions.delete(c.replaceVersionId);
            this.versionFiles.delete(c.replaceVersionId);
            this.versionSources.delete(c.replaceVersionId);
        }
        this.versions.set(c.version.id, copy(c.version));
        this.versionFiles.set(c.version.id, new Map(c.files.map((f) => [f.path, copy(f)])));
        if (c.source !== undefined) this.versionSources.set(c.version.id, c.source);
        site.activeVersionId = c.version.id;
        site.updatedAt = c.version.createdAt;
        for (const id of c.redirectIdsToDelete) this.redirects.delete(id);
        for (const r of c.redirectsToSave) {
            for (const other of [...this.redirects.values()]) if (other.siteId === r.siteId && other.fromPath === r.fromPath && other.id !== r.id) this.redirects.delete(other.id);
            this.redirects.set(r.id, copy(r));
        }
        // only the publishes count; a pruned publish takes its text variant with it (never the active one, nor the publish an active variant descends from)
        const mine = [...this.versions.values()].filter((v) => v.siteId === c.siteId && v.kind !== 'text').sort((a, b) => b.number - a.number);
        const active = this.versions.get(site.activeVersionId ?? '');
        const keep = new Set([site.activeVersionId, active?.baseId]);
        const pruned: string[] = [];
        for (const v of mine.slice(c.keepVersions)) {
            if (keep.has(v.id)) continue;
            for (const x of [v, ...[...this.versions.values()].filter((t) => t.kind === 'text' && t.baseId === v.id)]) {
                this.versions.delete(x.id);
                this.versionFiles.delete(x.id);
                this.versionSources.delete(x.id);
                pruned.push(x.id);
            }
        }
        return pruned;
    }

    // Redirects
    async listRedirects(siteId: string, skip: number, take: number) {
        const all = [...this.redirects.values()].filter((r) => r.siteId === siteId).sort((a, b) => byText(a.fromPath, b.fromPath));
        return { items: all.slice(skip, skip + take).map(copy), total: all.length };
    }
    async allRedirects(siteId: string) {
        return [...this.redirects.values()].filter((r) => r.siteId === siteId).map(copy);
    }
    async getRedirect(id: string) {
        const r = this.redirects.get(id);
        return r ? copy(r) : undefined;
    }
    async findRedirect(siteId: string, fromPath: string) {
        const r = [...this.redirects.values()].find((x) => x.siteId === siteId && x.fromPath === fromPath);
        return r ? copy(r) : undefined;
    }
    async saveRedirect(redirect: RedirectRecord) {
        if ([...this.redirects.values()].some((r) => r.siteId === redirect.siteId && r.fromPath === redirect.fromPath && r.id !== redirect.id)) throw new StoreConflictError('redirect');
        this.redirects.set(redirect.id, copy(redirect));
    }
    async deleteRedirect(id: string) {
        this.redirects.delete(id);
    }
}
