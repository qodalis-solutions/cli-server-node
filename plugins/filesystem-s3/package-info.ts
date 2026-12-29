import { QdInstalledPlugin, readInstalledPlugin } from '@qodalis/server-plugin-filesystem';

/** This package, as listed among the server's installed plugins (`icon` typed here too: earlier abstractions lack it). */
export const filesystemS3InstalledPlugin: QdInstalledPlugin & { icon?: string } = {
    ...(readInstalledPlugin(__dirname, '@qodalis/server-plugin-filesystem-s3', 'FileSystem.S3') ?? { id: '@qodalis/server-plugin-filesystem-s3', name: 'FileSystem.S3' }),
    icon: '🪣',
};
