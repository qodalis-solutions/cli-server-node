import type { MyWorkItem, MyWorkProvider, MyWorkUser } from '@qodalis/cli-server-abstractions';
import type { FlowTasksService } from './tasks/service';

/** The event types that open or close a flow task (a person's Approvals): the tasks plugin drops its cached My work counts when one is published. */
export const APPROVAL_EVENTS: readonly string[] = ['flow:task-created', 'flow:task-completed', 'flow:task-cancelled', 'flow:task-expired', 'flow:task-claimed'];

/** Where a task for people is shown in the Console (a link in a notification, a My work item). */
export const approvalUrl = (taskId: string): string => `/x/flows/tasks/${taskId}`;

const callerOf = (user: MyWorkUser) => ({ userId: user.userId, userName: user.userName, can: (permission: string) => user.can(permission), permissions: user.permissions });

/**
 * The flows plugin's My work provider (spec section 19): kind `approval`, one item per open task for people the person may act on, linking to its
 * page in Approvals. A person without `flows:tasks` has none. Acting on an item happens in flows' own page and routes.
 */
export function approvalsProvider(tasks: FlowTasksService): MyWorkProvider {
    return {
        source: 'flows',
        kinds: ['approval'],
        invalidateOn: [...APPROVAL_EVENTS],
        async list(user, query) {
            if (!query.kinds.includes('approval') || !user.can('flows:tasks')) return [];
            const { items } = await tasks.list(callerOf(user), { status: 'open', page: 1, size: Math.max(1, Math.min(100, query.limit)) });
            // A task someone else claimed is not one this person may act on: it is theirs to answer
            return items.filter((task) => !task.claimedBy || task.claimedBy.id === user.userId).map(
                (task): MyWorkItem => ({
                    kind: 'approval',
                    id: task.id,
                    title: task.title,
                    subtitle: task.flowName,
                    url: approvalUrl(task.id),
                    dueAt: task.dueAt,
                    priority: null,
                    state: task.claimedBy ? 'claimed' : 'open',
                    source: 'flows',
                    createdAt: task.createdAt,
                }),
            );
        },
        async count(user) {
            if (!user.can('flows:tasks')) return { approval: 0 };
            const counted = await tasks.count(callerOf(user));
            return { approval: counted.open - counted.claimedByOthers };
        },
    };
}
