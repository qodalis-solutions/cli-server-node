import { createRequire } from 'module';

const PATCHED = Symbol.for('qodalis.express.asyncHandlers');

/**
 * Express 4 does not look at the promise a handler returns: an `async` handler that throws leaves its request hanging and the rejection unhandled (a crash on Node 15+).
 * This hands the rejection to `next(err)`, like a synchronous throw, for every route and middleware of every app of the process, so the server's final handler answers it.
 * Idempotent; a no-op when Express's router layer is not the expected one (Express 5 does this itself).
 */
export function installAsyncHandlerSupport(): void {
    let layer: { prototype: Record<string | symbol, unknown> };
    try {
        layer = createRequire(require.resolve('express'))('./lib/router/layer');
    } catch {
        return;
    }
    const proto = layer.prototype;
    if (proto[PATCHED] || typeof proto.handle_request !== 'function') return;
    proto[PATCHED] = true;
    type Next = (err?: unknown) => void;
    const run = (self: { handle: (...a: unknown[]) => unknown }, args: unknown[], next: Next): void => {
        try {
            const result = self.handle(...args) as { then?: (ok: undefined, fail: (e: unknown) => void) => unknown } | undefined;
            if (result && typeof result.then === 'function') result.then(undefined, (e) => next(e ?? new Error('a handler rejected without a reason')));
        } catch (e) {
            next(e);
        }
    };
    proto.handle_request = function (this: { handle: (...a: unknown[]) => unknown }, req: unknown, res: unknown, next: Next) {
        if (this.handle.length > 3) return next();
        run(this, [req, res, next], next);
    };
    proto.handle_error = function (this: { handle: (...a: unknown[]) => unknown }, error: unknown, req: unknown, res: unknown, next: Next) {
        if (this.handle.length !== 4) return next(error);
        run(this, [error, req, res, next], next);
    };
}
