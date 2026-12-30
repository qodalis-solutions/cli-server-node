/**
 * Data for the site builder: a plugin offers rows to sites by sharing a {@link SiteDataSource} under the service name `site.sources:<id>`
 * (see {@link siteSourceService}). The site plugin looks the sources up when it needs them, so load order does not matter, and a plugin
 * that offers a source depends only on this package, not on the site plugin.
 */

/** A service name starts with this: `site.sources:<id>`. */
export const SITE_SOURCES_PREFIX = 'site.sources:';

/** The service name a source with this id is shared under. */
export const siteSourceService = (id: string): string => `${SITE_SOURCES_PREFIX}${id}`;

/** A source tells the site plugin its rows changed by publishing this event (`{ source, collection? }`): the plugin drops its row cache. */
export const SITE_DATA_CHANGED_EVENT = 'site:data-changed';

/** The ids: a source `[a-z][a-z0-9-]{0,31}`, a collection `[a-z0-9][a-z0-9-]{0,63}`, a field `[A-Za-z][A-Za-z0-9_]{0,63}`. */
export const SITE_SOURCE_ID_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;
export const SITE_COLLECTION_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const SITE_FIELD_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
/** What a row key may be (it is a path segment of an item page). */
export const SITE_KEY_PATTERN = /^[A-Za-z0-9._~-]{1,200}$/;

export type SiteFieldType = 'text' | 'longtext' | 'markdown' | 'number' | 'boolean' | 'date' | 'url' | 'image' | 'list';

export interface SiteCollectionField {
    name: string;
    label: string;
    type: SiteFieldType;
}

export interface SiteCollection {
    id: string;
    label: string;
    /** The field that identifies a row; needed for item pages. Its values match {@link SITE_KEY_PATTERN}. */
    keyField?: string;
    /** The fields a site may show: every other field of the source stays private. */
    fields: SiteCollectionField[];
}

/** A row: a value fits its field's type or is null (the site plugin treats a value that does not fit as null). */
export type SiteRow = Record<string, string | number | boolean | string[] | null>;

export interface SiteDataSource {
    /** `[a-z][a-z0-9-]{0,31}`; the same as in the service name. */
    id: string;
    label: string;
    collections(): Promise<SiteCollection[]>;
    /** At most `limit` rows, in the source's own order. */
    rows(collection: string, options: { limit: number }): Promise<SiteRow[]>;
    /** One row by key; without it the site plugin looks for the row whose key field matches among `rows`. */
    get?(collection: string, key: string): Promise<SiteRow | null>;
}
