/**
 * Drift check: the two files the `ai` plugin copies from web-cli (the shared test vectors and the operator guide) must be what web-cli has now.
 * Skipped when the sibling `web-cli` folder is absent (a standalone clone, CI of this repository alone).
 * The guide is compared with what `web-cli/tools/build-assistant-guide.js` builds from `docs/assistant/`.
 */
import { describe, expect, it } from 'vitest';
import { execFileSync } from 'child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';

const webCli = resolve(__dirname, '../../../web-cli');
const vectorsName = '2026-12-30-ai-assistant-vectors.json';
const here = (...parts: string[]): string => resolve(__dirname, '../..', ...parts);

// A web-cli on another branch may lack the files: that is skipped too, not an error.
const hasSources = existsSync(join(webCli, 'docs/superpowers/specs', vectorsName)) && existsSync(join(webCli, 'tools/build-assistant-guide.js')) && existsSync(join(webCli, 'docs/assistant'));

describe.skipIf(!hasSources)('shared files match the sibling web-cli', () => {
    it('the vectors file is a byte-for-byte copy', () => {
        const source = readFileSync(join(webCli, 'docs/superpowers/specs', vectorsName));
        const copy = readFileSync(here('src/__tests__/fixtures', vectorsName));
        expect(copy.equals(source)).toBe(true);
    });

    it('plugins/ai/assistant-guide.json is what the build tool makes of docs/assistant', () => {
        const dir = mkdtempSync(join(tmpdir(), 'assistant-guide-'));
        try {
            const out = join(dir, 'guide.json');
            execFileSync('node', [join(webCli, 'tools/build-assistant-guide.js'), '--out', out]);
            expect(readFileSync(here('plugins/ai/assistant-guide.json'), 'utf8')).toBe(readFileSync(out, 'utf8'));
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});
