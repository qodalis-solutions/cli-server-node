import { QdInstalledPlugin, readInstalledPlugin } from '@qodalis/server-plugin-filesystem';

/** This package, as listed among the server's installed plugins (`icon` typed here too: earlier abstractions lack it). */
export const filesystemSqliteInstalledPlugin: QdInstalledPlugin & { icon?: string } = {
    ...(readInstalledPlugin(__dirname, '@qodalis/server-plugin-filesystem-sqlite', 'FileSystem.Sqlite') ?? { id: '@qodalis/server-plugin-filesystem-sqlite', name: 'FileSystem.Sqlite' }),
    icon: '🪶',
};
