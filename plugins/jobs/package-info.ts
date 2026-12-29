import { QdInstalledPlugin, readInstalledPlugin } from '@qodalis/server-abstractions';

/** This package, as listed among the server's installed plugins (`icon` typed here too: earlier abstractions lack it). */
export const jobsInstalledPlugin: QdInstalledPlugin & { icon?: string } = {
    ...(readInstalledPlugin(__dirname, '@qodalis/server-plugin-jobs', 'Jobs') ?? { id: '@qodalis/server-plugin-jobs', name: 'Jobs' }),
    icon: '⏱️',
};
