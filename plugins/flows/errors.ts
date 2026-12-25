import type { FlowIssue } from './model';

/**
 * An error of the flows API: `status` is the HTTP status, `code` the `error` of the answer (`{ error, message, field? }`),
 * `details` the extra members the code carries (`issues`, `draftRevision`, ...), merged into the answer.
 */
export class FlowsError extends Error {
    constructor(
        readonly status: number,
        readonly code: string,
        message: string,
        readonly field?: string,
        readonly details?: Record<string, unknown>,
    ) {
        super(message);
        this.name = 'FlowsError';
    }

    /** The JSON body of the answer. */
    toBody(): Record<string, unknown> {
        return { error: this.code, message: this.message, ...(this.field ? { field: this.field } : {}), ...(this.details ?? {}) };
    }

    static forbidden(permission: string): FlowsError {
        return new FlowsError(403, 'forbidden', `requires ${permission}`, undefined, { permission });
    }
    static notFound(what: string): FlowsError {
        return new FlowsError(404, 'not_found', `${what} not found`);
    }
    static invalidField(field: string, message: string): FlowsError {
        return new FlowsError(400, 'invalid_field', message, field);
    }
    static invalidRequest(message: string): FlowsError {
        return new FlowsError(400, 'invalid_request', message);
    }
    static notPaused(): FlowsError {
        return new FlowsError(409, 'not_paused', 'the run is not paused');
    }
    static notDebug(): FlowsError {
        return new FlowsError(409, 'not_debug', 'only a debug run can be stepped');
    }
    static nameTaken(name: string): FlowsError {
        return new FlowsError(409, 'name_taken', `the flow name ${name} is taken`, 'name');
    }
    static conflict(draftRevision: number): FlowsError {
        return new FlowsError(409, 'conflict', 'the draft was changed by someone else', undefined, { draftRevision });
    }
    static codeFlow(): FlowsError {
        return new FlowsError(409, 'code_flow', 'this flow comes from code or a file: it cannot be changed here (duplicate it for an editable copy)');
    }
    static hasActiveRuns(runs: number): FlowsError {
        return new FlowsError(409, 'has_active_runs', `the flow has ${runs} unfinished run(s): use force to cancel them and delete it`, undefined, { runs });
    }
    static invalidDefinition(issues: FlowIssue[]): FlowsError {
        return new FlowsError(400, 'invalid_definition', 'the definition has errors', undefined, { issues });
    }
    /** `subject` names what grants them: `the flow` (default) or `the action ...`. */
    static permissionEscalation(permissions: string[], subject = 'the flow'): FlowsError {
        return new FlowsError(403, 'permission_escalation', `${subject} grants permissions you do not hold: ${permissions.join(', ')}`, 'permissions', { permissions });
    }
    /** Saving something that starts a flow the saver may not start by hand (it names runners): the saver cannot lend what they lack. */
    static runnerEscalation(flow: string): FlowsError {
        return new FlowsError(403, 'permission_escalation', `you may not start the flow ${flow}, so you cannot save something that starts it`, 'flow', { flow });
    }
    static nothingToPublish(): FlowsError {
        return new FlowsError(400, 'nothing_to_publish', 'the draft is the published definition');
    }
    static notPublished(): FlowsError {
        return new FlowsError(400, 'not_published', 'the flow has no published version');
    }
    static notRunner(): FlowsError {
        return new FlowsError(403, 'not_runner', 'you may not start this flow: it names who may');
    }
    static notAnActor(): FlowsError {
        return new FlowsError(403, 'not_actor', 'this task is not for you');
    }
    static taskClosed(status: string): FlowsError {
        return new FlowsError(409, 'task_closed', `the task is ${status}`, undefined, { status });
    }
    static taskClaimed(by: string): FlowsError {
        return new FlowsError(409, 'conflict', `the task is claimed by ${by}`, undefined, { claimedBy: by });
    }
    static invalidInput(field: string | undefined, message: string): FlowsError {
        return new FlowsError(400, 'invalid_input', message, field);
    }
    static flowBusy(message: string): FlowsError {
        return new FlowsError(409, 'flow_busy', message);
    }
    static notCancellable(): FlowsError {
        return new FlowsError(400, 'not_cancellable', 'the run is finished');
    }
    static notRetryable(): FlowsError {
        return new FlowsError(400, 'not_retryable', 'only a failed or timed out run can be retried');
    }

    static codeAction(): FlowsError {
        return new FlowsError(409, 'code_action', 'this action comes from code: it cannot be changed here');
    }
    static inUse(flows: string[]): FlowsError {
        return new FlowsError(409, 'in_use', `the action is used by ${flows.length} flow(s): ${flows.slice(0, 10).join(', ')}${flows.length > 10 ? ', ...' : ''}; use force to delete it anyway`, undefined, { flows });
    }
    static actionNameTaken(name: string): FlowsError {
        return new FlowsError(409, 'name_taken', `the action name ${name} is taken`, 'name');
    }
    static actionConflict(revision: number): FlowsError {
        return new FlowsError(409, 'conflict', 'the action was changed by someone else', undefined, { revision });
    }

    static invalidYaml(errors: unknown[]): FlowsError {
        return new FlowsError(400, 'invalid_yaml', `the YAML has ${errors.length} problem(s); nothing was imported`, undefined, { errors });
    }
}
