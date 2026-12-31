/** The pure rules of the AI assistant (approval decision, argument hash, own-settings guard, tool selection, truncation, budget), each against its key of the shared vectors file. */
import { describe, expect, it } from 'vitest';
import { createHash } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import { SHELL_ASK_TOOLS, argsHash, decideApproval } from '../../plugins/ai/approvals';
import { OWN_SETTINGS_MESSAGE, targetsOwnSettings } from '../../plugins/ai/guard';
import { pickGuideTopic, preloadNames, runBuiltin } from '../../plugins/ai/builtin-tools';
import { filterVisible, matchesList, selectTools, toolAreas, type AiToolInfo } from '../../plugins/ai/tool-list';
import { truncateMiddle } from '../../plugins/ai/truncate';
import { billableTokens, utcDayRange, utcMonthRange } from '../../plugins/ai/budget';
import { buildInstructions, serverInfoOf } from '../../plugins/ai/instructions';
import { AiCompletion, UNKNOWN_CAPABILITIES } from '../../plugins/ai/completion';
import { AiProviders } from '../../plugins/ai/providers';
import { MemoryAiStore } from '../../plugins/ai/memory-store';
import type { AiCapabilities, AiModelInfo } from '../../plugins/ai/model';
import type { AiSettings } from '../../plugins/ai/turn';

const vectors = JSON.parse(readFileSync(join(__dirname, 'fixtures', '2026-12-30-ai-assistant-vectors.json'), 'utf8'));

const info = (t: { name: string; provider: string; description?: string }): AiToolInfo => ({ name: t.name, description: t.description ?? `tool ${t.name}`, inputSchema: { type: 'object', properties: {} }, requiredPermissions: [], provider: t.provider, hasPreview: false });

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
    for (const c of vectors.toolList.areas.cases) {
        it(`toolAreas: ${c.name}`, () => {
            expect(toolAreas(c.visible.map((name: string) => info({ name, provider: 'x' })))).toBe(c.expected ?? undefined);
        });
    }
    for (const c of vectors.toolList.search.cases) {
        it(`tools_search: ${c.name}`, () => {
            const visible = vectors.toolList.search.tools.map((t: { name: string; provider: string; description: string }) => info(t));
            const out = runBuiltin('tools_search', { query: c.query, ...(c.limit ? { limit: c.limit } : {}) }, { visible, guide: [] });
            expect({ text: out.text, loaded: out.loaded }).toEqual(c.expected);
            expect(out.isError).toBe(false);
        });
    }
    for (const c of vectors.toolList.preload.cases) {
        it(`preload: ${c.name}`, () => {
            const visible = vectors.toolList.preload.tools.map((t: { name: string; provider: string; description: string; readOnly?: boolean }) => ({ ...info(t), ...(t.readOnly ? { annotations: { readOnlyHint: true } } : {}) }));
            expect(preloadNames(c.message, visible, vectors.toolList.preload.guide)).toEqual(c.expected);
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

describe('instructions (vectors instructions)', () => {
    for (const c of vectors.instructions.cases) {
        it(c.name, () => {
            expect(buildInstructions(c.input)).toBe(c.text);
        });
    }
    it('the text of the three stable paragraphs does not depend on the person or the page (the prefix can be cached)', () => {
        const [a, b] = vectors.instructions.cases;
        expect(a.text.split('\n\n').slice(0, 3)).toEqual(b.text.split('\n\n').slice(0, 3));
    });
});

describe('guide topic pick (vectors guidePick)', () => {
    for (const c of vectors.guidePick.cases) {
        it(`${c.message} -> ${c.expected}`, () => {
            expect(pickGuideTopic(c.message, vectors.guidePick.guide)?.topic ?? null).toBe(c.expected);
        });
    }
});

describe('server info of the instructions', () => {
    it('plugins come from `plugins`, never from `features`; missing is an empty list', () => {
        expect(serverInfoOf({ name: 'S', version: '1', features: ['mcp'], plugins: ['ai', 'users'] } as never).plugins).toEqual(['ai', 'users']);
        expect(serverInfoOf({ name: 'S', version: '1', features: ['mcp'] } as never).plugins).toEqual([]);
    });
});

describe('capabilities of a model (vectors capabilities)', () => {
    expect(vectors.capabilities.unknown).toEqual(UNKNOWN_CAPABILITIES);
    const caps = (images: boolean): AiCapabilities => ({ ...UNKNOWN_CAPABILITIES, images });
    for (const c of vectors.capabilities.cases) {
        it(c.name, () => {
            const connection = { name: 'main', type: 'ai-test', kind: 'ai', settings: {} };
            const providers = new AiProviders();
            if (c.settings.provider) providers.register({ type: 'test', title: 'Test', connectionType: 'ai-test', models: async () => [], chat: async function* () {} });
            const listed = (c.providerModels as Array<{ id: string; images: boolean }>).map((m): AiModelInfo => ({ id: m.id, capabilities: caps(m.images), listed: 'api' }));
            // the last list the provider gave
            (providers as unknown as { cache: Map<string, { at: number; models: AiModelInfo[] }> }).cache.set('main', { at: 0, models: listed });
            const settings = { model: c.settings.model, smallModel: c.settings.smallModel, models: (c.manual as Array<{ id: string; images: boolean }>).map((m): AiModelInfo => ({ id: m.id, capabilities: caps(m.images), listed: 'manual' })) } as unknown as AiSettings;
            const completion = new AiCompletion({ store: new MemoryAiStore(), providers, settings: () => settings, connection: () => (c.settings.connection ? connection : undefined) });
            const got = completion.capabilities(c.ask);
            if (c.expect === null) expect(got).toBeUndefined();
            else expect(got).toEqual(c.expect === 'unknown' ? vectors.capabilities.unknown : { ...vectors.capabilities.unknown, ...c.expect });
        });
    }
});
