import type { JobIssue } from './model';

/** An error of the definitions API: `status` is the HTTP status, `code` the `error` of the answer (`{ error, message, field?, ...details }`). */
export class JobDefinitionError extends Error {
    constructor(
        readonly status: number,
        readonly code: string,
        message: string,
        readonly field?: string,
        readonly details?: Record<string, unknown>,
    ) {
        super(message);
        this.name = 'JobDefinitionError';
    }

    toBody(): Record<string, unknown> {
        return { error: this.code, message: this.message, ...(this.field ? { field: this.field } : {}), ...(this.details ?? {}) };
    }

    static forbidden(permission: string): JobDefinitionError {
        return new JobDefinitionError(403, 'forbidden', `requires ${permission}`, undefined, { permission });
    }
    static notFound(what = 'job'): JobDefinitionError {
        return new JobDefinitionError(404, 'not_found', `${what} not found`);
    }
    static invalidField(field: string, message: string): JobDefinitionError {
        return new JobDefinitionError(400, 'invalid_field', message, field);
    }
    static invalidInput(field: string, message: string): JobDefinitionError {
        return new JobDefinitionError(400, 'invalid_input', message, field || undefined);
    }
    static invalidDefinition(issues: JobIssue[]): JobDefinitionError {
        return new JobDefinitionError(400, 'invalid_definition', issues[0] ? `the definition has errors: ${issues[0].message}` : 'the definition has errors', undefined, { issues });
    }
    static flowsRequired(message: string): JobDefinitionError {
        return new JobDefinitionError(400, 'flows_required', message);
    }
    static invalidYaml(errors: unknown[]): JobDefinitionError {
        return new JobDefinitionError(400, 'invalid_yaml', 'the YAML has errors', undefined, { errors });
    }
    static nameTaken(name: string): JobDefinitionError {
        return new JobDefinitionError(409, 'name_taken', `the job name ${name} is taken`, 'name');
    }
    static conflict(revision: number): JobDefinitionError {
        return new JobDefinitionError(409, 'conflict', 'the job was changed by someone else', undefined, { revision });
    }
    static codeJob(): JobDefinitionError {
        return new JobDefinitionError(409, 'code_job', 'this job comes from a file or from code: it cannot be changed here');
    }
    static runnerEscalation(flow: string): JobDefinitionError {
        return new JobDefinitionError(403, 'permission_escalation', `you may not start the flow ${flow}, so you cannot save a job that starts it`, 'run.flow', { flow });
    }
    static permissionEscalation(permissions: string[]): JobDefinitionError {
        return new JobDefinitionError(403, 'permission_escalation', `the job grants permissions you do not hold: ${permissions.join(', ')}`, 'permissions', { permissions });
    }
}
