/**
 * What the flows and tasks plugins know of each other. Neither plugin imports the other: each finds the other's shared service by name
 * (`tasks`, `flows`) and uses only these shapes.
 */

export type MyWorkPriority = 'none' | 'low' | 'medium' | 'high' | 'urgent';

/** One entry of a person's My work. */
export interface MyWorkItem {
    kind: string;
    id: string;
    title: string;
    subtitle: string;
    url: string;
    dueAt: string | null;
    priority: MyWorkPriority | null;
    state: string;
    source: string;
    createdAt: string;
}

/** Who a My work provider answers for. */
export interface MyWorkUser {
    userId?: string;
    userName?: string;
    permissions?: string[];
    can(permission: string): boolean;
}

/**
 * What another plugin registers with `tasks.myWork.register(...)` (the flows plugin: kind `approval`). `list` answers at most `limit` items of
 * the asked kinds, most urgent first; `count` the number of items per kind. A provider that fails or takes more than 2 seconds is left out
 * of the answer and named in `unavailable`.
 */
export interface MyWorkProvider {
    source: string;
    kinds: string[];
    list(user: MyWorkUser, query: { kinds: string[]; limit: number }): Promise<MyWorkItem[]>;
    count(user: MyWorkUser): Promise<Record<string, number>>;
    /** Event types that change the provider's counts: the tasks plugin drops its cached My work counts when one is published. */
    invalidateOn?: string[];
}

/** The part of the shared service `tasks` that other plugins use. */
export interface TasksMyWorkPort {
    myWork: { register(provider: MyWorkProvider): () => void };
}

/** The part of the shared service `flows` that the tasks plugin uses: the names of flows, for the members of a project and for who did what. */
export interface FlowsNamesPort {
    /** The names of the flows with these ids (a flow that does not exist is left out). */
    flowNames(ids: string[]): Promise<Record<string, string>>;
    /**
     * Resolves when the flows store is opened and migrated (a lookup before that cannot tell a missing flow from a store that is not there); rejects when it
     * failed to open. A caller that removes things because a flow is not in `flowNames` must await this first, and must not remove anything when it rejects.
     */
    ready?(): Promise<void>;
    /**
     * Ends the parked event waits of steps of `stepType` in runs of the flow (the flow lost its place in a project): each such run's step fails with `error`.
     * `filter` judges a wait by what it says of itself (`FlowWaitingFor.data`: `{ type, match }`); without it all of the flow's waits end. Answers how many ended.
     */
    failEventWaits?(flowId: string, stepType: string, error: { code: string; message: string }, filter?: (wait: { type?: string; match?: Record<string, unknown> }) => boolean): Promise<number>;
}
