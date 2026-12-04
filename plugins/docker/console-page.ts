import { CliConsoleModuleInfo, CliConsoleModulePage, findConsoleModule, resolveConsoleModulePage } from '@qodalis/cli-server-abstractions';

/** The Qodalis Console's Docker page (with its Overview card): `@qodalis/console-module-docker`, served at `/qcli/modules/docker`. */
export const DOCKER_CONSOLE_MODULE: CliConsoleModuleInfo = {
    id: 'docker',
    title: 'Docker',
    icon: '🐳',
    group: 'operations',
    order: 20,
    permission: 'docker:read',
    widgets: ['overview'],
};

/**
 * The page from its build: `dir`, else the copy next to the package (`npm run copy-console`), else the installed
 * `@qodalis/console-module-docker`. `false` or no build leaves it out.
 */
export function dockerConsolePage(dir?: string | false): CliConsoleModulePage | undefined {
    return resolveConsoleModulePage(dir, () => findConsoleModule(__dirname, '@qodalis/console-module-docker', require), DOCKER_CONSOLE_MODULE);
}
