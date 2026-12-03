/**
 * The public-api plugin's `api usage` terminal command through POST /execute: your own usage per token and day
 * with the quota, --days, --json, another account by name or id (tokens:read), no tokens, unknown users and bad
 * arguments.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { createCliServer, CliServerResult } from '../create-cli-server';
import type { UsersPluginResult } from '../../plugins/users/index';
import { CliPublicApiBuilder, InMemoryPublicApiUsageStore, PublicApiQuota, formatAccountUsage, formatQuota } from '@qodalis/cli-server-plugin-public-api';
import { protect, runCommand } from './command-test-helpers';

const disposables: Array<() => void> = [];
afterEach(() => {
    while (disposables.length) disposables.pop()!();
});

const NOW = new Date('2026-11-25T12:00:00Z');

async function start(quota?: (userName: string) => PublicApiQuota) {
    const cli = createCliServer();
    cli.builder.addPermissions([{ name: 'rates:read', description: 'Rates', group: 'Rates' }]);
    const { plugin: users, tokens } = await protect(cli, {
        alice: ['commands:execute', 'rates:read'],
        auditor: ['commands:execute', 'tokens:read'],
    });
    const store = new InMemoryPublicApiUsageStore();
    const builder = new CliPublicApiBuilder().setUsers(users).setUsageStore(store).setClock(() => NOW);
    if (quota) builder.setQuota((caller) => quota(caller.userName));
    cli.mountPlugin(builder.build());
    disposables.push(() => {
        users.dispose();
        cli.eventSocketManager.dispose();
        cli.logSocketManager.dispose();
    });
    return { cli, users, store, tokens };
}

/** A host token of the user and `requests` counted on each of the days (`{ '2026-11-25': 3 }`). */
async function tokenWithUsage(users: UsersPluginResult, store: InMemoryPublicApiUsageStore, userName: string, name: string, requests: Record<string, number>) {
    const user = (await users.userStore.getUser(userName))!;
    const { apiToken } = await users.apiTokens.create(user.id, { name, audience: 'host', permissions: ['rates:read'] });
    for (const [day, n] of Object.entries(requests)) {
        for (let i = 0; i < n; i++) await store.increment(apiToken.id, user.id, day);
    }
    return { user, tokenId: apiToken.id };
}

describe('api command', () => {
    it('is registered as api with usage, needing no permission beyond commands:execute', async () => {
        const { cli } = await start();
        const root = cli.registry.findProcessor('api')!;
        expect(root.requiredPermissions).toBeUndefined();
        expect(root.processors!.map((p) => [p.command, p.requiredPermissions])).toEqual([['usage', undefined]]);
    });

    it('api usage: your requests per day and token, totals, today and the quota', async () => {
        const { cli, users, store, tokens } = await start(() => ({ requestsPerDay: 1000, requestsPerMinute: 60 }));
        await tokenWithUsage(users, store, 'alice', 'website', { '2026-11-25': 3, '2026-11-24': 2, '2026-11-10': 9 });
        await tokenWithUsage(users, store, 'alice', 'ci-bot', { '2026-11-25': 10 });
        const res = await runCommand(cli, 'api usage --days 3', tokens.alice);
        expect(res.exitCode).toBe(0);
        expect(res.plain).toBe(
            [
                'User: alice',
                'Requests today: 13',
                'Quota: 1000 per day, 60 per minute',
                'Day | website | ci-bot | Total',
                '2026-11-23 | 0 | 0 | 0',
                '2026-11-24 | 2 | 0 | 2',
                '2026-11-25 | 3 | 10 | 13',
                'Total | 5 | 10 | 15',
            ].join('\n'),
        );
        // api alone is api usage, 7 days by default
        expect((await runCommand(cli, 'api', tokens.alice)).plain.split('\n')).toHaveLength(3 + 1 + 7 + 1);
        expect((await runCommand(cli, 'api usage --days 30', tokens.alice)).plain).toContain('\nTotal | 14 | 10 | 24');
    });

    it('api usage (v2): a key-value, then a table with one number column per token and Total', async () => {
        const { cli, users, store, tokens } = await start(() => ({ requestsPerDay: 1000, requestsPerMinute: 60 }));
        await tokenWithUsage(users, store, 'alice', 'website', { '2026-11-25': 3, '2026-11-24': 2 });
        await tokenWithUsage(users, store, 'alice', 'ci-bot', { '2026-11-25': 10 });
        const res = await runCommand(cli, 'api usage --days 2', tokens.alice, { outputVersion: 2 });
        expect(res.exitCode).toBe(0);
        expect(res.body.outputs).toEqual([
            {
                type: 'key-value',
                entries: [
                    { key: 'User', value: 'alice' },
                    { key: 'Requests today', value: 13, type: 'number' },
                    { key: 'Quota', value: '1000 per day, 60 per minute' },
                ],
            },
            {
                type: 'table',
                headers: ['Day', 'website', 'ci-bot', 'Total'],
                columns: [
                    { key: 'day', title: 'Day', type: 'text' },
                    { key: 'token1', title: 'website', type: 'number' },
                    { key: 'token2', title: 'ci-bot', type: 'number' },
                    { key: 'total', title: 'Total', type: 'number' },
                ],
                rows: [
                    ['2026-11-24', 2, 0, 2],
                    ['2026-11-25', 3, 10, 13],
                    ['Total', 5, 10, 15],
                ],
            },
        ]);
    });

    it('--json: the account usage with the days asked for', async () => {
        const { cli, users, store, tokens } = await start();
        const { user, tokenId } = await tokenWithUsage(users, store, 'alice', 'website', { '2026-11-25': 4 });
        const res = await runCommand(cli, 'api usage --days 2 --json', tokens.alice, { outputVersion: 2 });
        expect(res.exitCode).toBe(0);
        expect(res.body.outputs).toHaveLength(1);
        expect(res.body.outputs[0].type).toBe('text');
        const body = JSON.parse(res.text);
        // byte for byte: indented by 2
        expect(res.text).toBe(JSON.stringify(body, null, 2));
        expect(body).toEqual({
            user: { id: user.id, name: 'alice' },
            days: 2,
            today: 4,
            quota: { requestsPerDay: null, requestsPerMinute: null },
            tokens: [
                {
                    tokenId,
                    name: 'website',
                    usage: { today: 4, last30Days: 4, days: [{ date: '2026-11-24', requests: 0 }, { date: '2026-11-25', requests: 4 }] },
                },
            ],
        });
    });

    it('an account without tokens, unlimited', async () => {
        const { cli, tokens } = await start();
        const res = await runCommand(cli, 'api usage', tokens.alice, { outputVersion: 2 });
        expect(res.exitCode).toBe(0);
        expect(res.body.outputs[1]).toEqual({ type: 'text', value: 'alice has no API tokens.', style: 'info' });
        expect((await runCommand(cli, 'api usage', tokens.alice)).plain).toBe(['User: alice', 'Requests today: 0', 'Quota: unlimited', 'alice has no API tokens.'].join('\n'));
    });

    it("another account's usage needs tokens:read; by name or id", async () => {
        const { cli, users, store, tokens } = await start();
        const { user } = await tokenWithUsage(users, store, 'alice', 'website', { '2026-11-25': 1 });
        const refused = await runCommand(cli, 'api usage --user auditor', tokens.alice);
        expect(refused.body.outputs).toEqual([{ type: 'text', value: "Error: another account's usage needs tokens:read", style: 'error' }]);
        expect(refused.exitCode).toBe(1);
        expect((await runCommand(cli, 'api usage --user alice', tokens.auditor)).plain).toContain('User: alice\nRequests today: 1');
        expect((await runCommand(cli, `api usage --user ${user.id}`, tokens.auditor)).plain).toContain('User: alice\nRequests today: 1');
        expect((await runCommand(cli, 'api usage --user ALICE', tokens.root)).plain).toContain('User: alice\nRequests today: 1');
        // naming yourself needs nothing more
        expect((await runCommand(cli, 'api usage --user alice', tokens.alice)).plain).toContain('User: alice\nRequests today: 1');
    });

    it('refuses unknown users and bad arguments', async () => {
        const { cli, tokens } = await start();
        const fails = async (line: string, error: string) => {
            const res = await runCommand(cli, line, tokens.root);
            expect(res.body.outputs, line).toEqual([{ type: 'text', value: error, style: 'error' }]);
            expect(res.exitCode, line).toBe(1);
        };
        await fails('api usage --user nobody', 'Error: user not found: nobody');
        await fails('api usage --user', 'Error: --user needs a name or id');
        for (const bad of ['0', '31', 'x', '2.5']) await fails(`api usage --days ${bad}`, 'Error: --days must be a whole number from 1 to 30');
    });

    it('the quota as the resolver gives it for the account', async () => {
        const { cli, tokens } = await start((name) => (name === 'alice' ? { requestsPerDay: 0, requestsPerMinute: null } : { requestsPerDay: null, requestsPerMinute: 5 }));
        expect((await runCommand(cli, 'api usage', tokens.alice)).plain).toContain('Quota: no API access');
        expect((await runCommand(cli, 'api usage', tokens.auditor)).plain).toContain('Quota: 5 per minute');
    });

    it('anonymous callers are refused (the users plugin protects the server)', async () => {
        const { cli } = await start();
        expect((await runCommand(cli, 'api usage')).status).toBe(401);
    });

    it('formatAccountUsage (exported) still gives the former text', async () => {
        const usage = {
            today: 3,
            quota: { requestsPerDay: null, requestsPerMinute: null },
            tokens: [{ tokenId: 't', name: 'web', usage: { today: 3, last30Days: 3, days: [{ date: '2026-11-25', requests: 3 }] } }],
        };
        expect(formatAccountUsage('alice', usage as any, 1)).toBe(
            ['alice: 3 request(s) today (every token, revoked ones too)', 'Quota: unlimited', 'Day         web  Total', '2026-11-25    3      3', 'Total         3      3'].join('\n'),
        );
    });

    it('formatQuota', () => {
        expect(formatQuota({ requestsPerDay: null, requestsPerMinute: null })).toBe('unlimited');
        expect(formatQuota({ requestsPerDay: 10, requestsPerMinute: null })).toBe('10 per day');
        expect(formatQuota({ requestsPerDay: 10, requestsPerMinute: -1 })).toBe('no API access');
    });
});
