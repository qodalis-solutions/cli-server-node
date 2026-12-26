/** Each sign-in provider is in the health list from the start (`identity:<id>`): unknown until its first profile read, failing when it cannot be read (contract 37). */
import { afterEach, describe, expect, it } from 'vitest';
import { startHarness, type FakeProfile, type Harness } from './identity-test-helpers';

const octocat: FakeProfile = { id: 583231, login: 'octocat', name: 'The Octocat', avatar_url: 'https://a/u', emails: [{ email: 'octo@example.com', primary: true, verified: true }] };
let h: Harness | undefined;
afterEach(async () => {
    await h?.close();
    h = undefined;
});

describe('identity health', () => {
    it('lists the provider at start as unknown, ok after a profile was read, failing when the exchange failed, ok again after', async () => {
        h = await startHarness({ signUp: true });
        const entry = () => h!.cli.serviceHealth.get('identity:github');
        expect(entry()).toMatchObject({ id: 'identity:github', name: 'Sign-in: GitHub', description: 'GitHub sign-in', state: 'unknown' });
        h.fake.tokenError = { error: 'server_error' };
        await h.signIn(octocat);
        expect(entry()).toMatchObject({ state: 'failing' });
        expect((await h.cli.attention.collectAsync(true)).items.map((i) => i.id)).toContain('service:identity:github');
        h.fake.tokenError = undefined;
        await h.signIn(octocat);
        expect(entry()?.state).toBe('ok');
    });

    it('a code the person cannot use (access denied by them) does not fail the provider', async () => {
        h = await startHarness();
        await h.callback(undefined, 'error=access_denied');
        expect(h.cli.serviceHealth.get('identity:github')?.state).toBe('unknown');
    });
});
