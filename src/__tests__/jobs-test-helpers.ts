/** Shared harness of the runtime job tests: a server with command processors, the jobs plugin, optionally flows and messaging. */
import { getCliCaller, type GuardedFetchFn, type GuardedResponse } from '@qodalis/cli-server-abstractions';
import { DefaultLibraryAuthor } from '../abstractions/cli-command-author';
import type { ICliCommandProcessor } from '../abstractions';
import { createCliServer, type CliServerResult } from '../create-cli-server';
import { CliJobsBuilder, SYSTEM_JOBS_CALLER, type CliJobsPluginResult } from '../../plugins/jobs/index';
import { CliFlowsBuilder, pluginStepsFromServices, type CliFlowsPluginResult } from '../../plugins/flows/index';
import { CliMessagingBuilder, type CliMessagingPluginResult } from '../../plugins/messaging/index';
import { FakeProvider } from './messaging/messaging-test-helpers';

export const V1 = '/api/v1/qcli';
export const D = `${V1}/jobs/definitions`;

const proc = (command: string, opts: Partial<ICliCommandProcessor> = {}): ICliCommandProcessor => ({ command, description: command, author: DefaultLibraryAuthor, version: '1.0.0', handleAsync: async () => `${command} ok`, ...opts });

export interface Harness {
    cli: CliServerResult;
    jobs: CliJobsPluginResult;
    flows?: CliFlowsPluginResult;
    messaging?: CliMessagingPluginResult;
    provider: FakeProvider;
    ran: string[];
    callers: Array<string | undefined>;
    notified: Map<string, { title: string; message: string }>;
    resolved: string[];
    requests: Array<{ url: string; method?: string; headers: Record<string, string>; body?: string }>;
    dispose(): Promise<void>;
}

export interface StartOptions {
    flows?: boolean;
    messaging?: boolean;
    dataDir?: string;
    /** The answer of the fake HTTP client (default 200). */
    httpStatus?: number;
    realHttp?: boolean;
    configure?: (b: CliJobsBuilder, cli: CliServerResult) => void;
    flowsConfigure?: (b: CliFlowsBuilder) => void;
    users?: boolean;
}

export async function startJobs(options: StartOptions = {}): Promise<Harness> {
    const ran: string[] = [];
    const callers: Array<string | undefined> = [];
    const cli = createCliServer({
        allowAnonymousAdmin: true,
        configure: (b) => {
            b.addProcessor(proc('echo', { acceptsValue: true, handleAsync: async (c) => (ran.push(`echo ${c.value ?? ''}`), callers.push(getCliCaller()?.userId), String(c.value ?? '')) }));
            b.addProcessor(proc('who', { handleAsync: async () => (ran.push('who'), callers.push(getCliCaller()?.userId), getCliCaller()?.userId ?? 'nobody') }));
            b.addProcessor(proc('boom', { handleAsync: async () => (ran.push('boom'), Promise.reject(new Error('it broke'))) }));
            b.addProcessor(proc('slow', { handleAsync: async () => (ran.push('slow'), new Promise<string>((resolve) => setTimeout(() => resolve('slow ok'), 400))) }));
        },
    });
    const notified = new Map<string, { title: string; message: string }>();
    const resolved: string[] = [];
    const requests: Harness['requests'] = [];
    const fake: GuardedFetchFn = async (url, init): Promise<GuardedResponse> => {
        requests.push({ url, method: init.method, headers: init.headers, body: init.body });
        const status = options.httpStatus ?? 200;
        return { ok: status < 400, status, headers: { get: () => 'text/plain' }, headerValues: { 'content-type': 'text/plain' }, text: 'ok' };
    };
    const b = new CliJobsBuilder().setSourceDebounce(40).setNotifications(() => ({
        notify: (input: { key: string; title: string; message: string }) => (notified.set(input.key, { title: input.title, message: input.message }), input as never),
        resolve: (key: string) => (resolved.push(key), notified.delete(key)),
        resolveMissing: () => 0,
        get: () => undefined,
    }));
    if (!options.realHttp) b.setHttpClient(fake);
    if (options.dataDir) b.setDataDir(options.dataDir);
    options.configure?.(b, cli);
    const jobs = b.build();
    cli.mountPlugin(jobs);
    const provider = new FakeProvider('fake', ['email']);
    let messaging: CliMessagingPluginResult | undefined;
    if (options.messaging) {
        messaging = new CliMessagingBuilder().useMemory().addProvider(provider).tickMs(0).build();
        cli.mountPlugin(messaging);
    }
    let flows: CliFlowsPluginResult | undefined;
    if (options.flows) {
        const fb = new CliFlowsBuilder().useMemory().setConsoleDir(false).setPluginSteps(pluginStepsFromServices(cli.builder.pluginServices));
        options.flowsConfigure?.(fb);
        flows = fb.build();
        cli.mountPlugin(flows);
        await flows.ready;
        await new Promise((r) => setTimeout(r, 20));
    }
    await jobs.ready;
    return {
        cli,
        jobs,
        flows,
        messaging,
        provider,
        ran,
        callers,
        notified,
        resolved,
        requests,
        async dispose() {
            await jobs.scheduler.stop();
            await jobs.dispose();
            await flows?.dispose();
            await messaging?.dispose();
            cli.eventSocketManager.dispose();
            cli.logSocketManager.dispose();
        },
    };
}

export const waitUntil = async <T>(read: () => Promise<T | undefined | false> | T | undefined | false, ms = 5000): Promise<T> => {
    const end = Date.now() + ms;
    for (;;) {
        const value = await read();
        if (value) return value as T;
        if (Date.now() > end) throw new Error('timed out waiting');
        await new Promise((r) => setTimeout(r, 15));
    }
};
export { SYSTEM_JOBS_CALLER };
