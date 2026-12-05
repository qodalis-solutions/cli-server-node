/**
 * Registry logins (section 14.1): the normalized server names, the limits, the store in the plugin's data folder
 * (`registries.json`, 0600, written through a temporary file and a rename) and the two ways a login reaches the engine
 * or the compose CLI (the `X-Registry-Auth` header of a pull, the `config.json` of `DOCKER_CONFIG`). The password
 * lives only in the store, in those two places and in the memory of the request that checks it: it is never answered,
 * logged, audited or put in an error text.
 */
import { chmodSync, closeSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeSync } from 'fs';
import { join } from 'path';
import { randomBytes } from 'crypto';
import { DockerError } from './engine';

export const MAX_REGISTRIES = 50;
export const DOCKER_HUB = 'docker.io';
/** The server name Docker Hub has in the `config.json` of the docker CLI. */
export const DOCKER_HUB_CONFIG_KEY = 'https://index.docker.io/v1/';
const HUB_ALIASES = new Set(['docker.io', 'index.docker.io', 'registry-1.docker.io']);
const CONTROL = /[\u0000-\u001f\u007f]/;
const HOST = /^[a-z0-9]([a-z0-9._-]*[a-z0-9])?(:[0-9]{1,5})?$/;

/** A login as it is kept. */
export interface RegistryEntry {
    server: string;
    username: string;
    password: string;
    addedBy: string;
    addedAt: string;
    updatedAt: string;
}

/** What the routes answer: the entry without its password. */
export interface DockerRegistry {
    server: string;
    username: string;
    addedBy: string;
    addedAt: string;
    updatedAt: string;
}

export const toRegistry = (entry: RegistryEntry): DockerRegistry => ({ server: entry.server, username: entry.username, addedBy: entry.addedBy, addedAt: entry.addedAt, updatedAt: entry.updatedAt });

/**
 * The server of a registry as it is kept: lower case, no scheme, no path, no trailing `/`; Docker Hub is `docker.io`
 * (`index.docker.io`, `registry-1.docker.io` and `https://index.docker.io/v1/` mean the same). 400 for text that is not
 * a host name with an optional port.
 */
export function normalizeRegistryServer(input: unknown): string {
    if (typeof input !== 'string' || input.length < 1 || input.length > 253) throw new DockerError(400, 'server must be 1 to 253 characters');
    if (CONTROL.test(input)) throw new DockerError(400, 'server must not contain control characters');
    let text = input.toLowerCase();
    text = text.replace(/^[a-z][a-z0-9+.-]*:\/\//, '');
    const slash = text.indexOf('/');
    if (slash >= 0) text = text.slice(0, slash);
    if (!HOST.test(text)) throw new DockerError(400, 'server must be a registry host name, for example ghcr.io');
    return HUB_ALIASES.has(text) ? DOCKER_HUB : text;
}

/**
 * The registry an image comes from, by Docker's `splitDockerDomain`: the part before the first `/` is a registry host when it
 * contains a `.` or `:`, is `localhost` or contains an upper-case letter (then matched lower-cased); anything else is Docker Hub.
 */
export function registryOfImage(imageName: string): string {
    const slash = imageName.indexOf('/');
    if (slash < 0) return DOCKER_HUB;
    const first = imageName.slice(0, slash);
    if (first.includes('.') || first.includes(':') || first === 'localhost' || first !== first.toLowerCase()) return HUB_ALIASES.has(first.toLowerCase()) ? DOCKER_HUB : first.toLowerCase();
    return DOCKER_HUB;
}

export function checkUsername(value: unknown): string {
    if (typeof value !== 'string' || value.length < 1 || value.length > 255) throw new DockerError(400, 'username must be 1 to 255 characters');
    if (CONTROL.test(value)) throw new DockerError(400, 'username must not contain control characters');
    // the username and the password are joined with a colon in the config.json of compose
    if (value.includes(':')) throw new DockerError(400, "username must not contain ':'");
    return value;
}

export function checkPassword(value: unknown): string {
    if (typeof value !== 'string' || value.length < 1 || value.length > 4096) throw new DockerError(400, 'password must be 1 to 4096 characters');
    if (CONTROL.test(value)) throw new DockerError(400, 'password must not contain control characters');
    return value;
}

/** `text` with every occurrence of the passwords replaced by `***` (an engine's message is never trusted not to echo one). */
export function scrub(text: string, ...secrets: Array<string | undefined>): string {
    let result = text;
    for (const secret of secrets) if (secret) result = result.split(secret).join('***');
    return result;
}

/** The `X-Registry-Auth` header of a pull: base64url of the JSON `{ username, password, serveraddress }`. */
export function registryAuthHeader(entry: Pick<RegistryEntry, 'server' | 'username' | 'password'>): string {
    return Buffer.from(JSON.stringify({ username: entry.username, password: entry.password, serveraddress: entry.server })).toString('base64url');
}

/** The `config.json` of the `DOCKER_CONFIG` folder of a compose run (Docker Hub as `https://index.docker.io/v1/`; no credential helper). */
export function dockerConfigJson(entries: RegistryEntry[]): string {
    const auths: Record<string, { auth: string }> = {};
    for (const e of [...entries].sort((a, b) => (a.server < b.server ? -1 : a.server > b.server ? 1 : 0))) {
        auths[e.server === DOCKER_HUB ? DOCKER_HUB_CONFIG_KEY : e.server] = { auth: Buffer.from(`${e.username}:${e.password}`).toString('base64') };
    }
    return JSON.stringify({ auths });
}

/** Every form of the stored passwords a compose line could echo: clear, base64 of the password and of `user:password` (standard and URL-safe). */
export function registrySecrets(entries: RegistryEntry[]): string[] {
    const out = new Set<string>();
    for (const e of entries) {
        for (const text of [e.password, `${e.username}:${e.password}`]) {
            out.add(text);
            out.add(Buffer.from(text).toString('base64'));
            out.add(Buffer.from(text).toString('base64url'));
        }
    }
    return Array.from(out).filter(Boolean);
}

const byServer = (a: RegistryEntry, b: RegistryEntry): number => (a.server < b.server ? -1 : a.server > b.server ? 1 : 0);

/**
 * The logins, in `<plugin data dir>/registries.json` (without a data folder, in memory only). Every change is one
 * read-modify-write run one after the other, written through a temporary file and a rename.
 */
export class RegistryStore {
    private memory: RegistryEntry[] = [];
    private chain: Promise<unknown> = Promise.resolve();

    constructor(private readonly dataDir?: string) {
        this.removeStaleTemps();
    }

    /** Temporary files of a write that never finished (`registries.json.<hex>.tmp`) older than an hour are removed. */
    private removeStaleTemps(): void {
        if (!this.dataDir) return;
        try {
            for (const name of readdirSync(this.dataDir)) {
                if (!/^registries\.json\.[0-9a-f]+\.tmp$/.test(name)) continue;
                const path = join(this.dataDir, name);
                if (Date.now() - statSync(path).mtimeMs > 3_600_000) rmSync(path, { force: true });
            }
        } catch {
            // no folder yet, or not readable: nothing to clean
        }
    }

    private get file(): string | undefined {
        return this.dataDir ? join(this.dataDir, 'registries.json') : undefined;
    }

    /** The entries as the file has them; a file that cannot be read or parsed is a 500 (the credentials are never dropped silently). */
    load(): RegistryEntry[] {
        const file = this.file;
        if (!file) return this.memory.map((e) => ({ ...e }));
        let text: string;
        try {
            text = readFileSync(file, 'utf8');
        } catch (err) {
            if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
            throw new DockerError(500, 'cannot read the registries file');
        }
        try {
            const parsed = JSON.parse(text) as { registries?: unknown };
            if (!parsed || !Array.isArray(parsed.registries)) throw new Error('shape');
            const entries = parsed.registries.map((raw: any): RegistryEntry => {
                if (!raw || typeof raw.server !== 'string' || typeof raw.username !== 'string' || typeof raw.password !== 'string') throw new Error('entry');
                return { server: raw.server, username: raw.username, password: raw.password, addedBy: String(raw.addedBy ?? ''), addedAt: String(raw.addedAt ?? ''), updatedAt: String(raw.updatedAt ?? '') };
            });
            // a file somebody made readable again is tightened
            try {
                if ((statSync(file).mode & 0o777) !== 0o600) chmodSync(file, 0o600);
            } catch {
                // the file is read anyway
            }
            return entries.sort(byServer);
        } catch {
            throw new DockerError(500, 'cannot read the registries file');
        }
    }

    /** The entry of a server, or undefined. */
    find(server: string): RegistryEntry | undefined {
        return this.load().find((e) => e.server === server);
    }

    private write(entries: RegistryEntry[]): void {
        const file = this.file;
        const sorted = [...entries].sort(byServer);
        if (!file) {
            this.memory = sorted.map((e) => ({ ...e }));
            return;
        }
        mkdirSync(this.dataDir!, { recursive: true, mode: 0o700 });
        const temp = `${file}.${randomBytes(6).toString('hex')}.tmp`;
        const fd = openSync(temp, 'wx', 0o600);
        // a failed write (a full disk) never leaves the temporary file behind
        try {
            try {
                const data = Buffer.from(`${JSON.stringify({ registries: sorted }, null, 2)}\n`, 'utf8');
                for (let done = 0; done < data.length; ) done += writeSync(fd, data, done, data.length - done);
                fsyncSync(fd);
            } finally {
                closeSync(fd);
            }
            chmodSync(temp, 0o600);
            renameSync(temp, file);
        } catch (err) {
            rmSync(temp, { force: true });
            throw err;
        }
    }

    /** Runs a change after the ones before it: `change` gets the current entries and returns the ones to keep (or undefined for no write) and its result. */
    mutate<T>(change: (entries: RegistryEntry[]) => { entries?: RegistryEntry[]; result: T }): Promise<T> {
        const run = this.chain.then(() => {
            const { entries, result } = change(this.load());
            if (entries) this.write(entries);
            return result;
        });
        this.chain = run.catch(() => undefined);
        return run;
    }
}
