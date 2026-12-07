/**
 * The committed expected answers of the weather plugin (`plugins/weather/fixtures/expected`) are what the code produces
 * for the fixtures: the URLs requested, the REST answers (compared as parsed JSON) and the `/execute` answers of the
 * commands for output version 2 and 1. Regenerate with `npm run generate:weather-expected` after a deliberate change.
 */
import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { buildCommandTranscripts, buildRequests, buildRestAnswers, commandLines, FIXTURES_DIR, SCENARIOS } from './weather/transcripts';

const dir = join(FIXTURES_DIR, 'expected');
const committed = (file: string) => readFileSync(join(dir, file), 'utf8');

describe('weather expected answers', () => {
    it('the requested URLs match', async () => {
        const built = await buildRequests();
        expect(JSON.parse(built)).toEqual(JSON.parse(committed('requests.json')));
        expect(built).toBe(committed('requests.json'));
    });

    it('the REST answers match as parsed JSON, and no file is left over', async () => {
        const built = await buildRestAnswers();
        expect(readdirSync(join(dir, 'rest')).sort()).toEqual(Object.keys(built).sort());
        expect(Object.keys(built)).toHaveLength(SCENARIOS.length * 2);
        for (const [name, text] of Object.entries(built)) expect(JSON.parse(text), name).toEqual(JSON.parse(committed(`rest/${name}`)));
    });

    it('the command transcripts match byte for byte (output version 2 and 1)', async () => {
        const built = await buildCommandTranscripts();
        for (const [file, text] of [['commands.v2.jsonl', built.v2], ['commands.v1.jsonl', built.v1]] as const) {
            expect(text.trimEnd().split('\n')).toHaveLength(commandLines().length);
            expect(text, file).toBe(committed(file));
        }
    });
});
