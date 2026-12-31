import type {
    ActionPressRecord,
    ActionStats,
    FormRecord,
    MediaPatch,
    MediaRecord,
    MenuRecord,
    PageRecord,
    PartRecord,
    RedirectRecord,
    RevisionRecord,
    DatasetRecord,
    RoutingEntry,
    SiteRecord,
    SubmissionRecord,
    SubmissionStatus,
    ThemeFileRecord,
    ThemeRecord,
    VersionFileRecord,
    ThemeTrust,
    VersionRecord,
} from './model';

/** What the publish transaction writes together (see "Publishing" in the spec). */
export interface PublishCommit {
    siteId: string;
    version: VersionRecord;
    files: VersionFileRecord[];
    /** The pages whose state changes: published at their current revision (`published`) or back to drafts. */
    publish: Array<{ pageId: string; revision: number; at: string }>;
    unpublish: string[];
    /** Redirects saved (an existing row of the same `fromPath` is replaced) and removed in the same transaction. */
    redirectsToSave: RedirectRecord[];
    redirectIdsToDelete: string[];
    /** The bundle the version was built from (JSON, without the theme's files): a text change builds the live site again from it, with nothing else new. */
    source?: string;
    /** Versions beyond this count (newest first, publishes only) are deleted with their text variants, never the active one. */
    keepVersions: number;
    /** A text version this one replaces (deleted in the same transaction). */
    replaceVersionId?: string;
}

/** The site plugin's storage: an in-memory one (tests, the demo) or a database's tables. */
export interface SiteStore {
    readonly kind: 'memory' | 'database';
    readonly ready: Promise<void>;

    // Sites
    getSite(id: string): Promise<SiteRecord | undefined>;
    listSites(): Promise<SiteRecord[]>;
    /**
     * Inserts (`create`) or updates; an update with `expectedRevision` only applies when the stored revision is that one, else throws RevisionConflictError. The record's `sourceRevision`
     * is never written: the store keeps its own and raises it in the same transaction when the update changes a field of `SITE_FEED_FIELDS`, unless `built` says the change is already in
     * the version being published (an address change made with a publish).
     */
    saveSite(site: SiteRecord, options: { create: boolean; expectedRevision?: number; built?: boolean }): Promise<void>;
    /** The sites whose hosts answer only the site (`isolateHost` on and at least one host), live or not. */
    isolatedHosts(): Promise<Array<{ siteId: string; hosts: string[] }>>;
    /** Raises `sourceRevision` of the sites (a change the store cannot see: a block pack switched on or off). */
    bumpSource(siteIds: string[]): Promise<void>;
    /** Removes the site and every row it owns. */
    deleteSite(id: string): Promise<void>;
    /** The sites that have an active version, for the serving handler. */
    routingTable(): Promise<RoutingEntry[]>;
    countSites(): Promise<number>;

    // Pages
    getPage(id: string): Promise<PageRecord | undefined>;
    /** Every page of the site, ordered by parent, position, slug. Not limited by the query: creating a page is refused at `LIMITS.maxPagesPerSite` (2000), which bounds it. */
    listPages(siteId: string): Promise<PageRecord[]>;
    countPages(siteId?: string): Promise<number>;
    /**
     * Writes the page and, with `revision`, its revision (older ones beyond `keepRevisions` are dropped, the published one stays).
     * With `expectedRevision` the update only applies when the stored revision is that one (else RevisionConflictError).
     * A second page with the same (site, parent, slug) throws StoreConflictError.
     */
    savePage(page: PageRecord, options: { create: boolean; revision?: RevisionRecord; keepRevisions: number; expectedRevision?: number }): Promise<void>;
    /** Sets parent and position of several pages in one transaction (a move renumbers the siblings). Two pages of one parent with the same slug afterwards: StoreConflictError('page slug'), nothing moved. */
    movePages(moves: Array<{ id: string; parentId: string; position: number; touch: boolean }>, updatedAt: string, updatedBy: string | null): Promise<void>;
    deletePage(id: string): Promise<void>;

    // Revisions
    listRevisions(pageId: string, skip: number, take: number): Promise<{ items: Array<Pick<RevisionRecord, 'revision' | 'createdAt' | 'createdBy'>>; total: number }>;
    getRevision(pageId: string, revision: number): Promise<RevisionRecord | undefined>;
    /** Several revisions at once (one query per chunk of at most 200 keys on SQL): the ones that exist, in no set order. */
    getRevisions(keys: Array<{ pageId: string; revision: number }>): Promise<RevisionRecord[]>;

    // Menus
    listMenus(siteId: string): Promise<MenuRecord[]>;
    getMenu(id: string): Promise<MenuRecord | undefined>;
    saveMenu(menu: MenuRecord, options: { create: boolean }): Promise<void>;
    deleteMenu(id: string): Promise<void>;

    // Parts
    listParts(siteId: string): Promise<PartRecord[]>;
    getPart(id: string): Promise<PartRecord | undefined>;
    /** With `expectedRevision` the update only applies when the stored revision is that one (else RevisionConflictError). */
    savePart(part: PartRecord, options: { create: boolean; expectedRevision?: number }): Promise<void>;
    deletePart(id: string): Promise<void>;

    // Forms and submissions
    listForms(siteId: string): Promise<FormRecord[]>;
    getForm(id: string): Promise<FormRecord | undefined>;
    saveForm(form: FormRecord, options: { create: boolean }): Promise<void>;
    /** Removes the form and its submissions. */
    deleteForm(id: string): Promise<void>;
    /** Submissions per form: all and `new`. */
    submissionCounts(formIds: string[]): Promise<Record<string, { total: number; new: number }>>;
    newSubmissionCount(): Promise<number>;
    getSubmission(id: string): Promise<SubmissionRecord | undefined>;
    saveSubmission(submission: SubmissionRecord): Promise<void>;
    setSubmissionStatus(id: string, status: SubmissionStatus): Promise<void>;
    deleteSubmission(id: string): Promise<void>;
    /** `status` may be a list: the submissions in any of them. */
    listSubmissions(formId: string, status: SubmissionStatus | SubmissionStatus[] | undefined, skip: number, take: number): Promise<{ items: SubmissionRecord[]; total: number }>;
    /** Replaces the values of a submission (the fields a flow sets). */
    setSubmissionData(id: string, data: Record<string, string | boolean>): Promise<void>;
    /** Every submission of the form, oldest first (CSV export). */
    allSubmissions(formId: string): Promise<SubmissionRecord[]>;
    /** The submissions of a form oldest first, one page after the given position (`createdAt`, `id`; none: from the start): what an export reads in pages. */
    submissionsAfter(formId: string, after: { createdAt: string; id: string } | undefined, take: number): Promise<SubmissionRecord[]>;
    /** Submissions of the form from this hashed address since `since` (any status). */
    countSubmissionsByIp(formId: string, ipHash: string, since: string): Promise<number>;
    // Presses of action buttons: accepted ones are rows (the last 7 days are counted from them), refusals only move a counter row of the action
    /** Stores an accepted press and counts it in the action's counters (`total`, `lastAt`). */
    addPress(press: ActionPressRecord): Promise<void>;
    /** Adds `count` refused presses to the action's counters (`lastRefused` is `at` and `reason`). One row per action, updated in place. */
    addRefusals(siteId: string, actionId: string, count: number, at: string, reason: string): Promise<void>;
    /** The counters of an action: from its counter row, and the accepted presses since `since7Days` (a count by the index, never a scan of refusals). */
    pressStats(siteId: string, actionId: string, since7Days: string): Promise<ActionStats>;
    /** Removes the counters and the presses of an action, or of the whole site. */
    deletePresses(siteId: string, actionId?: string): Promise<void>;
    /** Removes the accepted presses older than `before` (the counters stay). */
    purgePresses(before: string): Promise<void>;
    /** Removes the form's submissions created before `before`, except the approved ones (they are published content); returns how many. */
    purgeSubmissions(formId: string, before: string): Promise<number>;

    // Media (links to files of the filesystem plugin; the bytes stay there)
    getMedia(id: string): Promise<MediaRecord | undefined>;
    /** The link of the site to the file at `path`, if there is one. */
    getMediaByPath(siteId: string, path: string): Promise<MediaRecord | undefined>;
    /** The links (of every site) to these paths. */
    mediaAtPaths(paths: string[]): Promise<MediaRecord[]>;
    /** The links (of every site) to the files at `folder` or below it. */
    mediaUnder(folder: string): Promise<MediaRecord[]>;
    listMedia(siteId: string, q: string | undefined, skip: number, take: number): Promise<{ items: MediaRecord[]; total: number }>;
    /** Every media of the site (for the bundle and the usage checks; at most a few thousand). */
    allMedia(siteId: string): Promise<MediaRecord[]>;
    /** Changes only the file facts of a link (path, name, type, etag, size, dimensions); never the alt text. */
    patchMedia(id: string, patch: MediaPatch): Promise<void>;
    saveMedia(media: MediaRecord, options: { create: boolean }): Promise<void>;
    deleteMedia(id: string): Promise<void>;

    // Data sets (global, not per site)
    getDataset(id: string): Promise<DatasetRecord | undefined>;
    listDatasets(skip: number, take: number): Promise<{ items: DatasetRecord[]; total: number }>;
    allDatasets(): Promise<DatasetRecord[]>;
    /** A new data set with an id that exists throws StoreConflictError. */
    saveDataset(dataset: DatasetRecord, options: { create: boolean }): Promise<void>;
    deleteDataset(id: string): Promise<void>;

    // Themes (installed packages: global, not per site)
    getTheme(id: string): Promise<ThemeRecord | undefined>;
    /** Installed themes ordered by name then id; `q` matches id, name, author or description (case-insensitive). */
    listThemes(q: string | undefined, skip: number, take: number): Promise<{ items: ThemeRecord[]; total: number }>;
    /** Every installed theme (the bundled-theme sync, the usage of themes); a few dozen at most. */
    allThemes(): Promise<ThemeRecord[]>;
    /** The files of a theme without their bytes, ordered by path. */
    listThemeFiles(themeId: string): Promise<Array<Omit<ThemeFileRecord, 'content'>>>;
    getThemeFile(themeId: string, path: string): Promise<ThemeFileRecord | undefined>;
    /** Every file of the theme with its bytes (a build, an export, a check). */
    readThemeFiles(themeId: string): Promise<ThemeFileRecord[]>;
    /** Installs or replaces (the old files go in the same transaction). Without `replace`, an id that exists throws StoreConflictError('theme'). */
    saveTheme(theme: ThemeRecord, files: ThemeFileRecord[], options: { replace: boolean }): Promise<void>;
    /** Sets the trust of an installed theme without touching its files; false when it is not installed. */
    setThemeTrust(id: string, trust: ThemeTrust): Promise<boolean>;
    /** Removes the theme and its files. With `unlessUsed` nothing is removed (false) when a site uses it, decided in the same transaction as the delete. */
    deleteTheme(id: string, options?: { unlessUsed?: boolean }): Promise<boolean>;
    /** The sites that have this theme (id and name), by name. */
    sitesUsingTheme(themeId: string): Promise<Array<{ id: string; name: string }>>;
    /** How many sites use each theme id. */
    themeUsage(): Promise<Record<string, number>>;

    // Versions
    /** The source the version was built from, when it was stored (a version made before it was: undefined). */
    getVersionSource(id: string): Promise<string | undefined>;
    getVersion(id: string): Promise<VersionRecord | undefined>;
    /** The publish versions of a site, newest first (the `text` variants are folded into them: see `findTextVariant`). */
    listVersions(siteId: string, skip: number, take: number): Promise<{ items: VersionRecord[]; total: number }>;
    /** The text variant of a publish version, if one exists. */
    findTextVariant(baseId: string): Promise<VersionRecord | undefined>;
    /** The highest version number of the site (0 when none). */
    lastVersionNumber(siteId: string): Promise<number>;
    getVersionFile(versionId: string, path: string): Promise<VersionFileRecord | undefined>;
    listVersionFiles(versionId: string): Promise<VersionFileRecord[]>;
    /** Deletes the version and its files (the service refuses the active one). */
    deleteVersion(id: string): Promise<void>;
    setActiveVersion(siteId: string, versionId: string | null, updatedAt: string): Promise<void>;
    /** The publish transaction. A version number taken meanwhile throws StoreConflictError. Returns the ids of the versions it pruned. */
    commitPublish(commit: PublishCommit): Promise<string[]>;

    // Redirects
    listRedirects(siteId: string, skip: number, take: number): Promise<{ items: RedirectRecord[]; total: number }>;
    allRedirects(siteId: string): Promise<RedirectRecord[]>;
    getRedirect(id: string): Promise<RedirectRecord | undefined>;
    findRedirect(siteId: string, fromPath: string): Promise<RedirectRecord | undefined>;
    /** Inserts; a redirect from the same path already there throws StoreConflictError. */
    saveRedirect(redirect: RedirectRecord): Promise<void>;
    deleteRedirect(id: string): Promise<void>;
}
