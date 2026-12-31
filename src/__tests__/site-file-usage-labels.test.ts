/** Where a file is used: a site's name, page count and link are shown to those who have site:read; anyone else learns only that a site uses the file. No caller (the server itself) sees everything. */
import { afterEach, describe, expect, it } from 'vitest';
import type { FileService } from '../filesystem/file-service';
import { STORES, api, startSite, upload, type Harness } from './site/site-test-helpers';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
const harnesses: Harness[] = [];
afterEach(async () => {
    while (harnesses.length) await harnesses.pop()!.dispose();
});

describe.each(STORES)('file usage labels (%s store)', (kind) => {
    it('without site:read the label is generic (no name, no count, no link), in the usage answer and in the 409 of a delete; with it and without a caller the full label', async () => {
        const h = await startSite(kind, { server: { allowedHosts: ['*'] } });
        harnesses.push(h);
        const a = api(h);
        const site = await a.site({ name: 'Secret Launch', pathPrefix: '' });
        const media = (await upload(a, site.id, PNG, 'pic.png')).body;
        const files = h.cli.builder.pluginServices.get('filesystem.files') as FileService;
        const labels = async (caller?: { can(p: string): boolean }) => (await files.usages([media.path], caller)).items[0].usages;
        const hidden = await labels({ can: () => false });
        expect(hidden).toEqual([{ plugin: 'site', label: 'Used by a site', link: '' }]);
        expect(JSON.stringify(hidden)).not.toContain('Secret Launch');
        const other = await labels({ can: (p) => p === 'site:read' });
        expect(other[0].label).toMatch(/^Site Secret Launch: \d+ pages?$/);
        expect(other[0].link).toBeTruthy();
        expect((await labels())[0].label).toContain('Secret Launch');
        // the refusal to delete a used file names no site to someone who may not read it
        const refused = await files.remove(media.path, { caller: { can: () => false } }).then(() => undefined, (e) => e);
        expect(refused?.status).toBe(409);
        expect(refused?.code).toBe('in_use');
        expect(JSON.stringify(refused?.extra)).toContain('Used by a site');
        expect(JSON.stringify(refused?.extra)).not.toContain('Secret Launch');
        expect(refused?.message ?? '').not.toContain('Secret Launch');
    });
});
