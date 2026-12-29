import { QdInstalledPlugin, readInstalledPlugin } from '@qodalis/server-plugin-filesystem';

/** This package, as listed among the server's installed plugins (`icon` typed here too: earlier abstractions lack it). */
export const filesystemJsonInstalledPlugin: QdInstalledPlugin & { icon?: string } = {
    ...(readInstalledPlugin(__dirname, '@qodalis/server-plugin-filesystem-json', 'FileSystem.Json') ?? { id: '@qodalis/server-plugin-filesystem-json', name: 'FileSystem.Json' }),
    icon: '📄',
};
