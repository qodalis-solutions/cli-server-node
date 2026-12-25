/**
 * Writes the expected answers of the Docker plugin for its fixtures (`plugins/docker/fixtures/expected`): the
 * `/execute` answers of the commands (`commands.v2.jsonl`, `commands.v1.jsonl`) and the REST answers (`rest/*.json`), and the Overview vectors
 * (`fixtures/overview/history-vectors.json`, `events-vectors.json`).
 * `npm run generate:docker-expected`; `src/__tests__/docker-expected.test.ts` fails when a committed file differs.
 */
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { buildCommandTranscripts, buildRestAnswers } from '../src/__tests__/docker/transcripts';
import { buildEventsVectors, buildHistoryVectors } from '../src/__tests__/docker/overview-vectors';

const dir = join(__dirname, '..', 'plugins', 'docker', 'fixtures', 'expected');
const overviewDir = join(__dirname, '..', 'plugins', 'docker', 'fixtures', 'overview');

/**
 * Atomic: everything is built in memory and written to a temporary folder next to `expected` first; the committed
 * files are replaced only when every scenario succeeded. A failure leaves them untouched (the builders name the
 * scenario that failed).
 */
async function main(): Promise<void> {
    const commands = await buildCommandTranscripts();
    const rest = await buildRestAnswers();
    // pure and instant: built before anything is written
    const history = buildHistoryVectors();
    const events = buildEventsVectors();

    const parent = join(dir, '..');
    const staging = mkdtempSync(join(parent, '.expected-new-'));
    const backup = join(parent, `.expected-old-${process.pid}`);
    try {
        mkdirSync(join(staging, 'rest'));
        writeFileSync(join(staging, 'commands.v2.jsonl'), commands.v2);
        writeFileSync(join(staging, 'commands.v1.jsonl'), commands.v1);
        for (const [name, text] of Object.entries(rest)) writeFileSync(join(staging, 'rest', name), text);
        // swap the folders: the old one is only removed after the new one is in place
        if (existsSync(dir)) renameSync(dir, backup);
        try {
            renameSync(staging, dir);
        } catch (err) {
            if (existsSync(backup)) renameSync(backup, dir);
            throw err;
        }
        rmSync(backup, { recursive: true, force: true });
    } finally {
        rmSync(staging, { recursive: true, force: true });
    }
    writeFileSync(join(overviewDir, 'history-vectors.json'), history);
    writeFileSync(join(overviewDir, 'events-vectors.json'), events);
    console.log(`wrote commands.v2.jsonl, commands.v1.jsonl and ${Object.keys(rest).length} REST answers to ${dir}, and the Overview vectors to ${overviewDir}`);
}

main().then(
    () => process.exit(0),
    (err) => {
        console.error(`generate-docker-expected failed; the expected files were not touched: ${err instanceof Error ? err.message : err}`);
        if (err instanceof Error && err.cause) console.error(err.cause);
        process.exit(1);
    },
);
