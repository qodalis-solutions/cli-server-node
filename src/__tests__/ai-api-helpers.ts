/**
 * A real server for the tests of the API of the AI assistant: the users plugin (accounts ann, bob, cleo, dan and root), the ai plugin from its entry, a scripted
 * model provider and the fake tools of `ai-test-helpers`. Accounts: ann `ai:use`; bob `ai:use`, `ai:admin`, `ai:audit`; cleo none; dan `ai:use`; eve `ai:use`, `ai:audit`.
 */
import request from 'supertest';
import { mkdirSync, mkdtempSync, rmSync } from 'fs';
import { join, resolve } from 'path';
import type { Server } from 'http';
import type { AddressInfo } from 'net';
import { registerSecretRedaction } from '@qodalis/server-abstractions';
import { createQdServer, type QdServerResult } from '../create-qd-server';
import * as usersEntry from '../../plugins/users/plugin';
import * as aiEntry from '../../plugins/ai/plugin';
import { InMemoryAuditStore } from '../../plugins/audit/in-memory-audit-store';
import { MemoryAiStore } from '../../plugins/ai/memory-store';
import { AiService } from '../../plugins/ai/service';
import { AI_SERVICE, type IQdAiProvider } from '../../plugins/ai/model';
import { scriptedProvider, type ScriptStep } from '../../plugins/ai/testing/scripted-provider';
import type { McpToolProvider } from '../mcp';
import { fakeTools, SECRET_VALUE, type ToolLog } from './ai-test-helpers';

const ROOT = resolve(__dirname, '..', '..');
export const V1 = '/api/v1/qd';
export const AI = `${V1}/ai`;
const PASS = 'rootpass1';

const servers: Array<{ cli: QdServerResult; dir: string; http?: Server }> = [];

export async function stopServers(): Promise<void> {
    for (const s of servers.splice(0)) {
        await new Promise<void>((resolveClose) => (s.http ? (s.http.closeAllConnections?.(), s.http.close(() => resolveClose())) : resolveClose()));
        await s.cli.restart?.shutdown?.().catch(() => undefined);
        s.cli.copies.stop();
        await s.cli.eventBus.stop();
        await s.cli.cache.stop();
        s.cli.eventSocketManager.dispose();
        s.cli.logSocketManager.dispose();
        rmSync(s.dir, { recursive: true, force: true });
    }
}

export interface ApiOptions {
    script?: ScriptStep[];
    provider?: IQdAiProvider & { requests: unknown[] };
    /** Settings of the plugin (a code option is the default of its setting). */
    config?: Record<string, unknown>;
    /** The test knobs of the stream: the comment line interval and the polling of the store. */
    sse?: { commentMs?: number; pollMs?: number };
    /** The users plugin without an auth provider (an open server): no accounts, no sign-in. */
    open?: boolean;
    allowAnonymousAdmin?: boolean;
    /** The users plugin with `protectServer: false` (accounts and sessions, but the routes are open: the guard-only case). */
    unprotected?: boolean;
    /** No model provider joins the plugin: it is loaded but not configured. */
    noProvider?: boolean;
    now?: () => Date;
}

export async function apiServer(options: ApiOptions = {}) {
    registerSecretRedaction(SECRET_VALUE);
    const base = join(ROOT, 'node_modules', '.cache');
    mkdirSync(base, { recursive: true });
    const dir = mkdtempSync(join(base, 'qd-ai-api-'));
    const audit = new InMemoryAuditStore();
    const store = new MemoryAiStore();
    const log: ToolLog = { calls: [], slowStarted: Promise.resolve() };
    let startSlow: () => void = () => undefined;
    log.slowStarted = new Promise<void>((r) => (startSlow = r));
    const provider = options.provider ?? scriptedProvider(options.script ?? []);
    const cli = createQdServer({
        dataDir: dir,
        allowAnonymousAdmin: options.allowAnonymousAdmin ?? true,
        configure: (b) => {
            b.addConnectionType({ id: 'ai-test', title: 'Test model', kind: 'ai', fields: [] });
            b.addConnection('main', { type: 'ai-test' });
            if (!options.open) b.addPlugin(usersEntry, { defaultAdminPassword: PASS, ipRateLimit: 10_000, minPasswordLength: 4, auditStore: audit, ...(options.unprotected ? { protectServer: false } : {}) });
            const fake: McpToolProvider = { name: 'fake', getTools: () => fakeTools(log, startSlow, (entry) => cli.builder.auditSink?.(entry as never)) };
            b.addMcpToolProvider(fake);
            b.addPlugin(aiEntry, {
                connection: 'main',
                model: 'test-model',
                tools: ['t_*', 'server_info', 'plugins_settings_set'],
                store,
                ...(options.sse ? { stream: options.sse } : {}),
                ...(options.now ? { now: options.now } : {}),
                ...options.config,
            });
        },
    });
    const entry = { cli, dir } as { cli: QdServerResult; dir: string; http?: Server };
    servers.push(entry);
    await cli.serverPlugins.ready();
    const service = cli.builder.pluginServices.get<AiService>(AI_SERVICE)!;
    if (!options.noProvider) service.registerProvider(provider);

    const tokens: Record<string, string> = {};
    if (!options.open) {
        const login = async (username: string, password: string) => (await request(cli.app).post(`${V1}/sessions`).send({ username, password })).body.token as string;
        tokens.root = await login('root', PASS);
        const accounts: Record<string, string[]> = { ann: ['ai:use'], bob: ['ai:use', 'ai:admin', 'ai:audit'], cleo: [], dan: ['ai:use'], eve: ['ai:use', 'ai:audit'] };
        for (const [name, permissions] of Object.entries(accounts)) {
            await request(cli.app).post(`${V1}/groups`).set('Authorization', `Bearer ${tokens.root}`).send({ name: `${name}s`, permissions }).expect(201);
            await request(cli.app).post(`${V1}/users`).set('Authorization', `Bearer ${tokens.root}`).send({ name, email: `${name}@x.io`, password: `${name}pass`, groups: [`${name}s`] }).expect(201);
            tokens[name] = await login(name, `${name}pass`);
        }
    }
    const as = (who: string) => ({ Authorization: `Bearer ${tokens[who]}` });
    const get = (who: string, path: string) => request(cli.app).get(`${AI}${path}`).set(as(who));
    const send = (method: 'post' | 'patch' | 'delete', who: string, path: string, body?: unknown) => {
        const r = request(cli.app)[method](`${AI}${path}`).set(as(who));
        return body === undefined ? r : r.send(body as object);
    };
    /** Makes a conversation as `who` and returns its id. */
    const conversation = async (who: string, title?: string): Promise<string> => (await send('post', who, '/conversations', title ? { title } : {}).expect(201)).body.id;
    /** Sends a message as `who` and waits until the turn ended (idle or waiting). */
    const say = async (who: string, id: string, text: string, extra: Record<string, unknown> = {}) => {
        const res = await send('post', who, `/conversations/${id}/messages`, { text, ...extra });
        if (res.status === 202) await untilSettled(id);
        return res;
    };
    const untilSettled = async (id: string): Promise<void> => {
        for (let i = 0; i < 400; i++) {
            const c = await store.conversations.get(id);
            if (c && c.status !== 'running' && c.status !== 'restarting') return;
            await new Promise((r) => setTimeout(r, 10));
        }
        throw new Error('the turn did not settle');
    };
    /** Listens on a real port (the stream tests read it with fetch). */
    const listen = async (): Promise<string> => {
        const http = await new Promise<Server>((resolveListen) => {
            const s = cli.app.listen(0, '127.0.0.1', () => resolveListen(s));
        });
        entry.http = http;
        return `http://127.0.0.1:${(http.address() as AddressInfo).port}${AI}`;
    };
    const usageRows = () => [...(store as unknown as { rows: Array<{ purpose: string; userId: string }> }).rows];
    return { cli, store, service, usageRows, provider, log, audit, tokens, as, get, send, conversation, say, untilSettled, listen };
}

export type ApiServer = Awaited<ReturnType<typeof apiServer>>;

/** A server-sent events reader over fetch: yields the events (and the comment lines) as they arrive. */
export async function openStream(url: string, headers: Record<string, string>, signal?: AbortSignal) {
    const res = await fetch(url, { headers, ...(signal ? { signal } : {}) });
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    const queue: Array<{ event?: string; id?: string; data?: unknown; comment?: string }> = [];
    const pump = async (): Promise<boolean> => {
        const { done, value } = await reader.read();
        if (done) return false;
        buffer += decoder.decode(value, { stream: true });
        for (let at = buffer.indexOf('\n\n'); at >= 0; at = buffer.indexOf('\n\n')) {
            const block = buffer.slice(0, at);
            buffer = buffer.slice(at + 2);
            const item: { event?: string; id?: string; data?: unknown; comment?: string } = {};
            for (const line of block.split('\n')) {
                if (line.startsWith(':')) item.comment = line.slice(1).trim();
                else if (line.startsWith('event:')) item.event = line.slice(6).trim();
                else if (line.startsWith('id:')) item.id = line.slice(3).trim();
                else if (line.startsWith('data:')) item.data = JSON.parse(line.slice(5).trim());
            }
            queue.push(item);
        }
        return true;
    };
    return {
        status: res.status,
        contentType: res.headers.get('content-type') ?? '',
        /** The next item (event or comment); undefined when the stream ended. */
        async next(timeoutMs = 3000) {
            const deadline = Date.now() + timeoutMs;
            while (queue.length === 0) {
                if (Date.now() > deadline) throw new Error('no item before the timeout');
                const more = await Promise.race([pump(), new Promise<boolean>((r) => setTimeout(() => r(true), 50))]);
                if (!more) return undefined;
            }
            return queue.shift();
        },
        /** The next real event (comments skipped). */
        async event(timeoutMs = 3000) {
            for (;;) {
                const item = await this.next(timeoutMs);
                if (!item || item.event) return item;
            }
        },
        close: () => reader.cancel().catch(() => undefined),
    };
}
