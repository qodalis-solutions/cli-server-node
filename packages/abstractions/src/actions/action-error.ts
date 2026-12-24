/** An action failed: `code` is stable (`http_blocked`, `http_status`, `http_error`), `output` is what the action had so far. */
export class CliActionError extends Error {
    constructor(
        readonly code: string,
        message: string,
        readonly output?: unknown,
    ) {
        super(message);
        this.name = 'CliActionError';
    }
}
