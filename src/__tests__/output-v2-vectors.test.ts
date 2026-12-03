/**
 * The shared test vectors of server output v2 (`fixtures/output-v2-vectors.json`, copied from
 * web-cli/docs/superpowers/specs/2026-12-03-server-output-v2-vectors.json): the same file runs on the Python and .NET
 * servers. The web-cli file is used when the workspace has it; a test keeps the copy equal to it.
 */
import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync } from 'fs';
import path from 'path';
import {
    CliCollectingOutput,
    CliOutputBlock,
    collectOutputBlocks,
    downgradeOutput,
    downgradeSequence,
    formatCell,
} from '@qodalis/cli-server-abstractions';

const COPY = path.join(__dirname, 'fixtures/output-v2-vectors.json');
const SPEC = path.resolve(__dirname, '../../../web-cli/docs/superpowers/specs/2026-12-03-server-output-v2-vectors.json');
const SOURCE = existsSync(SPEC) ? SPEC : COPY;

const vectors = JSON.parse(readFileSync(SOURCE, 'utf8')) as {
    cells: Array<{ type: string; value: unknown; plain: string }>;
    downgrade: Array<{ name: string; block: CliOutputBlock; v1: unknown[] }>;
    sequence: Array<{ name: string; blocks: CliOutputBlock[]; v1: unknown[]; collectedV2: unknown[] }>;
};

describe('output v2 vectors', () => {
    it.runIf(existsSync(SPEC))('the copy in this repo equals the web-cli spec file', () => {
        expect(JSON.parse(readFileSync(COPY, 'utf8'))).toEqual(JSON.parse(readFileSync(SPEC, 'utf8')));
    });

    describe('formatCell', () => {
        for (const c of vectors.cells) {
            it(`${c.type} ${JSON.stringify(c.value)} -> ${JSON.stringify(c.plain)}`, () => {
                expect(formatCell(c.type, c.value)).toBe(c.plain);
            });
        }
    });

    describe('downgradeOutput', () => {
        for (const v of vectors.downgrade) {
            it(v.name, () => {
                // Same keys and same key order as the vectors
                expect(JSON.stringify(downgradeOutput(v.block))).toBe(JSON.stringify(v.v1));
            });
        }
    });

    describe('sequence', () => {
        for (const s of vectors.sequence) {
            it(`${s.name}: v1`, () => {
                expect(downgradeSequence(s.blocks)).toEqual(s.v1);
                const out = new CliCollectingOutput({ version: 1 });
                for (const b of s.blocks) out.emit(b);
                expect(out.blocks).toEqual(s.v1);
            });
            it(`${s.name}: collected v2`, () => {
                expect(collectOutputBlocks(s.blocks)).toEqual(s.collectedV2);
                const out = new CliCollectingOutput({ version: 2 });
                for (const b of s.blocks) out.emit(b);
                expect(out.blocks).toEqual(s.collectedV2);
            });
        }
    });
});
