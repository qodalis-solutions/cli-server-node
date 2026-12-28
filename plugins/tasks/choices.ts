import type { CliChoiceRegistration, CliConfigChoiceRequest } from '@qodalis/cli-server-abstractions';
import type { TasksCaller, TasksService } from './service';

const callerOf = ({ caller }: CliConfigChoiceRequest): TasksCaller => ({ userId: caller?.caller?.userId, userName: caller?.caller?.userName, can: (p) => caller?.hasPermission(p) ?? true });

/** A list for the caller: what the service refuses them (no `tasks:use`, a project they cannot see, no such project) is an empty list, so a picker degrades to text. */
async function safely<T>(list: () => Promise<T[]>): Promise<T[]> {
    try {
        return await list();
    } catch {
        return [];
    }
}

/**
 * The lists the tasks steps and filters pick from, each limited to what the caller may see (the service's own access rules): `tasks.projects` (the key),
 * `tasks.statuses`, `tasks.people` (the account id), `tasks.labels` and `tasks.tasks` (the ref, `RB-42`) take the project's key as the param `project`.
 */
export function createTasksChoices(service: () => TasksService): CliChoiceRegistration[] {
    const permission = ['tasks:use', 'tasks:admin'];
    const project = (r: CliConfigChoiceRequest) => r.params.project?.trim().toUpperCase();
    return [
        {
            id: 'tasks.projects',
            permission,
            provider: (r) =>
                safely(async () => {
                    const page = await service().listProjects(callerOf(r), { page: 1, size: 50, ...(r.q?.trim() ? { q: r.q.trim() } : {}) });
                    return page.items.map((p) => ({ value: p.key, label: `${p.key} · ${p.name}`, ...(p.archivedAt ? { badge: 'archived' } : {}) }));
                }),
        },
        {
            id: 'tasks.statuses',
            permission,
            provider: (r) =>
                safely(async () => {
                    const key = project(r);
                    if (!key) return [];
                    return (await service().listStatuses(callerOf(r), key)).items.map((s) => ({ value: s.name, description: s.category }));
                }),
        },
        {
            id: 'tasks.people',
            permission,
            provider: (r) =>
                safely(async () => {
                    const key = project(r);
                    if (!key) return [];
                    const page = await service().peopleList(callerOf(r), { project: key, page: 1, size: 50, ...(r.q?.trim() ? { q: r.q.trim() } : {}) });
                    return page.items.map((u) => ({ value: u.id, label: u.name, description: u.id }));
                }),
        },
        {
            id: 'tasks.labels',
            permission,
            provider: (r) =>
                safely(async () => {
                    const key = project(r);
                    if (!key) return [];
                    return (await service().listLabels(callerOf(r), key)).items.map((l) => ({ value: l.name }));
                }),
        },
        {
            id: 'tasks.tasks',
            permission,
            provider: (r) =>
                safely(async () => {
                    const key = project(r);
                    const page = await service().listTasks(callerOf(r), { page: 1, size: 50, ...(key ? { project: key } : {}), ...(r.q?.trim() ? { q: r.q.trim() } : {}) });
                    return (page.items as Array<{ ref: string; title: string; status?: { name: string } }>).map((t) => ({ value: t.ref, label: `${t.ref} · ${t.title}`, ...(t.status ? { description: t.status.name } : {}) }));
                }),
        },
    ];
}
