/** A choice value is checked against the whole list of its provider, not against the first 50 of an answer filtered by the value. */
import { describe, expect, it } from 'vitest';
import { CliStoredConfigProvider, cliConfigContext, type CliConfigChoice } from '@qodalis/cli-server-abstractions';
import { createCliServer } from '../create-cli-server';

// 120 values; the 100th is `item`, which every other value contains, so q=item matches all 120 and a cap of 50 would hide it
const ITEMS: CliConfigChoice[] = Array.from({ length: 120 }, (_, i) => ({ value: i === 99 ? 'item' : `item-${i}` }));

function rig(withHas: boolean, permission?: string) {
    const asked: string[] = [];
    const cli = createCliServer({
        configure: (b) => {
            b.addChoiceProvider('many', ({ q }) => (asked.push(`list:${q ?? ''}`), ITEMS.filter((c) => !q || c.value.includes(q))), { ...(withHas ? { has: (value: string) => (asked.push(`has:${value}`), ITEMS.some((c) => c.value === value)) } : {}), ...(permission ? { permission } : {}) });
            b.addConfigProvider(new CliStoredConfigProvider({ id: 'pick', title: 'Pick', sections: [{ id: 'main', settings: [{ key: 'one', type: 'string' as const, choices: { provider: 'many' } }, { key: 'some', type: 'string[]' as const, choices: { provider: 'many' } }] }] }));
        },
    });
    const update = (changes: Record<string, unknown>) => cli.builder.config.update('pick', 'main', { changes: changes as never }, cliConfigContext(undefined, 'api'));
    return { update, asked, cli };
}

describe('validating a choice value beyond the 50 a list shows', () => {
    it('an uncapped scan finds the 100th value of a provider that has no has(), and refuses an unknown one', async () => {
        const { update } = rig(false);
        expect((await update({ one: 'item' })).applied).toEqual(['one']);
        expect((await update({ some: ['item', 'item-119'] })).applied).toEqual(['some']);
        const err = (await update({ one: 'item-999' }).catch((e) => e)) as { status: number; errors: Record<string, string> };
        expect(err.status).toBe(400);
        expect(Object.keys(err.errors)).toEqual(['one']);
    });

    it('a provider with has() is asked for the exact value and nothing else', async () => {
        const { update, asked } = rig(true);
        expect((await update({ one: 'item' })).applied).toEqual(['one']);
        expect(asked).toEqual(['has:item']);
        const err = (await update({ one: 'nope' }).catch((e) => e)) as { status: number };
        expect(err.status).toBe(400);
        expect(asked).toEqual(['has:item', 'has:nope']);
    });

    it('a caller without the provider\'s permission is refused, with and without has(), and one with it is accepted', async () => {
        for (const withHas of [false, true]) {
            const { cli, update } = rig(withHas, 'choices:read');
            const lacking = cliConfigContext({ userName: 'u', permissions: ['config:write'] });
            const err = (await cli.builder.config.update('pick', 'main', { changes: { one: 'item' } as never }, lacking).catch((e) => e)) as { status: number };
            expect(err.status).toBe(400);
            const holder = cliConfigContext({ userName: 'u', permissions: ['config:write', 'choices:read'] });
            expect((await cli.builder.config.update('pick', 'main', { changes: { one: 'item' } as never }, holder)).applied).toEqual(['one']);
            expect(update).toBeTypeOf('function');
        }
    });
});
