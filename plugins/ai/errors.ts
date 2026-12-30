/** A failure of a request, with the HTTP status and the code of the API (spec section 4.6). */
export class AiError extends Error {
    constructor(
        public code: string,
        message: string,
        public status: number,
        public extra?: object,
    ) {
        super(message);
        this.name = 'AiError';
    }
}
