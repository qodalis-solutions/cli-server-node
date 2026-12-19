/** The reports plugin carries a copy of the messaging template renderer; both must render the same. */
import { describe, it, expect } from 'vitest';
import * as copy from '../../plugins/reports/template';
import * as original from '../../plugins/messaging/template';

const data = { params: { range: { from: '2026-12-01T00:00:00Z' }, n: 1234.5678 }, run: { startedAt: '2026-12-19T10:30:00Z' }, items: [{ name: 'a' }, { name: '<b>' }], empty: [], flag: true };
const templates = [
    'Hello {{ params.n | number:2 }}',
    '{{ run.startedAt | date:\'yyyy-MM-dd HH:mm\' }}',
    '{{#each items}}- {{ this.name }}\n{{/each}}',
    '{{#if flag}}yes{{else}}no{{/if}} {{#if empty}}x{{else}}empty{{/if}}',
    '{{{ params.n }}} {{ missing.path }} {{ params.range.from | upper }}',
];

describe('reports template renderer', () => {
    for (const t of templates) {
        it(t, () => {
            expect(copy.renderTemplate(t, data, 'text')).toBe(original.renderTemplate(t, data, 'text'));
            expect(copy.renderTemplate(t, data, 'html')).toBe(original.renderTemplate(t, data, 'html'));
        });
    }
    it('renders dates in the same time zone', () => {
        const t = "{{ run.startedAt | date:'yyyy-MM-dd HH:mm' }}";
        for (const timeZone of ['Europe/Chisinau', 'America/New_York', 'Nope/Zone', undefined]) {
            expect(copy.renderTemplate(t, data, 'text', { timeZone })).toBe(original.renderTemplate(t, data, 'text', { timeZone }));
        }
        expect(copy.renderTemplate(t, data, 'text', { timeZone: 'Europe/Chisinau' })).toBe('2026-12-19 12:30');
    });
    it('rejects the same syntax errors', () => {
        for (const bad of ['{{ x', '{{#if a}}', '{{ a | nope }}', '{{/if}}']) {
            expect(() => copy.compileTemplate(bad)).toThrow(copy.TemplateSyntaxError);
            expect(() => original.compileTemplate(bad)).toThrow();
        }
    });
    it('the file is a copy', async () => {
        const { readFileSync } = await import('fs');
        const { join } = await import('path');
        const a = readFileSync(join(__dirname, '..', '..', 'plugins', 'reports', 'template.ts'), 'utf8').split('\n').slice(1).join('\n');
        const b = readFileSync(join(__dirname, '..', '..', 'plugins', 'messaging', 'template.ts'), 'utf8');
        expect(a).toBe(b);
    });
});
