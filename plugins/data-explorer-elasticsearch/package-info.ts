import { existsSync, readFileSync } from 'fs';
import { dirname, join } from 'path';

// Declared here rather than imported, so the package builds and runs against earlier
// @qodalis/server-abstractions versions (same global symbol and shape as there).

/** Key under which a class carries the package it belongs to (`QD_INSTALLED_PLUGIN`). */
export const QD_INSTALLED_PLUGIN: unique symbol = Symbol.for('qodalis.server.installedPlugin');

/** A server plugin package, as listed among the server's installed plugins (`QdInstalledPlugin`). */
export interface QdInstalledPlugin {
    id: string;
    name: string;
    version?: string;
    description?: string;
    /** One emoji or an image URL shown for the package. */
    icon?: string;
}

const PACKAGE_NAME = '@qodalis/server-plugin-data-explorer-elasticsearch';

function readPackage(): { version?: string; description?: string } {
    for (let dir = __dirname; ; dir = dirname(dir)) {
        const file = join(dir, 'package.json');
        if (existsSync(file)) {
            try {
                const pkg = JSON.parse(readFileSync(file, 'utf8'));
                if (pkg.name === PACKAGE_NAME) return pkg;
            } catch {
                // keep looking further up
            }
        }
        if (dirname(dir) === dir) return {};
    }
}

const pkg = readPackage();

/** This package, as listed among the server's installed plugins. */
export const dataExplorerElasticsearchInstalledPlugin: QdInstalledPlugin = {
    id: PACKAGE_NAME,
    name: 'DataExplorer.Elasticsearch',
    version: pkg.version,
    description: pkg.description,
    icon: '🔍',
};
