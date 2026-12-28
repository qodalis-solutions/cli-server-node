import type { CliChoiceRegistration } from '@qodalis/cli-server-abstractions';
import { allowedCacheNamespaces } from './steps/cache-invalidate';
import { FlowsPermissions, type FlowsCaller, type FlowsService } from './service';

/**
 * The lists forms and flow steps pick from: `flows` (a flow by name, for `flows:read`) and `flows.cache-namespaces` (the namespaces the
 * `cache.invalidate` step may name: `flows.steps` and the option `cacheNamespaces`; for who edits flows).
 */
export function createFlowsChoices(service: () => FlowsService, cacheNamespaces: () => string[]): CliChoiceRegistration[] {
    return [
        {
            id: 'flows',
            permission: FlowsPermissions.read,
            provider: async ({ q, caller }) => {
                const as: FlowsCaller = { userId: caller?.caller?.userId, userName: caller?.caller?.userName, can: (p) => caller?.hasPermission(p) ?? true };
                const page = await service().list(as, { size: 50, page: 1, ...(q?.trim() ? { q: q.trim() } : {}) });
                return (page.items as Array<{ name: string; title?: string; description?: string; enabled?: boolean }>).map((f) => ({
                    value: f.name,
                    label: f.title || f.name,
                    ...(f.description ? { description: f.description } : { description: f.name }),
                    ...(f.enabled === false ? { badge: 'disabled' } : {}),
                }));
            },
        },
        {
            id: 'flows.cache-namespaces',
            permission: [FlowsPermissions.edit, FlowsPermissions.cache, FlowsPermissions.admin, 'config:read'],
            provider: () => allowedCacheNamespaces(cacheNamespaces()).map((value) => ({ value })),
        },
    ];
}
