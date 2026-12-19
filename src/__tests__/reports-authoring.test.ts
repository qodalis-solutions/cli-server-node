import { describe, it, expect, afterEach } from 'vitest';
import request from 'supertest';
import { ADMIN, startReports, type Harness } from './reports/reports-test-helpers';
import { runCommand, runInteractive } from './command-test-helpers';

const harnesses: Harness[] = [];
afterEach(async () => {
    while (harnesses.length) await harnesses.pop()!.dispose();
});
async function start(options: Parameters<typeof startReports>[1] = {}) {
    const h = await startReports('memory', options);
    harnesses.push(h);
    return h;
}

describe('reports create (flags only)', () => {
    it('saves a full definition from flags and it runs', async () => {
        const h = await start();
        const res = await runCommand(h.cli, 'reports create --id sales --title Sales --category Finance --param-def range*:dateRange:last-30-days --provider data-explorer --source main --query "select day, amount from sales where day >= @range_from" --yes', undefined, { outputVersion: 2 });
        console.log(res.plain);
        expect(res.exitCode).toBe(0);
        const got = await request(h.cli.app).get(`${ADMIN}/sales`);
        console.log(JSON.stringify(got.body));
        const run = await runCommand(h.cli, 'reports run sales');
        console.log(run.plain);
    });
});
