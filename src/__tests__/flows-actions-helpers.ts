/** A server with the flows plugin, a command executor and a local HTTP server, for the custom action tests. */
import http from 'http';
import type { AddressInfo } from 'net';
import { guardedFetch, type GuardedFetchFn } from '@qodalis/cli-server-abstractions';
import { DefaultLibraryAuthor } from '../abstractions/cli-command-author';
import type { ICliCommandProcessor } from '../abstractions';
import { createCliServer, type CliServerResult } from '../create-cli-server';
import { CliFlowsBuilder, SYSTEM_CALLER, type CliFlowsPluginResult } from '../../plugins/flows/index';

export const F = '/api/v1/qcli/flows';
export const SECRET = 'desk-token-4711';

const proc = (command: string, opts: Partial<ICliCommandProcessor> = {}): ICliCommandProcessor => ({ command, description: command, author: DefaultLibraryAuthor, version: '1.0.0', handleAsync: async () => `${command} ok`, ...opts });

export interface ActionsRig {
    cli: CliServerResult;
    flows: CliFlowsPluginResult;
    /** What the local server received. */
    requests: Array<{ method?: string; url?: string; headers: http.IncomingHttpHeaders; body: string }>;
    /** The next answers of the local server (status, body); the last one repeats. */
    answer: { status: number; body: unknown };
    baseUrl: string;
    ran: string[];
    close(): Promise<void>;
}

export async function startActionsRig(options: { configure?: (b: CliFlowsBuilder) => void; users?: boolean; refreshMs?: number; dataDir?: string } = {}): Promise<ActionsRig> {
    const ran: string[] = [];
    const cli = createCliServer({
        allowAnonymousAdmin: true,
        configure: (b) => {
            b.addProcessor(proc('echo', { acceptsValue: true, handleAsync: async (c) => (ran.push(`echo ${c.value ?? ''}`), String(c.value ?? '')) }));
            b.addProcessor(proc('boom', { handleAsync: async () => Promise.reject(new Error('it broke')) }));
        },
    });
    const requests: ActionsRig['requests'] = [];
    const answer = { status: 200, body: { id: 'T-1' } as unknown };
    const server = http.createServer((req, res) => {
        let body = '';
        req.on('data', (c) => (body += c));
        req.on('end', () => {
            requests.push({ method: req.method, url: req.url, headers: req.headers, body });
            res.writeHead(answer.status, { 'content-type': 'application/json' });
            res.end(JSON.stringify(answer.body));
        });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const local: GuardedFetchFn = (url, init) => guardedFetch(url, { ...init, allowPrivate: true });
    const b = new CliFlowsBuilder()
        .useMemory()
        .setConsoleDir(false)
        .setHttpClient(local)
        .setSecrets({ desk: SECRET })
        .setActionRefresh(options.refreshMs ?? 0)
        .setExecutor(() => cli.builder.pluginServices.get('commands.executor') as never);
    options.configure?.(b);
    const flows = b.build();
    cli.mountPlugin(flows);
    await flows.ready;
    return {
        cli,
        flows,
        requests,
        answer,
        baseUrl,
        ran,
        async close() {
            await flows.dispose();
            cli.eventSocketManager.dispose();
            cli.logSocketManager.dispose();
            await new Promise<void>((resolve) => server.close(() => resolve()));
        },
    };
}

export const manual = { id: 'trigger', type: 'trigger.manual', config: {} };

/** trigger -> step (type, config, policy) -> end, with an optional error branch. */
export function flowWith(type: string, config: Record<string, unknown>, extra: { permissions?: string[]; onError?: boolean } = {}) {
    const nodes: object[] = [manual, { id: 'act', type, config, ...(extra.onError ? { policy: { onError: 'branch' } } : {}) }, { id: 'done', type: 'control.end', config: { output: { out: '{{ steps.act.output }}' } } }];
    const edges: object[] = [
        { id: 'e1', from: 'trigger', to: 'act', port: 'out' },
        { id: 'e2', from: 'act', to: 'done', port: 'out' },
    ];
    if (extra.onError) {
        nodes.push({ id: 'failed', type: 'control.end', config: { output: { error: '{{ steps.act.error.code }}', body: '{{ steps.act.output.body }}' } } });
        edges.push({ id: 'e3', from: 'act', to: 'failed', port: 'error' });
    }
    return { schema: 1, nodes, edges, ...(extra.permissions ? { permissions: extra.permissions } : {}) };
}

export async function publish(rig: ActionsRig, name: string, definition: object) {
    const flow = await rig.flows.service.create(SYSTEM_CALLER, { name, definition });
    await rig.flows.service.publish(SYSTEM_CALLER, flow.id, {});
    return flow;
}

export async function run(rig: ActionsRig, name: string, input: object = {}) {
    const { runId } = await rig.flows.service.startRun(name, { input }, SYSTEM_CALLER);
    return rig.flows.service.waitForRun(SYSTEM_CALLER, runId, { pollMs: 20, timeoutMs: 15_000 });
}
