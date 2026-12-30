import { registerFileUsageProvider, type FileUsageProvider } from '@qodalis/server-plugin-filesystem';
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
        usages: (paths) => service.fileUsages(paths.map(normalizeFilePath)),
        usagesUnder: (folder) => service.fileUsagesUnder(normalizeFilePath(folder)),
        onMoved: (from, to) => service.fileMoved(from, to),
        onChanged: (path) => service.fileChanged(path),
        // A deleted file is not marked in the store: the status of a link is computed from the file when it is listed or validated
        onRemoved: () => undefined,
    };
}

/** Registers the provider with the registry of the process. Returns the function that removes it. */
export function registerSiteUsageProvider(service: SiteService): () => void {
    return registerFileUsageProvider(createSiteUsageProvider(service));
}
