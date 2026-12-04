/**
 * A fake Docker Engine API for the Docker plugin's tests: an HTTP server on a loopback port (or a unix socket) that
 * answers the routes the plugin calls from the JSON files of `plugins/docker/fixtures/engine` (see the README there:
 * which request maps to which file). Everything is deterministic: fixed ids, times and sizes. The only state it keeps
 * is what a test creates (volumes, networks) and removes, and the requests it received.
 */
import http from 'http';
import { createHash } from 'crypto';
import { readFileSync, existsSync, rmSync } from 'fs';
import { AddressInfo, type Socket } from 'net';
import { join, resolve } from 'path';

export const FIXTURES_DIR = resolve(__dirname, '..', '..', '..', 'plugins', 'docker', 'fixtures');
export const ENGINE_FIXTURES = join(FIXTURES_DIR, 'engine');
/** The clock of the tests (the fixtures' "now"). */
export const FIXTURE_NOW = new Date('2026-12-04T10:15:00Z');

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const json = (name: string): any => JSON.parse(readFileSync(join(ENGINE_FIXTURES, name), 'utf8'));
const frame = (stream: 'stdout' | 'stderr', text: string): Buffer => {
    const payload = Buffer.from(text, 'utf8');
    const header = Buffer.alloc(8);
    header[0] = stream === 'stderr' ? 2 : 1;
    header.writeUInt32BE(payload.length, 4);
    return Buffer.concat([header, payload]);
};

export interface RecordedRequest {
    method: string;
    path: string;
    query: Record<string, string>;
    body?: any;
}

export interface FakeEngineOptions {
    /** Listen on this unix socket instead of a loopback TCP port. */
    socketPath?: string;
    /** Requests whose path matches never get an answer (timeouts). */
    hang?: RegExp;
    /** An engine before API 1.42: `POST /volumes/prune` rejects the `all` filter with 400. */
    oldVolumePrune?: boolean;
    /** Serve the `/srv/` paths of the compose files named by the labels as `<composeRoot>/`: a real folder the tests set up. */
    composeRoot?: string;
    /** Serve this as the compose files label of every container (a label is written by whoever made the container). */
    configFilesLabel?: string;
    /** Fields to set on containers by name (`{ scheduler: { State: 'exited' } }`), in the container list. */
    containerOverrides?: Record<string, Record<string, unknown>>;
    /** The first n `GET /exec/<id>/json` answers say `Running: true`. */
    execRunningPolls?: number;
    /** The answer to `POST /exec/<id>/start` comes after this many ms. */
    execStartDelayMs?: number;
    /** A pull whose connection drops after its first lines (no end of stream). */
    pullDrops?: boolean;
    /** A pull that sends its first lines and then nothing, ever. */
    pullSilent?: boolean;
    /** Extra log lines of `web`: one line of this many characters. */
    longLogLine?: number;
    /** n more running containers (`clone-1` ... copies of `toolbox`, with its stats). */
    cloneRunning?: number;
    /** Each stats answer waits this many ms (`statsPeak` counts how many wait at once). */
    statsDelayMs?: number;
    /** A file the fake compose CLI writes a project name to on `down`: that project's containers and networks are no longer listed. */
    composeDownMarker?: string;
}

interface ExecRecord {
    container: string;
    cmd: string[];
    user?: string;
    workdir?: string;
    tty: boolean;
}

export class FakeEngine {
    readonly requests: RecordedRequest[] = [];
    readonly resizes: Array<{ exec: string; h: string; w: string }> = [];
    /** How many exec connections the plugin has closed (a session that was left must not stay attached). */
    execSocketsClosed = 0;
    /** The most stats answers that waited at once (see `statsDelayMs`). */
    statsPeak = 0;
    private statsWaiting = 0;
    private readonly execPolls = new Map<string, number>();
    readonly stdin: string[] = [];
    private server!: http.Server;
    private readonly sockets = new Set<Socket>();
    private readonly statsCalls = new Map<string, number>();
    private readonly execs = new Map<string, ExecRecord>();
    private execCount = 0;
    private readonly createdVolumes: any[] = [];
    private readonly removedVolumes = new Set<string>();
    private readonly createdNetworks: any[] = [];
    private readonly removedNetworks = new Set<string>();
    private readonly removedContainers = new Set<string>();
    private readonly stoppedContainers = new Set<string>();
    private readonly followers: Array<{ container: string; res: http.ServerResponse }> = [];
    private readonly eventFollowers: http.ServerResponse[] = [];
    private pullGate: Promise<void> = Promise.resolve();
    private releaseGate: () => void = () => undefined;
    port = 0;

    constructor(private readonly options: FakeEngineOptions = {}) {}

    /** `tcp://127.0.0.1:<port>`, or `unix://<path>`. */
    get endpoint(): string {
        return this.options.socketPath ? `unix://${this.options.socketPath}` : `tcp://127.0.0.1:${this.port}`;
    }

    async listen(): Promise<this> {
        this.server = http.createServer((req, res) => void this.handle(req, res));
        this.server.on('upgrade', (req, socket, head) => void this.handleUpgrade(req, socket as Socket, head));
        this.server.on('connection', (s) => {
            this.sockets.add(s);
            s.on('close', () => this.sockets.delete(s));
        });
        if (this.options.socketPath) {
            if (existsSync(this.options.socketPath)) rmSync(this.options.socketPath);
            await new Promise<void>((r) => this.server.listen(this.options.socketPath, r));
        } else {
            await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r));
            this.port = (this.server.address() as AddressInfo).port;
        }
        return this;
    }

    async close(): Promise<void> {
        this.releaseGate();
        for (const s of this.sockets) s.destroy();
        await new Promise<void>((r) => this.server.close(() => r()));
    }

    /** Pulls wait (after their headers) until {@link releasePulls}. */
    holdPulls(): void {
        this.pullGate = new Promise<void>((r) => (this.releaseGate = r));
    }

    releasePulls(): void {
        this.releaseGate();
    }

    /** A log line for the followers of a container (`logs --follow`). */
    pushLog(container: string, stream: 'stdout' | 'stderr', text: string, time = '2026-12-04T10:16:00.000000000Z'): void {
        for (const f of this.followers.filter((x) => x.container === container)) f.res.write(this.logChunk(container, [{ stream, time, text }], true));
    }

    /** An event for the followers of `/events`. */
    pushEvent(event: Record<string, unknown>): void {
        for (const res of this.eventFollowers) res.write(`${JSON.stringify(event)}\n`);
    }

    /** The requests of `method` whose path starts with `prefix`. */
    calls(method: string, prefix: string): RecordedRequest[] {
        return this.requests.filter((r) => r.method === method && r.path.startsWith(prefix));
    }

    // ---------------------------------------------------------------------------------------------------------

    private containers(): any[] {
        const overrides = this.options.containerOverrides ?? {};
        const base = json('containers.json') as any[];
        const toolbox = base.find((c) => c.Names[0] === '/toolbox');
        const clones = Array.from({ length: this.options.cloneRunning ?? 0 }, (_, i) => ({ ...toolbox, Id: sha(`clone:${i + 1}`), Names: [`/clone-${i + 1}`] }));
        const gone = this.goneProject();
        return [...base, ...clones].filter((c) => !gone || c.Labels?.['com.docker.compose.project'] !== gone).map((c) => ({ ...c, ...(overrides[c.Names[0].slice(1)] ?? {}) }));
    }

    private findContainer(ref: string): any | undefined {
        const list = this.containers();
        return list.find((c) => c.Names[0] === `/${ref}` || c.Id === ref) ?? (ref.length >= 3 ? list.find((c) => c.Id.startsWith(ref)) : undefined);
    }

    /** The project the fake compose CLI took down (see `composeDownMarker`). */
    private goneProject(): string {
        const marker = this.options.composeDownMarker;
        return marker && existsSync(marker) ? readFileSync(marker, 'utf8').trim() : '';
    }

    private networks(): any[] {
        const gone = this.goneProject();
        return [...json('networks.json'), ...this.createdNetworks].filter((n) => !this.removedNetworks.has(n.Name) && (!gone || n.Labels?.['com.docker.compose.project'] !== gone));
    }

    private volumes(): any[] {
        return [...json('volumes.json').Volumes, ...this.createdVolumes].filter((v) => !this.removedVolumes.has(v.Name));
    }

    private send(res: http.ServerResponse, status: number, body?: unknown): void {
        if (body === undefined) {
            res.writeHead(status);
            res.end();
            return;
        }
        res.writeHead(status, { 'Content-Type': 'application/json' });
        const text = JSON.stringify(body);
        const root = this.options.composeRoot;
        // only the compose files named by the labels move; every other /srv path stays as the fixtures have it
        res.end(root ? text.replace(/("com\.docker\.compose\.project\.config_files":")([^"]*)(")/g, (_m, a: string, v: string, c: string) => a + (this.options.configFilesLabel ?? v.split('/srv/').join(`${root}/`)) + c) : text);
    }

    private fail(res: http.ServerResponse, status: number, message: string): void {
        this.send(res, status, { message });
    }

    private async readBody(req: http.IncomingMessage): Promise<any> {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        const text = Buffer.concat(chunks).toString('utf8');
        if (!text) return undefined;
        try {
            return JSON.parse(text);
        } catch {
            return undefined;
        }
    }

    private logChunk(container: string, entries: Array<{ stream: 'stdout' | 'stderr'; time: string; text: string }>, timestamps: boolean, tty = false): Buffer {
        const text = (e: { time: string; text: string }) => `${timestamps ? `${e.time} ` : ''}${e.text}\n`;
        if (tty) return Buffer.from(entries.map(text).join(''));
        return Buffer.concat(entries.map((e) => frame(e.stream, text(e))));
    }

    private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
        const url = new URL(req.url ?? '/', 'http://engine');
        const path = url.pathname.replace(/^\/v\d+\.\d+/, '');
        const query = Object.fromEntries(url.searchParams.entries());
        const method = req.method ?? 'GET';
        const body = method === 'POST' || method === 'DELETE' ? await this.readBody(req) : undefined;
        this.requests.push({ method, path, query, ...(body !== undefined ? { body } : {}) });
        if (this.options.hang?.test(path)) return;
        try {
            await this.route(method, path, query, body, req, res);
        } catch (err) {
            this.fail(res, 500, `fake engine: ${(err as Error).message}`);
        }
    }

    private async route(method: string, path: string, query: Record<string, string>, body: any, req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
        let m: RegExpExecArray | null;
        if (method === 'GET' && path === '/version') return this.send(res, 200, json('version.json'));
        if (method === 'GET' && path === '/info') return this.send(res, 200, json('info.json'));
        if (method === 'GET' && path === '/system/df') return this.send(res, 200, json('df.json'));
        if (method === 'GET' && path === '/events') return this.events(query, res);
        if (method === 'GET' && path === '/containers/json') {
            let list = this.containers();
            if (query.all !== '1' && query.all !== 'true') list = list.filter((c) => ['running', 'paused', 'restarting'].includes(c.State));
            if (query.filters) {
                const filters = JSON.parse(query.filters) as Record<string, string[]>;
                if (filters.id) list = list.filter((c) => filters.id.some((id) => c.Id.startsWith(id)));
            }
            return this.send(res, 200, list);
        }
        if ((m = /^\/containers\/([^/]+)\/json$/.exec(path)) && method === 'GET') {
            const c = this.findContainer(decodeURIComponent(m[1]));
            if (!c) return this.fail(res, 404, `No such container: ${m[1]}`);
            return this.send(res, 200, json(`container-${c.Names[0].slice(1)}.json`));
        }
        if ((m = /^\/containers\/([^/]+)\/logs$/.exec(path)) && method === 'GET') return this.logs(decodeURIComponent(m[1]), query, res);
        if ((m = /^\/containers\/([^/]+)\/stats$/.exec(path)) && method === 'GET') {
            const c = this.findContainer(decodeURIComponent(m[1]));
            if (!c) return this.fail(res, 404, `No such container: ${m[1]}`);
            const name = c.Names[0].slice(1);
            const file = `stats-${name.startsWith('clone-') ? 'toolbox' : name}.json`;
            if (!existsSync(join(ENGINE_FIXTURES, file))) return this.fail(res, 409, `container ${c.Id} is not running`);
            if (this.options.statsDelayMs) {
                this.statsPeak = Math.max(this.statsPeak, ++this.statsWaiting);
                await new Promise((r) => setTimeout(r, this.options.statsDelayMs));
                this.statsWaiting--;
            }
            const samples = json(file) as any[];
            const n = this.statsCalls.get(name) ?? 0;
            this.statsCalls.set(name, n + 1);
            return this.send(res, 200, samples[n % samples.length]);
        }
        if ((m = /^\/containers\/([^/]+)\/(start|stop|restart|kill|pause|unpause)$/.exec(path)) && method === 'POST') return this.action(decodeURIComponent(m[1]), m[2], res);
        if ((m = /^\/containers\/([^/]+)\/exec$/.exec(path)) && method === 'POST') {
            const c = this.findContainer(decodeURIComponent(m[1]));
            if (!c) return this.fail(res, 404, `No such container: ${m[1]}`);
            if (c.State === 'paused') return this.fail(res, 409, `Container ${c.Id} is paused, unpause the container before exec`);
            if (c.State !== 'running') return this.fail(res, 409, `container ${c.Id} is not running`);
            const id = sha(`exec:${++this.execCount}`);
            this.execs.set(id, { container: c.Names[0].slice(1), cmd: body?.Cmd ?? [], user: body?.User, workdir: body?.WorkingDir, tty: body?.Tty === true });
            return this.send(res, 201, { Id: id });
        }
        if ((m = /^\/exec\/([^/]+)\/json$/.exec(path)) && method === 'GET') {
            const e = this.execs.get(m[1]);
            if (!e) return this.fail(res, 404, `No such exec instance: ${m[1]}`);
            const polls = (this.execPolls.get(m[1]) ?? 0) + 1;
            this.execPolls.set(m[1], polls);
            const running = polls <= (this.options.execRunningPolls ?? 0);
            return this.send(res, 200, { ID: m[1], Running: running, ExitCode: running ? null : this.execFixture(e).exitCode ?? 0, ContainerID: e.container });
        }
        if ((m = /^\/exec\/([^/]+)\/resize$/.exec(path)) && method === 'POST') {
            this.resizes.push({ exec: m[1], h: query.h, w: query.w });
            return this.send(res, 200);
        }
        if ((m = /^\/containers\/([^/]+)$/.exec(path)) && method === 'DELETE') {
            const c = this.findContainer(decodeURIComponent(m[1]));
            if (!c) return this.fail(res, 404, `No such container: ${m[1]}`);
            if (c.State !== 'exited' && !this.stoppedContainers.has(c.Id) && query.force !== '1') return this.fail(res, 409, `You cannot remove a running container ${c.Id}. Stop the container before attempting removal or force remove`);
            this.removedContainers.add(c.Id);
            return this.send(res, 204);
        }
        // images
        if (method === 'GET' && path === '/images/json') return this.send(res, 200, json('images.json'));
        if (method === 'POST' && path === '/images/create') return this.pull(query, res);
        if (method === 'POST' && path === '/images/prune') return this.send(res, 200, json('images-prune.json'));
        if ((m = /^\/images\/(.+)$/.exec(path)) && method === 'DELETE') {
            const ref = decodeURIComponent(m[1]);
            const image = (json('images.json') as any[]).find((i) => i.Id === ref || i.Id === `sha256:${ref}` || i.Id.startsWith(`sha256:${ref}`) || (i.RepoTags ?? []).includes(ref));
            if (!image) return this.fail(res, 404, `No such image: ${ref}`);
            const user = this.containers().find((c) => c.ImageID === image.Id);
            if (user && query.force !== '1') return this.fail(res, 409, `conflict: unable to delete ${image.Id.slice(7, 19)} (must be forced) - image is being used by ${user.State === 'running' ? 'running' : 'stopped'} container ${user.Id.slice(0, 12)}`);
            return this.send(res, 200, json('image-delete.json'));
        }
        // volumes
        if (method === 'GET' && path === '/volumes') return this.send(res, 200, { Volumes: this.volumes(), Warnings: null });
        if (method === 'POST' && path === '/volumes/prune') {
            if (this.options.oldVolumePrune && query.filters && JSON.parse(query.filters).all) return this.fail(res, 400, 'invalid filter \'all\'');
            return this.send(res, 200, json('volumes-prune.json'));
        }
        if (method === 'POST' && path === '/volumes/create') {
            const volume = { CreatedAt: '2026-12-04T10:15:00Z', Driver: body?.Driver ?? 'local', Labels: body?.Labels ?? {}, Mountpoint: `/var/lib/docker/volumes/${body?.Name}/_data`, Name: body?.Name, Options: null, Scope: 'local' };
            if (!this.volumes().some((v) => v.Name === body?.Name)) this.createdVolumes.push(volume);
            this.removedVolumes.delete(body?.Name);
            return this.send(res, 201, volume);
        }
        if ((m = /^\/volumes\/(.+)$/.exec(path))) {
            const name = decodeURIComponent(m[1]);
            const volume = this.volumes().find((v) => v.Name === name);
            if (!volume) return this.fail(res, 404, `get ${name}: no such volume`);
            if (method === 'GET') return this.send(res, 200, volume);
            if (method === 'DELETE') {
                const users = this.containers().filter((c) => (c.Mounts ?? []).some((x: any) => x.Name === name));
                if (users.length) return this.fail(res, 409, `remove ${name}: volume is in use - [${users.map((c) => c.Id).join(', ')}]`);
                this.removedVolumes.add(name);
                return this.send(res, 204);
            }
        }
        // networks
        if (method === 'GET' && path === '/networks') {
            let list = this.networks();
            if (query.filters) {
                const labels: string[] = JSON.parse(query.filters).label ?? [];
                list = list.filter((n) => labels.every((l) => n.Labels?.[l.split('=')[0]] === l.split('=')[1]));
            }
            return this.send(res, 200, list);
        }
        // the plugin removes the unused networks itself: the engine's prune would take those of hidden and protected containers
        if (method === 'POST' && path === '/networks/prune') return this.fail(res, 500, 'fake engine: the plugin must not call the engine\'s network prune');
        if (method === 'POST' && path === '/networks/create') {
            if (this.networks().some((n) => n.Name === body?.Name)) return this.fail(res, 409, `network with name ${body?.Name} already exists`);
            const id = sha(`network:${body?.Name}`);
            this.createdNetworks.push({
                Name: body?.Name, Id: id, Created: '2026-12-04T10:15:00.000000000Z', Scope: 'local', Driver: body?.Driver ?? 'bridge', EnableIPv6: false,
                IPAM: { Driver: 'default', Options: null, Config: body?.IPAM?.Config ?? [] }, Internal: body?.Internal === true, Attachable: false, Ingress: false, Containers: {}, Options: {}, Labels: {},
            });
            this.removedNetworks.delete(body?.Name);
            return this.send(res, 201, { Id: id, Warning: '' });
        }
        if ((m = /^\/networks\/([^/]+)$/.exec(path))) {
            const ref = decodeURIComponent(m[1]);
            const network = this.networks().find((n) => n.Name === ref || n.Id === ref || (ref.length >= 3 && n.Id.startsWith(ref)));
            if (!network) return this.fail(res, 404, `network ${ref} not found`);
            if (method === 'GET') return this.send(res, 200, network);
            if (method === 'DELETE') {
                if (['bridge', 'host', 'none'].includes(network.Name)) return this.fail(res, 403, `${network.Name} is a pre-defined network and cannot be removed`);
                // only running containers have an endpoint on a network
                const live = (id: string) => ['running', 'paused', 'restarting'].includes(this.containers().find((c) => c.Id === id)?.State ?? 'running');
                if (Object.keys(network.Containers ?? {}).some((id) => !this.removedContainers.has(id) && live(id))) return this.fail(res, 403, `error while removing network: network ${network.Name} id ${network.Id} has active endpoints`);
                this.removedNetworks.add(network.Name);
                return this.send(res, 204);
            }
        }
        return this.fail(res, 404, 'page not found');
    }

    private events(query: Record<string, string>, res: http.ServerResponse): void {
        const since = Number(query.since ?? 0);
        const until = query.until !== undefined ? Number(query.until) : undefined;
        const items = (json('events.json') as any[]).filter((e) => e.time >= since && (until === undefined || e.time <= until));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.write(items.map((e) => JSON.stringify(e)).join('\n') + (items.length ? '\n' : ''));
        if (until !== undefined) {
            res.end();
            return;
        }
        this.eventFollowers.push(res);
    }

    private logs(ref: string, query: Record<string, string>, res: http.ServerResponse): void {
        const c = this.findContainer(ref);
        if (!c) return this.fail(res, 404, `No such container: ${ref}`);
        const name = c.Names[0].slice(1);
        const tty = json(`container-${name}.json`).Config.Tty === true;
        let entries = json(`logs-${name}.json`) as Array<{ stream: 'stdout' | 'stderr'; time: string; text: string }>;
        if (name === 'web' && this.options.longLogLine) entries = [...entries, { stream: 'stdout', time: '2026-12-04T10:14:59.000000000Z', text: 'x'.repeat(this.options.longLogLine) }];
        if (query.since) entries = entries.filter((e) => Date.parse(e.time.replace(/\.\d+Z$/, 'Z')) / 1000 >= Number(query.since));
        if (query.tail && query.tail !== 'all') entries = entries.slice(-Number(query.tail));
        const timestamps = query.timestamps === '1' || query.timestamps === 'true';
        res.writeHead(200, { 'Content-Type': tty ? 'application/vnd.docker.raw-stream' : 'application/vnd.docker.multiplexed-stream' });
        res.write(this.logChunk(name, entries, timestamps, tty));
        if (query.follow === '1' || query.follow === 'true') {
            this.followers.push({ container: name, res });
            return;
        }
        res.end();
    }

    private action(ref: string, action: string, res: http.ServerResponse): void {
        const c = this.findContainer(ref);
        if (!c) return this.fail(res, 404, `No such container: ${ref}`);
        const state = c.State as string;
        switch (action) {
            case 'start':
                this.stoppedContainers.delete(c.Id);
                return state === 'running' ? this.send(res, 304) : state === 'paused' ? this.fail(res, 409, `Container ${c.Id} is paused`) : this.send(res, 204);
            case 'stop':
                this.stoppedContainers.add(c.Id);
                return state === 'exited' ? this.send(res, 304) : this.send(res, 204);
            case 'restart':
                return this.send(res, 204);
            case 'kill':
                return state === 'running' || state === 'paused' ? this.send(res, 204) : this.fail(res, 409, `Cannot kill container: ${c.Names[0].slice(1)}: Container ${c.Id} is not running`);
            case 'pause':
                return state === 'paused' ? this.fail(res, 409, `Container ${c.Id} is already paused`) : state === 'running' ? this.send(res, 204) : this.fail(res, 409, `Container ${c.Id} is not running`);
            case 'unpause':
                return state === 'paused' ? this.send(res, 204) : this.fail(res, 409, `Container ${c.Id} is not paused`);
        }
    }

    private async pull(query: Record<string, string>, res: http.ServerResponse): Promise<void> {
        const repo = query.fromImage.replace(/@.*$/, '');
        const file = `pull-${repo.replace(/\//g, '_')}.json`;
        if (!existsSync(join(ENGINE_FIXTURES, file))) return this.fail(res, 404, `pull access denied for ${repo}, repository does not exist or may require 'docker login'`);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        const lines = json(file) as any[];
        res.write(lines.slice(0, 4).map((l) => JSON.stringify(l)).join('\r\n') + '\r\n');
        if (this.options.pullDrops) {
            await new Promise((r) => setTimeout(r, 30)); // the first lines are out
            res.destroy();
            return;
        }
        if (this.options.pullSilent) return;
        await this.pullGate;
        res.end(lines.slice(4).map((l) => JSON.stringify(l)).join('\r\n') + '\r\n');
    }

    private execFixture(e: ExecRecord): any {
        const fixtures = json('exec.json');
        return fixtures.commands[e.cmd.join(' ')] ?? fixtures.default;
    }

    private async handleUpgrade(req: http.IncomingMessage, socket: Socket, head: Buffer): Promise<void> {
        const url = new URL(req.url ?? '/', 'http://engine');
        const path = url.pathname.replace(/^\/v\d+\.\d+/, '');
        const m = /^\/exec\/([^/]+)\/start$/.exec(path);
        const exec = m ? this.execs.get(m[1]) : undefined;
        this.requests.push({ method: req.method ?? 'POST', path, query: {} });
        if (!m || !exec) {
            socket.end('HTTP/1.1 404 Not Found\r\nContent-Type: application/json\r\nContent-Length: 0\r\n\r\n');
            return;
        }
        if (this.options.hang?.test(path)) return;
        socket.on('close', () => void this.execSocketsClosed++);
        // an engine closes its side when the client hangs up
        socket.on('end', () => socket.end());
        // The request body (the JSON of the start request) belongs to the request, not to the stream: like the real
        // engine, read exactly Content-Length bytes of it, wherever they arrive (in `head`, split over several
        // chunks, or long after the headers), and only what follows is the stream's input. Listening starts now,
        // before any delay, so nothing is lost; input is held until the greeting. Which of the two takes the body depends on Node's version and on how the segments fell: its HTTP parser may
        // already have taken some of it (then it is buffered in `req`), may keep taking it after the upgrade (then
        // it comes through `req` later), or leave it to the socket. Count the bytes from all three.
        let bodyLeft = Number(req.headers['content-length'] ?? 0) || 0;
        bodyLeft = Math.max(0, bodyLeft - req.readableLength);
        req.read();
        req.on('data', (c: Buffer) => void (bodyLeft = Math.max(0, bodyLeft - c.length)));
        let input: ((data: Buffer) => void) | undefined;
        const held: Buffer[] = [];
        const onData = (data: Buffer) => {
            if (bodyLeft > 0) {
                const taken = Math.min(bodyLeft, data.length);
                bodyLeft -= taken;
                data = data.subarray(taken);
            }
            if (!data.length) return;
            if (input) input(data);
            else held.push(data);
        };
        socket.on('data', onData);
        socket.on('error', () => undefined);
        if (head?.length) onData(head);
        if (this.options.execStartDelayMs) await new Promise((r) => setTimeout(r, this.options.execStartDelayMs));
        if (socket.destroyed) return;
        socket.write('HTTP/1.1 101 UPGRADED\r\nContent-Type: application/vnd.docker.raw-stream\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n');
        const fixture = this.execFixture(exec);
        if (!exec.tty) {
            if (fixture.hang) return;
            if (fixture.bigOutput) {
                const chunk = 'y\n'.repeat(512 * 1024);
                socket.write(frame('stdout', chunk));
                socket.write(frame('stdout', chunk));
                socket.write(frame('stderr', 'z\n'));
            }
            for (const f of fixture.frames as Array<{ stream: 'stdout' | 'stderr'; text: string }>) socket.write(frame(f.stream, f.text));
            socket.end();
            return;
        }
        // interactive: a greeting, then every input echoed back, until the exit input
        const script = json('exec.json').interactive;
        const feed = (data: Buffer) => {
            if (!data.length) return;
            const text = data.toString('utf8');
            this.stdin.push(text);
            if (text === script.exitOn) {
                socket.end(script.exitMessage);
                return;
            }
            socket.write(`${script.echoPrefix}${text}`);
        };
        socket.write(script.greeting);
        input = feed;
        for (const data of held.splice(0)) feed(data);
    }
}
