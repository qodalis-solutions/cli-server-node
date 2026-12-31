import * as filesystem from '@qodalis/server-plugin-filesystem';
import type { FileUsageProvider } from '@qodalis/server-plugin-filesystem';
import { normalizeFilePath } from './media-files';
import type { SiteService } from './service';

/** The id the site plugin registers with the filesystem plugin's usage registry. */
export const SITE_USAGE_PROVIDER = 'site';

/**
 * What the site plugin tells the filesystem plugin about the files it links: where they are used (`Site <name>: <n> pages`, linking to the site's Media tab), and the
 * follow-up of a move or rename (`path` and `name` of the link), an overwrite (the link is refreshed) and a delete (the link shows as missing: its status is computed).
 */
export function createSiteUsageProvider(service: SiteService): FileUsageProvider {
    return {
        plugin: SITE_USAGE_PROVIDER,
        usages: (paths, caller) => service.fileUsages(paths.map(normalizeFilePath), caller),
        usagesUnder: (folder, caller) => service.fileUsagesUnder(normalizeFilePath(folder), caller),
        onMoved: (from, to) => service.fileMoved(from, to),
        onChanged: (path) => service.fileChanged(path),
        // A deleted file is not marked in the store: the status of a link is computed from the file when it is listed or validated
        onRemoved: () => undefined,
    };
}

/**
 * Registers the provider with the registry of the process. Returns the function that removes it.
 * The registry is newer than the `^3.1.0` range the plugin asks of the filesystem plugin: with an older one the plugin still loads and works, the media usage is just not shown in Files
 * (one log line, `warn` when given).
 */
export function registerSiteUsageProvider(service: SiteService, warn?: (message: string) => void): () => void {
    const register = 'registerFileUsageProvider' in filesystem ? (filesystem as { registerFileUsageProvider?: (provider: FileUsageProvider) => () => void }).registerFileUsageProvider : undefined;
    if (typeof register !== 'function') {
        (warn ?? ((m: string) => console.warn(m)))('site: the installed filesystem plugin has no file usage registry (it is newer than that version): where media is used is not shown in Files; update @qodalis/server-plugin-filesystem');
        return () => undefined;
    }
    return register(createSiteUsageProvider(service));
}
