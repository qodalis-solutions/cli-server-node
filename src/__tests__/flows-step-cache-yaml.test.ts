/** The step `cache` option and `cache.invalidate` in YAML: read, write, round trip, catalog, validation messages. */
import { describe, expect, it } from 'vitest';
import { FlowStepRegistry, registerBuiltInSteps } from '../../plugins/flows/steps/registry';
import { readFlowYaml } from '../../plugins/flows/yaml/read';
import { writeFlowYaml } from '../../plugins/flows/yaml/write';

const registry = new FlowStepRegistry();
registerBuiltInSteps(registry);

const doc = `name: rates
title: Rates
permissions: [http:request, flows:cache]
trigger:
  type: manual
steps:
  - id: rate
    type: http
    url: https://example.com/rate
    cache:
      key: "{{ trigger.input.code }}"
      ttl_seconds: 300
  - id: drop
    type: invalidate_cache
    namespace: flows.steps
    tags: [flow:other]
  - id: done
    type: end
`;

describe('YAML', () => {
    it('reads cache.ttl_seconds and the short name invalidate_cache, writes them back the same', () => {
        const read = readFlowYaml(doc, registry, { cacheNamespaces: () => [] });
        expect(read.errors).toEqual([]);
        const nodes = read.flows[0].definition.nodes;
        expect(nodes.find((n) => n.id === 'rate')!.config.cache).toEqual({ key: '{{ trigger.input.code }}', ttlSeconds: 300 });
        expect(nodes.find((n) => n.id === 'drop')).toMatchObject({ type: 'cache.invalidate', config: { namespace: 'flows.steps', tags: ['flow:other'] } });
        const written = writeFlowYaml([{ name: 'rates', title: 'Rates', definition: read.flows[0].definition }], registry);
        expect(written).toContain('ttl_seconds: 300');
        expect(written).toContain('type: invalidate_cache');
        const again = readFlowYaml(written, registry, { cacheNamespaces: () => [] });
        expect(again.errors).toEqual([]);
        expect(again.flows[0].definition).toEqual(read.flows[0].definition);
    });

    it('a cache on a POST names the problem with the line', () => {
        const bad = doc.replace('type: http\n', 'type: http\n    method: POST\n');
        const read = readFlowYaml(bad, registry, {});
        expect(read.errors.map((e) => `${e.code} ${e.field} ${e.message}`).join('\n')).toMatch(/cache.*only for method GET/);
    });

    it('a namespace of another plugin is refused unless the option lists it', () => {
        const other = doc.replace('namespace: flows.steps', 'namespace: content');
        expect(readFlowYaml(other, registry, {}).errors.map((e) => e.field)).toContain('namespace');
        expect(readFlowYaml(other, registry, { cacheNamespaces: () => ['content'] }).errors).toEqual([]);
    });
});

describe('the catalog', () => {
    it('shows the cache option of the http and command steps (the generated form) and the new step', () => {
        const catalog = registry.catalog();
        for (const type of ['action.http', 'action.command']) {
            const entry = catalog.find((e) => e.type === type)!;
            expect((entry.configSchema.properties as any).cache).toMatchObject({ type: 'object', properties: { key: { type: 'string' }, ttlSeconds: { type: 'integer', minimum: 1, maximum: 86400 } }, required: ['key', 'ttlSeconds'] });
            expect((entry.outputSchema!.properties as any).cached).toMatchObject({ type: 'boolean' });
        }
        const invalidate = catalog.find((e) => e.type === 'cache.invalidate')!;
        expect(invalidate).toMatchObject({ group: 'action', requiredPermissions: ['flows:cache'], ports: ['out'] });
        expect(Object.keys(invalidate.configSchema.properties as object)).toEqual(['namespace', 'tags', 'keys']);
    });
});
