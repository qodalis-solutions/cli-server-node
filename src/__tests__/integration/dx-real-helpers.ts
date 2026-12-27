/**
 * Shared pieces of the data explorer tests that run against real databases (`data-explorer-real-<kind>.test.ts`).
 * Each file runs only when its environment variable holds the database's connection string, so the normal suite and CI
 * skip them. A file builds the server in process (`createCliServer`, no fixed port) with the real provider and four
 * sources over the same database: `ro` (read-only), `rw` (writable), `restricted` (read-only, allowed objects and a masked
 * column) and `short` (writable, a 500 ms timeout).
 */
import request from 'supertest';
import type express from 'express';
import { DataExplorerLanguage, DataExplorerOutputFormat, DataExplorerProviderOptions, IDataExplorerProvider } from '@qodalis/cli-server-abstractions';
import { createCliServer, CliServerResult } from '../../create-cli-server';

export const DE = '/api/qcli/data-explorer';

export interface RealServer {
    cli: CliServerResult;
    app: express.Express;
    get(url: string): request.Test;
    post(url: string, body: object): request.Test;
    /** A download, its body kept as bytes. */
    download(body: object): request.Test;
    dispose(): void;
}

export interface RealSources {
    language: DataExplorerLanguage;
    dialect?: DataExplorerProviderOptions['dialect'];
    /** One provider per source (each source gets its own instance, as a deployment would configure it). */
    make: () => IDataExplorerProvider;
    restricted: Pick<DataExplorerProviderOptions, 'allowedObjects' | 'maskColumns'>;
    /** Options every source shares (for example `maxRows`). */
    common?: Partial<DataExplorerProviderOptions>;
}

const chunks = (res: any, done: (err: Error | null, body?: Buffer) => void) => {
    const parts: Buffer[] = [];
    res.on('data', (c: Buffer) => parts.push(c));
    res.on('end', () => done(null, Buffer.concat(parts)));
};

/** Builds the server with the four sources. */
export function startRealServer(sources: RealSources): RealServer {
    const base = (name: string, extra: Partial<DataExplorerProviderOptions>): DataExplorerProviderOptions => ({
        name,
        description: `${name} source`,
        language: sources.language,
        ...(sources.dialect ? { dialect: sources.dialect } : {}),
        defaultOutputFormat: DataExplorerOutputFormat.Json,
        timeout: 20000,
        maxRows: 1000,
        ...sources.common,
        ...extra,
    });
    const cli = createCliServer({
        configure: (b) => {
            b.addDataExplorerProvider(sources.make(), base('ro', {}));
            b.addDataExplorerProvider(sources.make(), base('rw', { readOnly: false }));
            b.addDataExplorerProvider(sources.make(), base('restricted', { ...sources.restricted }));
            b.addDataExplorerProvider(sources.make(), base('short', { readOnly: false, timeout: 500 }));
        },
    });
    const app = cli.app;
    return {
        cli,
        app,
        get: (url) => request(app).get(`${DE}${url}`),
        post: (url, body) => request(app).post(`${DE}${url}`).send(body),
        download: (body) => request(app).post(`${DE}/export`).send(body).buffer(true).parse(chunks),
        dispose: () => {
            cli.eventSocketManager.dispose();
            cli.logSocketManager.dispose();
        },
    };
}

/** A download body as text. */
export const textOf = (res: { body: unknown }): string => (res.body as Buffer).toString('utf8');

/** The first result set of an `/execute` answer. */
export const firstSet = (res: { body: any }): any => res.body.results?.[0] ?? res.body;

/** A fresh request id. */
let counter = 0;
export const rid = (prefix = 'it'): string => `${prefix}-${process.pid}-${Date.now()}-${++counter}`;

export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** A server with the given sources only (for a test that needs a source of its own, such as a restricted database account). */
export function startServerWith(sources: { provider: IDataExplorerProvider; options: Partial<DataExplorerProviderOptions> & { name: string; language: DataExplorerLanguage } }[]): RealServer {
    const cli = createCliServer({
        configure: (b) => {
            for (const { provider, options } of sources) {
                b.addDataExplorerProvider(provider, { description: `${options.name} source`, defaultOutputFormat: DataExplorerOutputFormat.Json, timeout: 20000, maxRows: 1000, ...options });
            }
        },
    });
    const app = cli.app;
    return {
        cli,
        app,
        get: (url) => request(app).get(`${DE}${url}`),
        post: (url, body) => request(app).post(`${DE}${url}`).send(body),
        download: (body) => request(app).post(`${DE}/export`).send(body).buffer(true).parse(chunks),
        dispose: () => {
            cli.eventSocketManager.dispose();
            cli.logSocketManager.dispose();
        },
    };
}

/**
 * `POST /execute` the way a client does after the person agreed: when the first answer is `confirmation_required`, the
 * same request goes again with its `confirmationToken`. A request that already carries a `confirmationToken`, or that
 * sets `confirmWrites: true` (a test of the confirmation itself), is sent once as given. The result answers `.expect(status)`
 * like a supertest request.
 */
export function confirmingRun(server: RealServer, source: string, query: string, extra: Record<string, unknown> = {}): Promise<any> & { expect(status: number): Promise<any> } {
    const send = (more: object) => server.post('/execute', { source, query, ...extra, ...more });
    const done = (async () => {
        const first = await send({});
        if (extra.confirmationToken !== undefined || extra.confirmWrites === true || first.body?.errorCode !== 'confirmation_required') return first;
        return send({ confirmationToken: first.body.confirmation.token });
    })();
    return Object.assign(done, {
        expect: async (status: number) => {
            const res = await done;
            if (res.status !== status) throw new Error(`expected HTTP ${status}, got ${res.status}: ${JSON.stringify(res.body)}`);
            return res;
        },
    });
}
