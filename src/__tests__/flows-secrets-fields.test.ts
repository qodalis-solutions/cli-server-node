/** `{{ secrets["prod/db"].password }}` beside `{{ secrets.NAME }}`: a field of a vault secret in a flow, a missing field unresolved like a missing secret. */
import { describe, it, expect } from 'vitest';
import { evaluate, isBareSecretReference, parseExpression, renderTemplate } from '@qodalis/cli-server-abstractions';
import { createSecretResolver, SecretMasker } from '../../plugins/flows/secrets';

const vault: Record<string, string> = { 'prod/db': 'pw-default', 'prod/db#username': 'ann', 'prod/db#password': 'pw-default', 'plain': 'plain-value-1', 'cfg#smtp.user': 'u' };
const resolve = createSecretResolver({ env: {}, service: { get: (name: string) => vault[name] ?? null } });

function ctx(masker = new SecretMasker()) {
    return { masker, context: { secrets: masker.reader(resolve) } };
}

describe('secrets in expressions', () => {
    it('recognizes secrets.NAME, secrets["a/b"] and a field of either as the bare reference', () => {
        for (const text of ['secrets.NAME', 'secrets["prod/db"]', 'secrets["prod/db"].password', 'secrets.db.password', 'secrets["prod/db"]["password"]']) {
            expect(isBareSecretReference(parseExpression(text)), text).toBe(true);
        }
        for (const text of ['secrets["prod/db"].a.b', 'secrets["a"][x]', 'upper(secrets.NAME)', 'secrets.NAME + "x"', 'secrets']) {
            expect(isBareSecretReference(parseExpression(text)), text).toBe(false);
        }
    });

    it('reads a field beside the whole secret and the first-round form', () => {
        const { context } = ctx();
        expect(evaluate('secrets["prod/db"].password', context)).toBe('pw-default');
        expect(evaluate('secrets["prod/db"].username', context)).toBe('ann');
        expect(evaluate('secrets["prod/db"]["username"]', context)).toBe('ann');
        expect(evaluate('secrets["prod/db"]', context)).toBe('pw-default');
        expect(evaluate('secrets.plain', context)).toBe('plain-value-1');
        expect(evaluate('secrets.cfg.smtp', context)).toBe(null);
        expect(renderTemplate('u={{ secrets["prod/db"].username }} p={{ secrets["prod/db"].password }}', context)).toBe('u=ann p=pw-default');
    });

    it('a missing field is unresolved like a missing secret, and every value read is masked', () => {
        const { context, masker } = ctx();
        expect(evaluate('secrets["prod/db"].nope', context)).toBe(null);
        expect(evaluate('secrets["missing"].password', context)).toBe(null);
        expect(evaluate('secrets.missing', context)).toBe(null);
        evaluate('secrets["prod/db"].username', context);
        evaluate('secrets["prod/db"].password', context);
        // a value under 4 characters is not masked (the rule of the masker), a longer one is
        expect(masker.text('login ann / pw-default')).toBe('login ann / ***');
        expect(masker.text('x pw-default y')).toBe('x *** y');
    });

    it('a secret expression that is more than a field is still refused', () => {
        const { context } = ctx();
        expect(() => evaluate('upper(secrets["prod/db"].password)', context)).toThrow(/secrets can only be read/);
        expect(() => evaluate('secrets["prod/db"].password + "x"', context)).toThrow(/secrets can only be read/);
    });
});
