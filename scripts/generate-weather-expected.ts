/**
 * Writes the expected answers of the weather plugin for its fixtures (`plugins/weather/fixtures/expected`): the URLs
 * requested, the REST answers and the `/execute` answers of the commands. `npm run generate:weather-expected`;
 * `src/__tests__/weather-expected.test.ts` fails when a committed file differs.
 */
import { mkdirSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { buildCommandTranscripts, buildRequests, buildRestAnswers, FIXTURES_DIR } from '../src/__tests__/weather/transcripts';

async function main(): Promise<void> {
    // everything is built first: a failing scenario leaves the committed files untouched
    const requests = await buildRequests();
    const rest = await buildRestAnswers();
    const commands = await buildCommandTranscripts();
    const dir = join(FIXTURES_DIR, 'expected');
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(join(dir, 'rest'), { recursive: true });
    writeFileSync(join(dir, 'requests.json'), requests);
    for (const [name, text] of Object.entries(rest)) writeFileSync(join(dir, 'rest', name), text);
    writeFileSync(join(dir, 'commands.v2.jsonl'), commands.v2);
    writeFileSync(join(dir, 'commands.v1.jsonl'), commands.v1);
    console.log(`wrote requests.json, ${Object.keys(rest).length} REST answers and the command transcripts to ${dir}`);
}

main().then(
    () => process.exit(0),
    (err) => {
        console.error(`generate-weather-expected failed; the expected files were not touched: ${err instanceof Error ? err.message : err}`);
        process.exit(1);
    },
);
