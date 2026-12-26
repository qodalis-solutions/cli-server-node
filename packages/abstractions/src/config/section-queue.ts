/**
 * Runs the tasks of one key one at a time, in the order they were queued (a failed task does not stop the next).
 * A config provider uses it per section so that a reload and a save never overlap (contract 36).
 */
export class CliSectionQueue {
    private readonly tails = new Map<string, Promise<unknown>>();

    run<T>(key: string, task: () => Promise<T>): Promise<T> {
        const previous = this.tails.get(key) ?? Promise.resolve();
        const result = previous.then(task, task);
        const tail = result.catch(() => undefined);
        this.tails.set(key, tail);
        void tail.then(() => {
            if (this.tails.get(key) === tail) this.tails.delete(key);
        });
        return result;
    }
}
