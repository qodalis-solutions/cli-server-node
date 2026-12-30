/** Who a turn belongs to and how it ends when it is not finished: lost leases, identity that ended, graceful shutdown, take-over (spec 4.3). */
import type { AiConversation } from './model';
import { AiIdentity } from './identity';
import { SENTENCES } from './sentences';
import type { Run, RunnerCtx } from './runner-context';

/**
 * True when another copy owns the conversation now. Asked through a conditional write (the lease renewal, `expect.ownerId`), so the check and the
 * proof of ownership are one atomic step of the store; a copy that finds it lost stops the run and logs once. Called before each batch of writes a
 * run makes. What remains: the writes of the batch itself are separate calls, so a lease that passes to another copy between this check and a later
 * write of the same batch can still land that write (a few milliseconds; the lease is 60 s and renewed every 15).
 */
export async function notOurs(c: RunnerCtx, run: Run): Promise<boolean> {
    if (run.lost) return true;
    const lease = c.deps.lease;
    if (!lease) return false;
    if (await c.deps.store.conversations.update(run.conversationId, { leaseUntil: lease.fields().leaseUntil }, lease.expect())) return false;
    c.deps.logger?.error(`ai: conversation ${run.conversationId} belongs to another copy of the server now; this copy stops its turn and writes nothing more`);
    c.lose(run.conversationId);
    return true;
}

/** The lease of a conversation passed to another copy: the turn stops and writes nothing more. */
export function lose(c: RunnerCtx, conversationId: string): void {
    const run = c.runs.get(conversationId);
    if (!run) return;
    run.lost = true;
    run.controller.abort();
    run.halt.abort();
    c.release(run);
}

/** A graceful shutdown: the turn is left `restarting` with its lease over, for another copy to take it. */
export async function suspend(c: RunnerCtx, run: Run): Promise<void> {
    await c.locked(run.conversationId, async () => {
        if (await c.notOurs(run)) return;
        const lease = c.deps.lease;
        const patch = lease ? lease.expired() : {};
        if (!(await c.deps.store.conversations.update(run.conversationId, { status: 'restarting', ...patch, updatedAt: c.stamp() }, c.owner()))) return c.lose(run.conversationId);
        await c.emit(run.conversationId, 'restarting', {});
        c.release(run);
    });
}

/** Graceful shutdown: provider calls stop at once, tool calls get the grace, then every turn this copy owns is `restarting`. */
export async function halt(c: RunnerCtx): Promise<void> {
    c.halting = true;
    const runs = [...c.runs.values()];
    for (const run of runs) run.halt.abort();
    const grace = c.deps.shutdownGraceMs ?? 10_000;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([Promise.all(runs.map((r) => r.promise)), new Promise((resolve) => (timer = setTimeout(resolve, grace)))]);
    clearTimeout(timer);
    const rest = runs.filter((r) => c.runs.get(r.conversationId) === r);
    for (const run of rest) {
        run.abandoned = true;
        run.controller.abort();
    }
    await Promise.all(rest.map((r) => r.promise));
}

/** A turn a crash left `running` (this copy took it over): its open calls are answered and it ends as `interrupted`. */
export function takenInterrupted(c: RunnerCtx, conversation: AiConversation): Promise<void> {
    return c.locked(conversation.id, async () => {
        await c.closeOpenCalls(conversation.id, SENTENCES.interrupted, { keep: (a) => a?.status === 'pending' });
        if (!(await c.deps.store.conversations.update(conversation.id, { status: 'interrupted', ...c.letGo(), updatedAt: c.stamp() }, c.owner()))) return;
        await c.emit(conversation.id, 'done', { status: 'error', code: 'interrupted', message: SENTENCES.interruptedTurn });
    });
}

/** A turn a graceful shutdown left `restarting`: its open calls are answered and it goes on by itself while the identity still revalidates. */
export async function takenRestarted(c: RunnerCtx, conversation: AiConversation): Promise<void> {
    const run = await c.locked(conversation.id, async () => {
        await c.closeOpenCalls(conversation.id, SENTENCES.restarted, { keep: (a) => a?.status === 'pending' });
        const stored = conversation.auth;
        const caller = AiIdentity.isStored(stored) ? await c.identity.current(stored).catch(() => undefined) : undefined;
        if (!caller) {
            await c.deps.store.conversations.update(conversation.id, { status: 'interrupted', ...c.letGo(), updatedAt: c.stamp() }, c.owner());
            await c.emit(conversation.id, 'done', { status: 'error', code: 'identity_ended', message: SENTENCES.identityEnded });
            return undefined;
        }
        let taken: Run;
        try {
            taken = c.claim(conversation.id, caller, false);
        } catch {
            return undefined;
        }
        if (!(await c.deps.store.conversations.update(conversation.id, { status: 'running', updatedAt: c.stamp() }, { ...c.owner()!, status: 'restarting' }))) {
            c.release(taken);
            return undefined;
        }
        return taken;
    });
    if (!run) return;
    await c.emit(conversation.id, 'turn', { turnId: run.turnId });
    c.launch(run, true);
}

/** The identity ended: calls that nobody decided are closed, the decided and the pending ones wait for **Continue**; the commands the conversation started stop. */
export async function endIdentity(c: RunnerCtx, run: Run): Promise<void> {
    await c.locked(run.conversationId, async () => {
        if (await c.notOurs(run)) return;
        await c.closeOpenCalls(run.conversationId, SENTENCES.identityEndedCall, { keep: (a) => a !== undefined });
        if (!(await c.deps.store.conversations.update(run.conversationId, { status: 'interrupted', ...c.letGo(), updatedAt: c.stamp() }, c.owner()))) return c.lose(run.conversationId);
        await c.emit(run.conversationId, 'done', { status: 'error', code: 'identity_ended', message: SENTENCES.identityEnded });
        c.release(run);
    });
    await c.deps.shell?.stopStartedBy({ kind: 'ai', id: run.conversationId }).catch(() => undefined);
}
