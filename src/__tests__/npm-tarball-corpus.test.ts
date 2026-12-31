/** The shared strict tar reader: the file is a byte-for-byte copy of the store's, and the shared corpus (site-engine/vectors/npm-tarballs.json) gives the same answers. */
import { createHash } from 'crypto';
import { ENGINE_DIR } from './site/engine-dir';
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { describe, expect, it } from 'vitest';
import { readNpmTarball, TARBALL_LIMITS, TarballError } from '../../plugins/admin/services/npm-tarball';

const CORPUS = join(ENGINE_DIR, 'vectors', 'npm-tarballs.json');
const STORE_COPY = join(__dirname, '../../../plugins-store/server/src/marketplace/npm-tarball.ts');
const MINE = join(__dirname, '../../plugins/admin/services/npm-tarball.ts');
const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');

describe('npm-tarball.ts', () => {
    (existsSync(STORE_COPY) ? it : it.skip)('is the store\'s file, byte for byte', () => {
        expect(sha(readFileSync(MINE))).toBe(sha(readFileSync(STORE_COPY)));
    });

    (existsSync(CORPUS) ? describe : describe.skip)('the shared corpus', () => {
        const corpus = JSON.parse(readFileSync(CORPUS, 'utf8')) as { limits: Record<string, number>; cases: Array<{ name: string; gzipBase64: string; options?: Partial<typeof TARBALL_LIMITS>; expect: { files: Record<string, string> } | { refuse: string } }> };
        it('has the limits of the reader', () => {
            expect(corpus.limits).toEqual(TARBALL_LIMITS);
        });
        for (const c of corpus.cases) {
            it(c.name, () => {
                const bytes = Buffer.from(c.gzipBase64, 'base64');
                if ('refuse' in c.expect) {
                    let code: string | undefined;
                    try {
                        readNpmTarball(bytes, c.options);
                    } catch (err) {
                        expect(err).toBeInstanceOf(TarballError);
                        code = (err as TarballError).code;
                    }
                    expect(code).toBe(c.expect.refuse);
                } else {
                    const files = readNpmTarball(bytes, c.options);
                    expect(Object.fromEntries([...files].map(([path, content]) => [path, sha(content)]))).toEqual(c.expect.files);
                }
            });
        }
    });
});
