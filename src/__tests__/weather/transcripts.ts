/**
 * The expected answers of the weather plugin for its fixtures (`plugins/weather/fixtures`): the URLs requested, the REST
 * answers and the `/execute` answers of the commands (output version 2 and 1). `scripts/generate-weather-expected.ts`
 * writes them to `plugins/weather/fixtures/expected`; `weather-expected.test.ts` compares the committed files with what
 * the code produces now. The Python and .NET ports must produce the same files.
 */
import { readFileSync } from 'fs';
import { join, resolve } from 'path';
import request from 'supertest';
import { CliWeatherBuilder, type WeatherFetch } from '@qodalis/cli-server-plugin-weather';
import { createCliServer } from '../../create-cli-server';
import { runCommand } from '../command-test-helpers';

export const FIXTURES_DIR = resolve(__dirname, '..', '..', '..', 'plugins', 'weather', 'fixtures');

export interface WeatherScenario {
    name: string;
    place: string;
    geocoding: string | null;
    forecast: string | null;
}

export const SCENARIOS: WeatherScenario[] = JSON.parse(readFileSync(join(FIXTURES_DIR, 'scenarios.json'), 'utf8'));

function fixture(file: string | null): unknown {
    if (!file) throw new Error('the scenario has no fixture for this request');
    return JSON.parse(readFileSync(join(FIXTURES_DIR, 'api', file), 'utf8'));
}

/** A fetch answering the scenario's fixtures by host, recording the URLs. */
export function scenarioFetch(s: WeatherScenario): { fn: WeatherFetch; urls: string[] } {
    const urls: string[] = [];
    const fn: WeatherFetch = async (url) => {
        urls.push(url);
        const body = fixture(new URL(url).hostname === 'geocoding-api.open-meteo.com' ? s.geocoding : s.forecast);
        return { ok: true, status: 200, statusText: 'OK', json: async () => body };
    };
    return { fn, urls };
}

async function withServer<T>(s: WeatherScenario, run: (cli: ReturnType<typeof createCliServer>, urls: string[]) => Promise<T>): Promise<T> {
    const { fn, urls } = scenarioFetch(s);
    const cli = createCliServer();
    try {
        cli.mountPlugin(new CliWeatherBuilder().setFetch(fn).setConsoleDir(false).build());
        return await run(cli, urls);
    } finally {
        cli.eventSocketManager.dispose();
        cli.logSocketManager.dispose();
    }
}

/** `requests.json`: the URLs each scenario requests for `/current` (the forecast route requests the same). */
export async function buildRequests(): Promise<string> {
    const out: Record<string, string[]> = {};
    for (const s of SCENARIOS) {
        out[s.name] = await withServer(s, async (cli, urls) => {
            await request(cli.app).get('/api/v1/qcli/weather/current').query({ location: s.place });
            return urls;
        });
    }
    return JSON.stringify(out, null, 2) + '\n';
}

/** `rest/<scenario>.current.json` and `.forecast.json`: `{ request, status, body }`. */
export async function buildRestAnswers(): Promise<Record<string, string>> {
    const files: Record<string, string> = {};
    for (const s of SCENARIOS) {
        for (const route of ['current', 'forecast']) {
            files[`${s.name}.${route}.json`] =
                (await withServer(s, async (cli) => {
                    const res = await request(cli.app).get(`/api/v1/qcli/weather/${route}`).query({ location: s.place });
                    return JSON.stringify({ request: `GET /api/v1/qcli/weather/${route}?location=${encodeURIComponent(s.place)}`, status: res.status, body: res.body }, null, 2);
                })) + '\n';
        }
    }
    return files;
}

/** The command lines, one per scenario and command. */
export function commandLines(): string[] {
    return SCENARIOS.flatMap((s) => [`weather current "${s.place}"`, `weather forecast "${s.place}"`]);
}

/** `commands.v2.jsonl` and `commands.v1.jsonl`: one line per command `{ command, exitCode, outputs }`. */
export async function buildCommandTranscripts(): Promise<{ v2: string; v1: string }> {
    const lines: Record<'v1' | 'v2', string[]> = { v1: [], v2: [] };
    for (const s of SCENARIOS) {
        for (const sub of ['current', 'forecast']) {
            const line = `weather ${sub} "${s.place}"`;
            for (const version of [2, 1] as const) {
                const res = await withServer(s, (cli) => runCommand(cli, line, undefined, { outputVersion: version }));
                if (res.status !== 200 || !Array.isArray(res.body?.outputs)) throw new Error(`/execute answered ${res.status} without outputs for ${line}`);
                lines[version === 2 ? 'v2' : 'v1'].push(JSON.stringify({ command: line, exitCode: res.body.exitCode ?? 0, outputs: res.body.outputs }));
            }
        }
    }
    return { v2: lines.v2.join('\n') + '\n', v1: lines.v1.join('\n') + '\n' };
}
