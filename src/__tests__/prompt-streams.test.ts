/** The prompt streams of /execute/stream: the pending prompt is registered before it is sent, so an answer cannot arrive before the wait. */
import { describe, expect, it } from 'vitest';
import { CliPromptStreams } from '../services/cli-prompt-streams';

describe('CliPromptStreams', () => {
    it('an answer that comes while the prompt is being sent (before ask() returns) resolves the wait at once', async () => {
        const streams = new CliPromptStreams(300);
        const stream = streams.open(undefined);
        const answer = stream.ask(
            { id: 'p1', kind: 'confirm', message: 'Sure?' } as never,
            () => {
                // the client answers as soon as it has the prompt: the entry is already pending
                expect(streams.answer({ streamId: stream.streamId, id: 'p1', value: true }, undefined)).toBeUndefined();
            },
        );
        await expect(Promise.race([answer, new Promise((r) => setTimeout(() => r('timeout'), 1000))])).resolves.toEqual({ value: true });
        stream.close();
    });

    it('an answer for a prompt that was not sent is refused, not kept', async () => {
        const streams = new CliPromptStreams(300);
        const stream = streams.open(undefined);
        expect(streams.answer({ streamId: stream.streamId, id: 'early', value: 'x' }, undefined)).toBe('Unknown or finished prompt');
        const sent: string[] = [];
        const answer = stream.ask({ id: 'early', kind: 'text', message: 'Name?' } as never, (d) => void sent.push(String(d.id)));
        expect(sent).toEqual(['early']);
        expect(streams.answer({ streamId: stream.streamId, id: 'early', value: 'x' }, undefined)).toBeUndefined();
        await expect(answer).resolves.toEqual({ value: 'x' });
        stream.close();
    });
});
