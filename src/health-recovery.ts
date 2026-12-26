/** Seconds between the pings of a failing store (contract 40). */
export const RECOVERY_PING_MS = 5000;

/**
 * Contract 40: while a store is failing, ask it with a ping every 5 seconds until it answers, so an idle server (no call reaches the store) turns
 * its health entry `ok` again by itself. One ping at a time; the timer never keeps the process alive and `stop()` leaves none.
 */
export class RecoveryPing {
    private timer?: ReturnType<typeof setTimeout>;
    private running = false;
    private stopped = true;

    constructor(
        private readonly ping: () => Promise<void>,
        private readonly recovered: () => void,
        private readonly ms: number = RECOVERY_PING_MS,
    ) {}

    /** Starts pinging (nothing when it already does). */
    start(): void {
        if (!this.stopped) return;
        this.stopped = false;
        this.schedule();
    }

    /** Ends the pinging; a ping in flight is ignored when it answers. */
    stop(): void {
        this.stopped = true;
        if (this.timer) clearTimeout(this.timer);
        this.timer = undefined;
    }

    private schedule(): void {
        if (this.stopped || this.timer) return;
        this.timer = setTimeout(() => {
            this.timer = undefined;
            void this.tick();
        }, this.ms);
        this.timer.unref?.();
    }

    private async tick(): Promise<void> {
        if (this.stopped || this.running) return;
        this.running = true;
        try {
            await this.ping();
        } catch {
            this.running = false;
            this.schedule();
            return;
        }
        this.running = false;
        if (this.stopped) return;
        this.stop();
        this.recovered();
    }
}
