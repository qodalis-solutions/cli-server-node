/** The pure rules of the AI assistant (approval decision, argument hash, own-settings guard, tool selection, truncation, budget), each against its key of the shared vectors file. */
import { describe, expect, it } from 'vitest';
import { createHash } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import { SHELL_ASK_TOOLS, argsHash, decideApproval } from '../../plugins/ai/approvals';
import { OWN_SETTINGS_MESSAGE, targetsOwnSettings } from '../../plugins/ai/guard';
import { filterVisible, matchesList, selectTools, type AiToolInfo } from '../../plugins/ai/tool-list';
import { truncateMiddle } from '../../plugins/ai/truncate';
import { billableTokens, utcDayRange, utcMonthRange } from '../../plugins/ai/budget';

const vectors = JSON.parse(readFileSync(join(__dirname, 'fixtures', '2026-12-30-ai-assistant-vectors.json'), 'utf8'));

const info = (t: { name: string; provider: string }): AiToolInfo => ({ name: t.name, description: `tool ${t.name}`, inputSchema: { type: 'object', properties: {} }, requiredPermissions: [], provider: t.provider, hasPreview: false });

describe('approval decision (vectors approvalDecisions)', () => {
    it('the shell tools that ask are shell_run, shell_start and shell_stop', () => {
        expect([...SHELL_ASK_TOOLS].sort()).toEqual(['shell_run', 'shell_start', 'shell_stop']);
    });
    for (const c of vectors.approvalDecisions.cases) {
        it(c.name, () => {
            expect(decideApproval({ tool: c.tool, cls: c.class, alwaysAsk: c.alwaysAsk, grants: c.grants })).toEqual(c.expected);
        });
    }
});

describe('argument hash (vectors argsHash)', () => {
    const canonicalOf = (text: string) => argsHash(JSON.parse(text));
    for (const c of vectors.argsHash.cases) {
        it(`hashes ${c.args} as the sha256 of ${c.canonical}`, () => {
            expect(createHash('sha256').update(c.canonical, 'utf8').digest('hex')).toBe(c.sha256);
            expect(argsHash(JSON.parse(c.args))).toBe(c.sha256);
        });
    }
    for (const [a, b] of vectors.argsHash.same) {
        it(`${a} and ${b} give one hash`, () => {
            expect(canonicalOf(a)).toBe(canonicalOf(b));
        });
    }
    for (const [a, b] of vectors.argsHash.different) {
        it(`${a} and ${b} differ`, () => {
            expect(canonicalOf(a)).not.toBe(canonicalOf(b));
        });
    }
    it('leaves out keys whose value is undefined, as JSON does', () => {
        expect(argsHash({ a: 1, b: undefined })).toBe(argsHash({ a: 1 }));
    });
});

describe('own settings guard (vectors ownSettingsGuard)', () => {
    it('the refusal sentence is the one of the vectors', () => {
        expect(OWN_SETTINGS_MESSAGE).toBe(vectors.ownSettingsGuard.message);
    });
    for (const c of vectors.ownSettingsGuard.cases) {
        it(c.name, () => {
            expect(targetsOwnSettings(c.tool, c.args)).toBe(c.expected);
        });
    }
});

describe('tool list (vectors toolList)', () => {
    const builtin = vectors.toolList.builtin.map((name: string) => info({ name, provider: 'ai' }));
    for (const c of vectors.toolList.selection) {
        it(c.name, () => {
            const out = selectTools({ visible: c.visible.map(info), builtin, ...(c.pagePlugin ? { pagePlugin: c.pagePlugin } : {}), loaded: c.loaded });
            expect(out.map((t) => t.name)).toEqual(c.expected);
        });
    }
    for (const c of vectors.toolList.matches) {
        it(`matchesList(${c.name}, ${JSON.stringify(c.list)}) is ${c.expected}`, () => {
            expect(matchesList(c.name, c.list)).toBe(c.expected);
        });
    }
    for (const c of vectors.toolList.filter) {
        it(c.name, () => {
            const out = filterVisible(c.visible.map((name: string) => info({ name, provider: 'x' })), { tools: c.tools, exclude: c.exclude, shell: c.shell });
            expect(out.map((t) => t.name)).toEqual(c.expected);
        });
    }
});

describe('truncation (vectors truncation)', () => {
    const textOf = (pattern: string, length: number) => pattern.repeat(Math.ceil(length / pattern.length)).slice(0, length);
    for (const c of vectors.truncation.cases) {
        it(c.name, () => {
            const input = textOf(c.input.pattern, c.input.length);
            const out = truncateMiddle(input, c.limit);
            expect(out.truncated).toBe(c.expected.truncated);
            expect(out.text.length).toBe(c.expected.length);
            if (!c.expected.truncated) {
                expect(out.text).toBe(input);
                return;
            }
            const marker = `\n[... ${c.expected.cut} characters cut ...]\n`;
            expect(out.text).toBe(input.slice(0, c.expected.headLength) + marker + input.slice(input.length - c.expected.tailLength));
            expect(out.text.length).toBeLessThanOrEqual(c.limit);
        });
    }
});

describe('budget (vectors budget)', () => {
    for (const c of vectors.budget.billable) {
        it(`${c.name}: ${c.expected}`, () => {
            expect(billableTokens(c.usage)).toBe(c.expected);
        });
    }
    for (const c of vectors.budget.dayRange) {
        it(`the UTC day of ${c.now}`, () => {
            const r = utcDayRange(new Date(c.now));
            expect([r.from.toISOString(), r.to.toISOString()]).toEqual([c.from, c.to]);
        });
    }
    for (const c of vectors.budget.monthRange) {
        it(`the UTC month of ${c.now}`, () => {
            const r = utcMonthRange(new Date(c.now));
            expect([r.from.toISOString(), r.to.toISOString()]).toEqual([c.from, c.to]);
        });
    }
    it('the last second of a year and the first of the next are in different days', () => {
        expect(utcDayRange(new Date('2026-12-31T23:59:59Z')).from.getTime()).not.toBe(utcDayRange(new Date('2027-01-01T00:00:00Z')).from.getTime());
    });
});
