/**
 * Compose support: where the compose files are (only under `composeRoots`), and running the `docker compose` CLI.
 * Every path is checked here (real paths, regular files, sizes), the CLI is started without a shell from an argument
 * array, and its output is only ever shown, never interpreted.
 */
import { spawn } from 'child_process';
import { closeSync, constants as fsConstants, fstatSync, lstatSync, openSync, readdirSync, readSync, realpathSync, statSync } from 'fs';
import { basename, dirname, isAbsolute, join, sep } from 'path';

/** Names of stacks: what a folder under a root must be called to be one. */
export const STACK_NAME = /^[a-z0-9][a-z0-9_-]{0,62}$/;
/** The files that make a folder a stack, in the order they are looked for. */
export const COMPOSE_FILE_NAMES = ['compose.yaml', 'compose.yml', 'docker-compose.yml', 'docker-compose.yaml'];
export const COMPOSE_FILE_CAP = 256 * 1024;
const MAX_FOLDERS_PER_ROOT = 200;
const YAML = /\.ya?ml$/i;

const realOf = (path: string): string | undefined => {
    try {
        return realpathSync(path);
    } catch {
        return undefined;
    }
};

/** The real paths of the roots that exist (absolute paths only). */
export function realRoots(roots: string[]): string[] {
    return roots
        .filter((r) => typeof r === 'string' && isAbsolute(r))
        .map(realOf)
        .filter((r): r is string => r !== undefined);
}

/** Whether `real` is a root or lies under one (the sibling `/data-x` of `/data` does not). */
export function isUnderRoot(real: string, roots: string[]): boolean {
    return realRoots(roots).some((r) => real === r || real.startsWith(r.endsWith(sep) ? r : r + sep));
}

/**
 * A compose file that may be used: an absolute path ending in .yml/.yaml whose real path lies under the real path of
 * one of `roots`, a regular file of at most `maxBytes` bytes. Returns its real path, else null (never an error): the label
 * that names a file is written by whoever created the container.
 */
export function checkComposeFile(path: string, roots: string[], maxBytes = COMPOSE_FILE_CAP): string | null {
    if (typeof path !== 'string' || !isAbsolute(path) || !YAML.test(path)) return null;
    try {
        const real = realpathSync(path);
        if (!YAML.test(real) || !isUnderRoot(real, roots)) return null;
        const stat = statSync(real);
        return stat.isFile() && stat.size <= maxBytes ? real : null;
    } catch {
        return null;
    }
}

/**
 * The rule of a label file and of `up`'s `file`: `checkComposeFile`, and the file's folder is a real directory (not a link)
 * directly under a root, as `<root>/<name>` is. A file deeper than that, or in a symlinked folder, is not used.
 */
export function checkStackComposeFile(path: string, roots: string[], maxBytes = COMPOSE_FILE_CAP): string | null {
    const real = checkComposeFile(path, roots, maxBytes);
    if (!real) return null;
    try {
        const folder = dirname(path);
        if (!lstatSync(folder).isDirectory()) return null;
        const parent = realpathSync(dirname(folder));
        return realRoots(roots).includes(parent) ? real : null;
    } catch {
        return null;
    }
}

/** The content of a checked compose file, read from the open file for at most `maxBytes` bytes; null when it fails any check. */
export function readComposeFile(path: string, roots: string[], maxBytes = COMPOSE_FILE_CAP): string | null {
    const real = checkComposeFile(path, roots, maxBytes);
    if (!real) return null;
    try {
        const fd = openSync(real, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
        try {
            const stat = fstatSync(fd);
            if (!stat.isFile() || stat.size > maxBytes) return null;
            const buffer = Buffer.alloc(maxBytes);
            let length = 0;
            while (length < maxBytes) {
                const n = readSync(fd, buffer, length, maxBytes - length, null);
                if (n === 0) break;
                length += n;
            }
            return buffer.subarray(0, length).toString('utf8');
        } finally {
            closeSync(fd);
        }
    } catch {
        return null;
    }
}

/** A compose file found by a rule: the path it is known by and its real path (what the CLI is given). */
export interface FoundComposeFile {
    path: string;
    real: string;
}

/** The stack folder `<root>/<name>`: a real directory (not a link) directly under the root. */
const isStackFolder = (root: string, name: string): boolean => {
    try {
        return lstatSync(join(root, name)).isDirectory();
    } catch {
        return false;
    }
};

/**
 * `<root>/<name>/compose.yaml|compose.yml|docker-compose.yml|docker-compose.yaml`, the first that passes the checks, in
 * the order of the roots. The stack folder must be a real folder directly under the root: a link `a -> b` is not the stack `a`.
 */
export function findRootComposeFile(name: string, roots: string[]): FoundComposeFile | null {
    if (!STACK_NAME.test(name)) return null;
    for (const root of roots) {
        if (typeof root !== 'string' || !isAbsolute(root) || !isStackFolder(root, name)) continue;
        for (const file of COMPOSE_FILE_NAMES) {
            const path = join(root, name, file);
            const real = checkComposeFile(path, roots);
            if (real) return { path, real };
        }
    }
    return null;
}

/** The stacks of the roots' immediate sub-folders (at most 200 per root): a valid name and one of the four files. */
export function discoverComposeStacks(roots: string[]): Array<{ name: string; file: FoundComposeFile }> {
    const found = new Map<string, FoundComposeFile>();
    for (const root of roots) {
        if (typeof root !== 'string' || !isAbsolute(root)) continue;
        let entries: string[];
        try {
            entries = readdirSync(root).sort().slice(0, MAX_FOLDERS_PER_ROOT);
        } catch {
            continue;
        }
        for (const name of entries) {
            if (found.has(name) || !STACK_NAME.test(name)) continue;
            // the order of the roots decides: a folder of an earlier root hides the same name in a later one
            const file = findRootComposeFile(name, roots);
            if (file) found.set(name, file);
        }
    }
    return Array.from(found.entries()).map(([name, file]) => ({ name, file }));
}

/** A folder that is a real directory (not a link) under a root. */
export function isPlainFolderUnderRoot(folder: string, roots: string[]): boolean {
    try {
        if (!lstatSync(folder).isDirectory()) return false;
        const real = realpathSync(folder);
        return isUnderRoot(real, roots);
    } catch {
        return false;
    }
}

// ---------------------------------------------------------------------------------------------------------------
// Running the CLI
// ---------------------------------------------------------------------------------------------------------------

const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b[@-Z\\-_]|\u001b\][^\u0007]*\u0007/g;
export const stripAnsi = (text: string): string => text.replace(ANSI, '');
const MAX_LOG_LINES = 200;
const MAX_LINE = 2000;
const MAX_OUTPUT = 64 * 1024;

export interface ComposeRunOptions {
    /** The program and its leading words (`composeCommand` split), then the arguments. */
    argv: string[];
    cwd: string;
    env?: NodeJS.ProcessEnv;
    timeoutMs: number;
    /** Called with the last (at most 200) lines whenever there is a new line. */
    onLines?: (lines: string[]) => void;
    /** Running processes are added here (killed when the plugin stops). */
    registry?: Set<{ kill(): void }>;
    /** Texts (the TLS file paths of the host) replaced by `<tls file>` in every line of the output. */
    redact?: string[];
    /** Secrets (registry passwords, in clear and encoded) replaced by `***` in every line of the output. */
    secrets?: string[];
}

const MAX_STDOUT = 2 * 1024 * 1024;

export interface ComposeRunResult {
    exitCode: number | null;
    timedOut: boolean;
    /** The CLI could not be started (not found, not executable). */
    spawnError?: NodeJS.ErrnoException;
    /** The last 200 lines of stdout and stderr merged, without ANSI codes, cut at 2000 characters. */
    lines: string[];
    /** The same output as text, at most 64 KB. */
    text: string;
    /** What the CLI wrote to its standard output, as it is (at most 2 MB; `config --format json`). */
    stdout: string;
}

/** Runs the compose CLI without a shell; killed (SIGKILL) at the time limit. Never rejects. */
export function runCompose(options: ComposeRunOptions): Promise<ComposeRunResult> {
    return new Promise((resolve) => {
        const [program, ...args] = options.argv;
        const lines: string[] = [];
        let text = '';
        let stdout = '';
        const partial = { out: '', err: '' };
        let timedOut = false;
        let settled = false;
        let child: ReturnType<typeof spawn>;
        const finish = (result: Partial<ComposeRunResult>) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            flush();
            resolve({ exitCode: null, timedOut, lines: lines.slice(-MAX_LOG_LINES), text, stdout, ...result });
        };
        const redact = Array.from(new Set((options.redact ?? []).filter((x) => typeof x === 'string' && x))).sort((a, b) => b.length - a.length);
        const secrets = Array.from(new Set((options.secrets ?? []).filter((x) => typeof x === 'string' && x))).sort((a, b) => b.length - a.length);
        const scrub = (text: string) => {
            for (const secret of redact) text = text.split(secret).join('<tls file>');
            for (const secret of secrets) text = text.split(secret).join('***');
            return text;
        };
        // a line cut at the limit: blank what is left of a secret whose rest was cut away
        const cutAt = (text: string) => {
            let cut = text.slice(0, MAX_LINE);
            for (const secret of [...secrets, ...redact]) {
                for (let k = Math.min(secret.length - 1, cut.length); k > 0; k--) {
                    if (cut.endsWith(secret.slice(0, k))) {
                        cut = `${cut.slice(0, cut.length - k)}***`;
                        break;
                    }
                }
            }
            return `${cut}…`;
        };
        const push = (line: string) => {
            const clean = scrub(stripAnsi(line).replace(/\r/g, ''));
            if (!clean.trim()) return;
            const cut = clean.length > MAX_LINE ? cutAt(clean) : clean;
            lines.push(cut);
            if (lines.length > MAX_LOG_LINES) lines.shift();
            if (text.length < MAX_OUTPUT) text += `${cut}\n`;
            options.onLines?.(lines.slice());
        };
        // a line that never ends is cut at the line limit and the rest of it is dropped
        const dropping = { out: false, err: false };
        const feed = (kind: 'out' | 'err') => (chunk: Buffer) => {
            // a progress display redraws a line with \r: every redraw is a line of its own
            const parts = (partial[kind] + chunk.toString('utf8')).split(/\n|\r(?!\n)/);
            partial[kind] = parts.pop() ?? '';
            for (const part of parts) {
                push(part);
                dropping[kind] = false;
            }
            if (partial[kind].length > MAX_LINE) {
                // scrubbed before the cut: a secret across the limit must not leave its start behind
                partial[kind] = cutAt(scrub(stripAnsi(partial[kind]).replace(/\r/g, '')));
                dropping[kind] = true;
            } else if (dropping[kind]) {
                partial[kind] = '';
            }
        };
        const flush = () => {
            if (options.registry) options.registry.delete(handle);
            for (const kind of ['out', 'err'] as const) {
                if (partial[kind]) push(partial[kind]);
                partial[kind] = '';
            }
        };
        const kill = () => {
            // the whole process group: a child of the CLI would keep the pipes open
            try {
                if (child?.pid && process.platform !== 'win32') process.kill(-child.pid, 'SIGKILL');
                else child?.kill('SIGKILL');
            } catch {
                child?.kill('SIGKILL');
            }
        };
        const handle = { kill };
        const timer = setTimeout(() => {
            timedOut = true;
            kill();
            finish({ exitCode: null });
        }, options.timeoutMs);
        try {
            child = spawn(program, args, { cwd: options.cwd, env: options.env ?? process.env, shell: false, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
        } catch (err) {
            finish({ spawnError: err as NodeJS.ErrnoException });
            return;
        }
        options.registry?.add(handle);
        child.stdout?.on('data', (chunk: Buffer) => {
            if (stdout.length < MAX_STDOUT) stdout += chunk.toString('utf8');
        });
        child.stdout?.on('data', feed('out'));
        child.stderr?.on('data', feed('err'));
        child.on('error', (err) => finish({ spawnError: err as NodeJS.ErrnoException }));
        child.on('close', (code) => finish({ exitCode: code }));
    });
}

/** The program name of a compose command (`docker-compose` behaves differently from `docker compose`). */
export const isLegacyCompose = (argv: string[]): boolean => /^docker-compose(\.exe)?$/i.test(basename(argv[0] ?? ''));
