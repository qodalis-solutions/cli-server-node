/** The flow steps the plugins share (contract section 7d): reports.generate, databases.query, filesystem.*, docker.container, users.notify. */
import { afterEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { CliFlowsBuilder, SYSTEM_CALLER, type CliFlowsPluginResult } from '../../plugins/flows/index';
import { ADMIN, sampleReport, startReports, type Harness } from './reports/reports-test-helpers';

const open: Array<() => Promise<void>> = [];
afterEach(async () => {
    for (const close of open.splice(0)) await close();
});
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const nodes = (...more: object[]) => [{ id: 'trigger', type: 'trigger.manual', config: {} }, ...more];
const single = (type: string, config: object, permissions: string[] = []) => ({
    schema: 1,
    permissions,
    nodes: nodes({ id: 'step', type, config }, { id: 'done', type: 'control.end', config: { output: '{{ steps.step.output }}' } }, { id: 'failed', type: 'control.end', config: { output: { error: '{{ steps.step.error.code }}', message: '{{ steps.step.error.message }}' } } }),
    edges: [{ id: 'e1', from: 'trigger', to: 'step', port: 'out' }, { id: 'e2', from: 'step', to: 'done', port: 'out' }, { id: 'e3', from: 'step', to: 'failed', port: 'error' }],
});
async function runFlow(flows: CliFlowsPluginResult, name: string, definition: object) {
    const flow = await flows.service.create(SYSTEM_CALLER, { name, definition });
    await flows.service.publish(SYSTEM_CALLER, flow.id, {});
    const { runId } = await flows.service.startRun(name, {}, SYSTEM_CALLER);
    for (let i = 0; i < 400; i++) {
        const run = await flows.service.run(SYSTEM_CALLER, runId);
        if (['completed', 'failed', 'cancelled', 'timed_out'].includes(run.status)) return run;
        await wait(15);
    }
    throw new Error('run did not finish');
}
const mountFlows = (cli: Harness['cli']) => {
    const flows = new CliFlowsBuilder().useMemory().setConsoleDir(false).build();
    cli.mountPlugin(flows);
    open.push(async () => void (await flows.dispose()));
    return flows;
};

describe('reports.generate', () => {
    it('is listed with its group and permission, runs a report as the flow, and with a format answers a download link', async () => {
        const h = await startReports('memory');
        open.push(() => h.dispose());
        await request(h.cli.app).post(ADMIN).send(sampleReport());
        const flows = mountFlows(h.cli);
        const entry = flows.service.stepCatalog(SYSTEM_CALLER).find((e) => e.type === 'reports.generate')!;
        expect(entry).toMatchObject({ group: 'Reports', available: true, requiredPermissions: ['reports:run'] });
        expect((entry.configSchema as any).properties.report.format).toBe('report');

        const plain = await runFlow(flows, 'report-run', single('reports.generate', { report: 'sales' }, ['reports:run']));
        expect(plain.status).toBe('completed');
        expect(plain.output).toMatchObject({ status: 'completed' });
        expect((plain.output as any).runId).toMatch(/\S+/);

        const filed = await runFlow(flows, 'report-file', single('reports.generate', { report: 'sales', format: 'csv', parameters: {} }, ['reports:run']));
        expect((filed.output as any).url).toMatch(/\/api\/qcli\/reports\/files\//);
        expect((filed.output as any).runId).toBeTruthy();
    });

    it('a missing report or an unavailable format fails the step with a code the error port can read; the flow must grant reports:run', async () => {
        const h = await startReports('memory');
        open.push(() => h.dispose());
        await request(h.cli.app).post(ADMIN).send(sampleReport());
        const flows = mountFlows(h.cli);
        const missing = await runFlow(flows, 'report-missing', single('reports.generate', { report: 'nope' }, ['reports:run']));
        expect(missing.output).toMatchObject({ error: 'config_error' });
        const noFormat = await runFlow(flows, 'report-format', single('reports.generate', { report: 'sales', format: 'docx' }, ['reports:run']));
        expect((noFormat.output as any).error).toBe('step_error');
        const flow = await flows.service.create(SYSTEM_CALLER, { name: 'report-noperm', definition: single('reports.generate', { report: 'sales' }) });
        expect(flow.issues.map((i) => i.code)).toContain('missing_permission');
    });
});
