/**
 * An error of the tasks API: `status` is the HTTP status, `code` the `error` of the answer (`{ error, message, field? }`),
 * `details` the extra members the code carries (`task`, `project`, ...), merged into the answer.
 */
export class TasksError extends Error {
    constructor(
        readonly status: number,
        readonly code: string,
        message: string,
        readonly field?: string,
        readonly details?: Record<string, unknown>,
    ) {
        super(message);
        this.name = 'TasksError';
    }

    /** The JSON body of the answer. */
    toBody(): Record<string, unknown> {
        return { error: this.code, message: this.message, ...(this.field ? { field: this.field } : {}), ...(this.details ?? {}) };
    }

    /** Signed in but without `tasks:use`, or a role too low for a project the caller can see. */
    static forbidden(permission: string): TasksError {
        return new TasksError(403, 'forbidden', `requires ${permission}`, undefined, { permission });
    }
    /** What the caller may not see and what does not exist answer alike: the same body, whatever it was. */
    static notFound(): TasksError {
        return new TasksError(404, 'not_found', 'not found');
    }
    static invalidField(field: string, message: string): TasksError {
        return new TasksError(400, 'invalid_field', message, field);
    }
    static invalidRequest(message: string): TasksError {
        return new TasksError(400, 'invalid_request', message);
    }
    static conflict(details: Record<string, unknown>): TasksError {
        return new TasksError(409, 'conflict', 'it was changed by someone else', undefined, details);
    }
    /** A task was written into a status that was deleted meanwhile. */
    static statusGone(): TasksError {
        return new TasksError(409, 'conflict', 'the status was deleted meanwhile: pick another one', 'statusId');
    }
    static keyTaken(key: string): TasksError {
        return new TasksError(409, 'key_taken', `the project key ${key} is taken`, 'key');
    }
    static nameTaken(field: string, name: string): TasksError {
        return new TasksError(409, 'name_taken', `the name ${name} is taken`, field);
    }
    static archived(): TasksError {
        return new TasksError(409, 'project_archived', 'the project is archived: unarchive it to change it');
    }
    /** A flow made as many tasks as it may in one run or in an hour. */
    static limitReached(message: string): TasksError {
        return new TasksError(429, 'limit_reached', message);
    }
    static lastOfCategory(code: string, message: string): TasksError {
        return new TasksError(409, 'last_of_category', message, undefined, { rule: code });
    }
}
