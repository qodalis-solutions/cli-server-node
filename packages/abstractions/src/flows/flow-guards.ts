/**
 * What a plugin may check about flows that the flows plugin cannot know: shared as the service `flows.guards:<pluginId>`. The tasks plugin
 * uses it so a flow that is a member of a private project does not hand that project's tasks to whoever may read runs, or put new behaviour live
 * under a membership someone else granted.
 */

/** Who asks, as the guards see them. A caller without `userId` is the system (a job, a custom action, the host's code). */
export interface FlowGuardCaller {
    userId?: string;
    userName?: string;
    permissions?: string[];
    can(permission: string): boolean;
}

/** The flow a guard is asked about. */
export interface FlowGuardFlow {
    id: string;
    name: string;
}

/** A problem a guard finds in a flow when it is validated (a warning: the flow still saves). */
export interface FlowGuardIssue {
    nodeId?: string;
    field?: string;
    code: string;
    message: string;
}

export interface FlowGuards {
    /**
     * Whether `caller` may read what runs of `flow` hold: input, step inputs and outputs, variables, errors' messages, traces. False hides all of
     * it in every answer (routes, tools, commands, exports) and the answer says `dataHidden: true`; status, times, step names and error codes stay.
     * One guard saying no is enough. `flows:admin` does not bypass it.
     */
    canSeeRunData?(caller: FlowGuardCaller, flow: FlowGuardFlow): Promise<boolean> | boolean;
    /** True when what runs of `flow` hold may be hidden from someone (the events of its runs then carry no error messages). */
    restrictsRunData?(flow: FlowGuardFlow): Promise<boolean> | boolean;
    /**
     * Whether `caller` may put a new version of `flow` live: publish it, enable it, change what it is granted, run its draft. A message refuses
     * (403 `forbidden`): the flow acts with memberships someone else granted, so a person who cannot do what the flow does there may not change it.
     */
    canPublish?(caller: FlowGuardCaller, flow: FlowGuardFlow, definition?: { permissions?: string[] }): Promise<{ message: string } | undefined> | { message: string } | undefined;
    /** Warnings for a definition: `flow` is absent while it is being created. */
    validate?(flow: Partial<FlowGuardFlow>, definition: { nodes: Array<{ id: string; type: string; config: Record<string, unknown> }>; permissions?: string[] }): Promise<FlowGuardIssue[]> | FlowGuardIssue[];
}

/** The part of the shared service `flows` the tasks plugin uses besides names: it ends the waits of a flow that lost its place in a project. */
export interface FlowsWaitsPort {
    /** Fails the parked event waits of `flowId` whose step type is `stepType` with `error`, and drops their rows. Answers how many runs it resumed. */
    failEventWaits(flowId: string, stepType: string, error: { code: string; message: string }): Promise<number>;
}
