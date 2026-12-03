import { randomBytes } from 'crypto';
import type { CliPromptAnswer, CliPromptKind, CliPromptRequest } from '@qodalis/cli-server-abstractions';

/** The default `promptTimeoutSeconds` server option: how long a prompt waits for its answer. */
export const DEFAULT_PROMPT_TIMEOUT_SECONDS = 300;

/** The body of `POST /execute/stream/answer`. */
export interface CliPromptAnswerBody {
    streamId?: unknown;
    id?: unknown;
    value?: unknown;
    cancelled?: unknown;
}

interface PendingPrompt {
    id: string;
    kind: CliPromptKind;
    resolve: (answer: CliPromptAnswer) => void;
    timer: ReturnType<typeof setTimeout>;
}

/** The value of an answer, by the prompt's kind (a value of the wrong type counts as no answer). */
function answerValue(kind: CliPromptKind, value: unknown): CliPromptAnswer {
    switch (kind) {
        case 'confirm':
            return typeof value === 'boolean' ? { value } : { cancelled: true };
        case 'multiselect':
            return Array.isArray(value) ? { value: value.filter((v) => typeof v === 'string') } : { cancelled: true };
        default:
            return typeof value === 'string' ? { value } : { cancelled: true };
    }
}

/** One interactive `/execute/stream` request: its stream id, its caller, the prompt it waits on. */
export class CliPromptStream {
    readonly streamId = randomBytes(16).toString('base64url');
    private pending?: PendingPrompt;
    private closed = false;

    constructor(
        private readonly owner: CliPromptStreams,
        /** The signed-in caller that started the stream (undefined on a server without sign-in). */
        readonly userId: string | undefined,
        private readonly timeoutMs: number,
    ) {}

    /**
     * Sends `prompt` (`send` writes the `event: prompt`) and waits for its answer: cancelled on timeout, abort
     * or close. One prompt at a time.
     */
    ask(prompt: CliPromptRequest, send: (data: Record<string, unknown>) => void, signal?: AbortSignal): Promise<CliPromptAnswer> {
        if (this.closed || signal?.aborted) return Promise.resolve({ cancelled: true });
        this.cancelPending();
        return new Promise<CliPromptAnswer>((resolve) => {
            const timer = setTimeout(() => this.settle(prompt.id, { cancelled: true }), this.timeoutMs);
            timer.unref?.();
            this.pending = { id: prompt.id, kind: prompt.kind, resolve, timer };
            send({ streamId: this.streamId, ...prompt });
        });
    }

    /** Applies an answer; false when the stream does not wait on that prompt. */
    answer(id: string, body: CliPromptAnswerBody): boolean {
        if (this.closed || !this.pending || this.pending.id !== id) return false;
        const answer = body.cancelled === true ? ({ cancelled: true } as const) : answerValue(this.pending.kind, body.value);
        return this.settle(id, answer);
    }

    /** Ends the stream: a pending prompt is cancelled, later answers get 404. */
    close(): void {
        if (this.closed) return;
        this.closed = true;
        this.cancelPending();
        this.owner.forget(this.streamId);
    }

    private cancelPending(): void {
        if (this.pending) this.settle(this.pending.id, { cancelled: true });
    }

    private settle(id: string, answer: CliPromptAnswer): boolean {
        const pending = this.pending;
        if (!pending || pending.id !== id) return false;
        this.pending = undefined;
        clearTimeout(pending.timer);
        pending.resolve(answer);
        return true;
    }
}

/**
 * The interactive streams of this process (in-process state: with several instances behind a load balancer the
 * answer must reach the instance holding the stream, i.e. sticky sessions).
 */
export class CliPromptStreams {
    private readonly streams = new Map<string, CliPromptStream>();
    private readonly timeoutMs: number;

    constructor(promptTimeoutSeconds: number = DEFAULT_PROMPT_TIMEOUT_SECONDS) {
        const seconds = Number.isFinite(promptTimeoutSeconds) && promptTimeoutSeconds > 0 ? promptTimeoutSeconds : DEFAULT_PROMPT_TIMEOUT_SECONDS;
        this.timeoutMs = seconds * 1000;
    }

    /** Opens a stream for the caller `userId`; close it when the request ends. */
    open(userId: string | undefined): CliPromptStream {
        const stream = new CliPromptStream(this, userId, this.timeoutMs);
        this.streams.set(stream.streamId, stream);
        return stream;
    }

    /**
     * Answers a prompt for the caller `userId`; an error text when the stream or prompt is unknown or finished, or
     * belongs to another signed-in user (all three answered 404).
     */
    answer(body: CliPromptAnswerBody, userId: string | undefined): string | undefined {
        if (typeof body?.streamId !== 'string' || typeof body?.id !== 'string') return 'streamId and id are required';
        const stream = this.streams.get(body.streamId);
        if (!stream || stream.userId !== userId) return 'Unknown or finished stream';
        if (!stream.answer(body.id, body)) return 'Unknown or finished prompt';
        return undefined;
    }

    /** The open streams (tests). */
    get size(): number {
        return this.streams.size;
    }

    /** @internal */
    forget(streamId: string): void {
        this.streams.delete(streamId);
    }
}
