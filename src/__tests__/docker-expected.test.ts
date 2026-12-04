/**
 * The committed expected answers of the Docker plugin (`plugins/docker/fixtures/expected`) are what the code produces
 * for the fixtures: the `/execute` answers of the commands for output version 2 and 1, and the REST answers (compared
 * as parsed JSON). Regenerate with `npm run generate:docker-expected` after a deliberate change.
 */
import { describe, it, expect } from 'vitest';
import { existsSync, readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { FIXTURES_DIR } from './docker/fake-engine';
import { buildCommandTranscripts, buildRestAnswers, COMMAND_SCENARIOS, REST_SCENARIOS } from './docker/transcripts';

const dir = join(FIXTURES_DIR, 'expected');

describe('docker expected answers', () => {
    it('the command transcripts match (output version 2 and 1), line by line', async () => {
        const built = await buildCommandTranscripts();
        for (const [file, text] of [['commands.v2.jsonl', built.v2], ['commands.v1.jsonl', built.v1]] as const) {
            expect(existsSync(join(dir, file)), `${file} is committed`).toBe(true);
            const expected = readFileSync(join(dir, file), 'utf8').trimEnd().split('\n');
            const actual = text.trimEnd().split('\n');
            expect(actual).toHaveLength(COMMAND_SCENARIOS.length);
            expect(expected).toHaveLength(actual.length);
            actual.forEach((line, i) => expect(JSON.parse(line), `${file} line ${i + 1}: ${COMMAND_SCENARIOS[i].line}`).toEqual(JSON.parse(expected[i])));
            expect(text).toBe(readFileSync(join(dir, file), 'utf8'));
        }
    }, 60_000);

    it('the REST answers match as parsed JSON, and no file is left over', async () => {
        const built = await buildRestAnswers();
        const committed = readdirSync(join(dir, 'rest')).sort();
        expect(committed).toEqual(REST_SCENARIOS.map((s) => `${s.name}.json`).sort());
        for (const [name, text] of Object.entries(built)) expect(JSON.parse(text), name).toEqual(JSON.parse(readFileSync(join(dir, 'rest', name), 'utf8')));
    }, 60_000);

    it('the transcripts contain no secret-like value of the environment and no temporary path', () => {
        const all = readFileSync(join(dir, 'commands.v2.jsonl'), 'utf8') + readdirSync(join(dir, 'rest')).map((f) => readFileSync(join(dir, 'rest', f), 'utf8')).join('');
        for (const secret of ['hunter2', 'tok_live_12345', 's3cret', 'prodpass', 'very-secret']) expect(all).not.toContain(secret);
        expect(all).not.toMatch(/\/tmp\/|\/var\/folders\//);
        expect(all).not.toMatch(/127\.0\.0\.1:\d{4,5}/);
    });
});
