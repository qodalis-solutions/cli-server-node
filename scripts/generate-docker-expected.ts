/**
 * Writes the expected answers of the Docker plugin for its fixtures (`plugins/docker/fixtures/expected`): the
 * `/execute` answers of the commands (`commands.v2.jsonl`, `commands.v1.jsonl`) and the REST answers (`rest/*.json`).
 * `npm run generate:docker-expected`; `src/__tests__/docker-expected.test.ts` fails when a committed file differs.
 */
import { mkdirSync, readdirSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { buildCommandTranscripts, buildRestAnswers } from '../src/__tests__/docker/transcripts';

const dir = join(__dirname, '..', 'plugins', 'docker', 'fixtures', 'expected');

async function main(): Promise<void> {
    mkdirSync(join(dir, 'rest'), { recursive: true });
    for (const old of readdirSync(join(dir, 'rest'))) rmSync(join(dir, 'rest', old));
    const commands = await buildCommandTranscripts();
    writeFileSync(join(dir, 'commands.v2.jsonl'), commands.v2);
    writeFileSync(join(dir, 'commands.v1.jsonl'), commands.v1);
    const rest = await buildRestAnswers();
    for (const [name, text] of Object.entries(rest)) writeFileSync(join(dir, 'rest', name), text);
    console.log(`wrote commands.v2.jsonl, commands.v1.jsonl and ${Object.keys(rest).length} REST answers to ${dir}`);
}

main().then(
    () => process.exit(0),
    (err) => {
        console.error(err);
        process.exit(1);
    },
);
