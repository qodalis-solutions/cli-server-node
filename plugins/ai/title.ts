/** The title of a conversation (spec 4.3 step 6): made with the small model after the first completed turn, shown to the person as a `title` event. */
import type { Run, RunnerCtx } from './runner-context';

const TITLE_SYSTEM = 'Write a title of at most six words for this conversation. Answer with the title only: no quotes, no full stop, in the language of the person.';
const MAX_TITLE = 80;
const MAX_QUOTED = 1500;

/** The title as a person reads it: the first line without quotes or a closing full stop, cut to 80 characters. */
export function cleanTitle(text: string): string {
    const line = text.split('\n').map((l) => l.trim()).find(Boolean) ?? '';
    const bare = line.replace(/^["'`“”«»*#\s]+/, '').replace(/["'`“”«»*\s.]+$/, '').trim();
    return bare.length > MAX_TITLE ? `${bare.slice(0, MAX_TITLE - 1).trimEnd()}…` : bare;
}

/** Gives an untitled conversation a title; a failure (a budget, a provider) leaves it untitled and the turn as it ended. */
export async function makeTitle(c: RunnerCtx, run: Run): Promise<void> {
    const completion = c.deps.completion;
    if (!completion || run.lost) return;
    try {
        const conversation = await c.deps.store.conversations.get(run.conversationId);
        if (!conversation || conversation.title) return;
        const stored = await c.deps.store.messages.all(run.conversationId);
        const say = (role: 'user' | 'assistant'): string =>
            stored
                .find((m) => m.role === role)
                ?.parts.map((p) => (p.kind === 'text' ? p.text : ''))
                .join(' ')
                .slice(0, MAX_QUOTED) ?? '';
        const asked = say('user');
        if (!asked.trim()) return;
        const prompt = `Person: ${asked}\nAssistant: ${say('assistant')}`;
        const out = await completion.generate({
            purpose: 'title',
            userId: run.userId,
            conversationId: run.conversationId,
            which: 'small',
            system: TITLE_SYSTEM,
            messages: [{ role: 'user', parts: [{ kind: 'text', text: prompt }] }],
            maxOutputTokens: 40,
            signal: c.background,
        });
        const title = cleanTitle(out.text);
        if (!title) return;
        // Another turn may have named it meanwhile
        if ((await c.deps.store.conversations.get(run.conversationId))?.title) return;
        await c.deps.store.conversations.update(run.conversationId, { title });
        await c.emit(run.conversationId, 'title', { title });
    } catch (error) {
        c.deps.logger?.debug(`ai: no title for conversation ${run.conversationId}: ${(error as Error)?.message ?? error}`);
    }
}
