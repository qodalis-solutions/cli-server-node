import { QdInstalledPlugin, readInstalledPlugin } from '@qodalis/server-abstractions';

/** This package, as listed among the server's installed plugins (`icon` typed here too: earlier abstractions lack it). */
export const awsInstalledPlugin: QdInstalledPlugin & { icon?: string } = {
    ...(readInstalledPlugin(__dirname, '@qodalis/server-plugin-aws', 'Aws') ?? { id: '@qodalis/server-plugin-aws', name: 'Aws' }),
    icon: '☁️',
};
