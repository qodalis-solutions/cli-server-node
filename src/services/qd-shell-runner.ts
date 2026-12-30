import { spawn, type ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { StringDecoder } from 'string_decoder';
import { getQdCaller, getQdToolOrigin, runAsQdCaller, runWithQdToolOrigin, type QdCaller, type QdToolOrigin } from '@qodalis/server-abstractions';
import { authHasPermission, QdServerPermissions, type QdServerAuthContext } from '../auth/qd-server-auth';
import { hasServerAccess } from '../auth/server-access';
import { createLogger } from '../utils/logger';
import { SHELL_DEFAULTS, buildShellEnv } from './qd-shell-options';
import { findMarkedProcesses, killProcessTreeNow, newShellId, SHELL_ID_ENV, terminateProcessTree } from './process-tree';
import type { QdShellSessionManager } from './qd-shell-session-manager';

const logger = createLogger('ShellRunner');

/** What the runner returns and keeps of one command's output: the first and the last part, 256 KiB at most. */
export const SHELL_OUTPUT_LIMIT = 256 * 1024;
/** Longest the omission marker can be; kept out of the budget so the whole output stays within {@link SHELL_OUTPUT_LIMIT}. */
const MARKER_RESERVE = 128;
const PART_LIMIT = (SHELL_OUTPUT_LIMIT - MARKER_RESERVE) / 2;
/** A command run without `timeoutMs` ends after this long. */
export const SHELL_DEFAULT_TIMEOUT_MS = 60_000;
/** A background command ends after this long when the shell has no `maxDurationMs`. */
export const SHELL_BACKGROUND_DEFAULT_MS = 60 * 60 * 1000;
/** A finished background command can be read this long after it ended. */
export const SHELL_FINISHED_KEEP_MS = 10 * 60 * 1000;
/** At most this many finished background commands are kept; the oldest go first. */
export const SHELL_FINISHED_KEEP_COUNT = 50;
/** After the shell exits, wait this long for the pipes to close (a child it left running may hold them). */
const PIPE_CLOSE_WAIT_MS = 200;

export type QdShellRunErrorCode = 'unavailable' | 'permission_denied' | 'too_many_sessions' | 'invalid_cwd' | 'not_found' | 'spawn_failed';

/** A refused or failed shell request; `code` is stable, `message` says why. */
export class QdShellRunError extends Error {
    constructor(
        readonly code: QdShellRunErrorCode,
        message: string,
    ) {
        super(message);
        this.name = 'QdShellRunError';
    }
}

export interface ShellRunRequest {
    command: string;
    /** Relative to the shell's working directory; must be an existing directory. */
    cwd?: string;
    /** Default 60 s, capped by the shell's `maxDurationMs`. */
    timeoutMs?: number;
}

export interface ShellRunResult {
    /** Null when the command was killed (timeout, abort, shutdown) or did not start. */
    exitCode: number | null;
    /** stdout and stderr in the order they arrived: UTF-8, no control characters, at most 256 KiB (the first and last parts). */
    output: string;
    truncated: boolean;
    timedOut: boolean;
}

/** An audit entry the runner writes (`shell.run`, `shell.start`, `shell.stop`); it never carries output. */
export interface ShellRunAuditEntry {
    event: 'shell.run' | 'shell.start' | 'shell.stop';
    username: string;
    userId: string;
    details: string;
    metadata: Record<string, unknown>;
}
export type ShellRunAudit = (entry: ShellRunAuditEntry) => void;

export interface QdShellRunnerDeps {
    manager: QdShellSessionManager;
    /** Writes an audit entry; it is called inside the caller's context, so the sink can mark a tool call's origin. */
    audit?: ShellRunAudit;
}

// ------------------------------------------------------------------ output

/** Text that is safe in JSON, a database and a prompt: ANSI sequences gone, other control characters replaced. */
function sanitize(text: string): string {
    // eslint-disable-next-line no-control-regex
    return text.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '\uFFFD');
}

/** Drops an incomplete UTF-8 character at the end of `buf`. */
function trimIncompleteEnd(buf: Buffer): Buffer {
    for (let back = 1; back <= 3 && back <= buf.length; back++) {
        const byte = buf[buf.length - back];
        if ((byte & 0xc0) === 0x80) continue; // continuation byte: look further back
        const need = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc0 ? 2 : 1;
        return need > back ? buf.subarray(0, buf.length - back) : buf;
    }
    return buf;
}

/** Drops continuation bytes at the start of `buf` (the rest of a character cut off before it). */
function trimLeadingContinuation(buf: Buffer): Buffer {
    let i = 0;
    while (i < buf.length && i < 3 && (buf[i] & 0xc0) === 0x80) i++;
    return buf.subarray(i);
}

/**
 * The output of one command: the first and the last {@link PART_LIMIT} bytes of the sanitized stream, the middle dropped.
 * Offsets count bytes of the sanitized stream, so a reader can ask for what is new since the last `next`.
 */
class OutputRing {
    private readonly head = Buffer.alloc(PART_LIMIT);
    private headLength = 0;
    private tail: Buffer[] = [];
    private tailLength = 0;
    private total = 0;
    private readonly decoders = [new StringDecoder('utf8'), new StringDecoder('utf8')];

    /** `source` 0 is stdout, 1 stderr: each has its own decoder, so a character split across two chunks is kept whole. */
    write(chunk: Buffer, source: 0 | 1): void {
        const text = sanitize(this.decoders[source].write(chunk));
        if (text) this.push(Buffer.from(text, 'utf8'));
    }

    /** Flushes what the decoders hold back (an incomplete character at the end of a stream). */
    end(): void {
        for (const decoder of this.decoders) {
            const text = sanitize(decoder.end());
            if (text) this.push(Buffer.from(text, 'utf8'));
        }
    }

    get length(): number {
        return this.total;
    }

    get omitted(): number {
        return this.total - this.headLength - this.tailLength;
    }

    private push(buf: Buffer): void {
        this.total += buf.length;
        let rest = buf;
        if (this.headLength < PART_LIMIT) {
            const n = Math.min(PART_LIMIT - this.headLength, rest.length);
            rest.copy(this.head, this.headLength, 0, n);
            this.headLength += n;
            rest = rest.subarray(n);
        }
        if (rest.length) {
            this.tail.push(rest);
            this.tailLength += rest.length;
            if (this.tailLength > PART_LIMIT * 2) this.compact();
        }
    }

    private compact(): void {
        if (this.tailLength <= PART_LIMIT) return;
        const all = Buffer.concat(this.tail, this.tailLength);
        const kept = all.subarray(all.length - PART_LIMIT);
        this.tail = [kept];
        this.tailLength = kept.length;
    }

    /** The text from byte offset `after` of the stream on, and the offset to ask for next time. */
    read(after = 0): { output: string; next: number; truncated: boolean } {
        this.compact();
        const start = Number.isFinite(after) && after > 0 ? Math.floor(after) : 0;
        const tailBuf = Buffer.concat(this.tail, this.tailLength);
        const tailStart = this.total - tailBuf.length;
        const parts: string[] = [];
        const gapped = this.omitted > 0;
        if (start < this.headLength) {
            let slice: Buffer = this.head.subarray(start, this.headLength);
            if (start > 0) slice = trimLeadingContinuation(slice);
            if (gapped) slice = trimIncompleteEnd(slice);
            parts.push(slice.toString('utf8'));
        }
        if (gapped && start < tailStart) {
            parts.push(`\n[... ${tailStart - Math.max(start, this.headLength)} bytes omitted ...]\n`);
        }
        if (start < this.total && tailBuf.length) {
            let slice: Buffer = tailBuf.subarray(Math.max(0, start - tailStart));
            if (start > tailStart || gapped) slice = trimLeadingContinuation(slice);
            parts.push(slice.toString('utf8'));
        }
        return { output: parts.join(''), next: this.total, truncated: gapped };
    }
}

// -------------------------------------------------------------------- jobs

interface ShellJob {
    id: string;
    ownerKey: string;
    ownerCaller: QdCaller;
    /** The caller of the tool call that started it (with its origin), for the audit entries written later. */
    ambient?: QdCaller;
    /** The origin of that tool call when it ran with no caller (an open server). */
    ambientOrigin?: QdToolOrigin;
    command: string;
    cwd: string;
    background: boolean;
    startedAt: number;
    ring: OutputRing;
    child?: ChildProcess;
    shellId: string;
    running: boolean;
    exitCode: number | null;
    timedOut: boolean;
    /** Ended by `stop`, the abort signal or the shutdown (not by itself or by its timeout). */
    killed: boolean;
    finishedAt?: number;
    done: Promise<void>;
    timers: NodeJS.Timeout[];
    kill(): void;
}

/**
 * Runs one shell command without a terminal (no PTY): `spawn` of the configured shell with `-c`, the minimal environment of the shell
 * options, stdout and stderr in one ring, the whole process tree killed on timeout, abort, stop or shutdown. It takes a caller, not a
 * request, so it exists only in the shell's `users` mode (the caller needs `shell:execute`) and `anonymous` mode. A running command
 * counts against `maxSessionsPerUser` and `maxSessions` together with the interactive sessions.
 */
export class QdShellRunner {
    private readonly manager: QdShellSessionManager;
    private readonly audit?: ShellRunAudit;
    private readonly jobs = new Map<string, ShellJob>();
    private nextId = 1;

    constructor(deps: QdShellRunnerDeps) {
        this.manager = deps.manager;
        this.audit = deps.audit;
        // The server stops (or restarts): nothing the runner started outlives it
        this.manager.onDispose(() => this.killAll());
        // A terminal that opens counts the running commands too
        this.manager.setUsage((limitKey) => {
            let forKey = 0;
            let total = 0;
            for (const job of this.jobs.values()) {
                if (!job.running) continue;
                total++;
                if (this.manager.authMode === 'users' && limitKey === job.ownerKey) forKey++;
            }
            return { forKey, total };
        });
    }

    /**
     * True when the shell is enabled and decides by the caller alone: `users` mode (and no `token` or `authorize` check on top, which
     * need a request) or `anonymous` mode. Never in `token`, `custom` and `locked` mode.
     */
    available(): boolean {
        if (!this.manager.enabled) return false;
        const mode = this.manager.authMode;
        if (mode !== 'users' && mode !== 'anonymous') return false;
        const options = this.manager.options;
        return !options.token && !options.authorize;
    }

    /** Runs a command to its end (or to the timeout, the abort, the shutdown) and returns what it printed. */
    async run(request: ShellRunRequest, caller: QdCaller, signal?: AbortSignal): Promise<ShellRunResult> {
        if (signal?.aborted) {
            this.assertAllowed(caller);
            return { exitCode: null, output: '', truncated: false, timedOut: false };
        }
        const job = this.launch(request, caller, false);
        const abort = () => {
            job.killed = true;
            job.kill();
        };
        signal?.addEventListener('abort', abort, { once: true });
        try {
            await job.done;
        } finally {
            signal?.removeEventListener('abort', abort);
        }
        this.jobs.delete(job.id);
        const { output, truncated } = job.ring.read(0);
        return { exitCode: job.exitCode, output, truncated, timedOut: job.timedOut };
    }

    /** Starts a command in the background; it ends by itself, at `maxDurationMs` (default an hour), by `stop` or at shutdown. */
    async start(request: ShellRunRequest, caller: QdCaller): Promise<{ id: string }> {
        const job = this.launch(request, caller, true);
        return { id: job.id };
    }

    /** The output since byte offset `after` (default 0) of a background command, the offset to continue from, and its state. */
    read(id: string, caller: QdCaller, options: { after?: number } = {}): { output: string; next: number; running: boolean; exitCode: number | null } {
        const job = this.owned(id, caller);
        const { output, next } = job.ring.read(options.after ?? 0);
        return { output, next, running: job.running, exitCode: job.exitCode };
    }

    /** Kills a background command (its whole process tree) and waits until it has ended. */
    async stop(id: string, caller: QdCaller): Promise<void> {
        const job = this.owned(id, caller);
        if (!job.running) return;
        this.write('shell.stop', job, { id: job.id, command: job.command, cwd: job.cwd });
        job.killed = true;
        job.kill();
        await job.done;
    }

    /**
     * Kills the running background commands that tool calls with this origin started (the assistant's conversation whose identity ended); the number of
     * commands stopped. A plain end of a turn does not call it: the person may still read them.
     */
    async stopStartedBy(origin: QdToolOrigin): Promise<number> {
        const jobs = [...this.jobs.values()].filter((j) => j.running && j.background && (j.ambient?.origin ?? j.ambientOrigin)?.kind === origin.kind && (j.ambient?.origin ?? j.ambientOrigin)?.id === origin.id);
        for (const job of jobs) {
            this.write('shell.stop', job, { id: job.id, command: job.command, cwd: job.cwd });
            job.killed = true;
            job.kill();
        }
        await Promise.all(jobs.map((j) => j.done));
        return jobs.length;
    }

    /** How many finished background commands are still readable. */
    finishedCount(): number {
        let n = 0;
        for (const job of this.jobs.values()) if (!job.running) n++;
        return n;
    }

    // ----------------------------------------------------------------- checks

    private ownerKeyOf(caller: QdCaller): string {
        return this.manager.authMode === 'users' ? `user:${caller.userId}` : 'anonymous';
    }

    /** Throws unless the shell can run commands for this caller. */
    private assertAllowed(caller: QdCaller): void {
        if (!this.available()) throw new QdShellRunError('unavailable', 'The shell is not available to tools on this server');
        if (this.manager.authMode !== 'users') return;
        const auth = this.manager.auth;
        const ctx = caller as unknown as QdServerAuthContext;
        if (!auth || !hasServerAccess(auth, ctx) || !authHasPermission(auth, ctx, QdServerPermissions.ShellExecute)) {
            throw new QdShellRunError('permission_denied', `Permission denied: ${QdServerPermissions.ShellExecute} is required`);
        }
    }

    private assertRoom(caller: QdCaller, ownerKey: string): void {
        const options = this.manager.options;
        const perUser = options.maxSessionsPerUser ?? SHELL_DEFAULTS.maxSessionsPerUser;
        const total = options.maxSessions ?? SHELL_DEFAULTS.maxSessions;
        let running = 0;
        let mine = 0;
        for (const job of this.jobs.values()) {
            if (!job.running) continue;
            running++;
            if (job.ownerKey === ownerKey) mine++;
        }
        const sessions = this.manager.getSessions();
        if (this.manager.authMode === 'users') mine += sessions.filter((s) => s.userId === caller.userId).length;
        if (mine >= perUser || running + sessions.length >= total) {
            throw new QdShellRunError('too_many_sessions', 'Too many shell sessions are running');
        }
    }

    private resolveCwd(requested: string | undefined): string {
        const base = this.manager.options.cwd ?? os.homedir();
        const cwd = requested ? path.resolve(base, requested) : base;
        let isDirectory = false;
        try {
            isDirectory = fs.statSync(cwd).isDirectory();
        } catch {
            // missing or not readable
        }
        if (!isDirectory) throw new QdShellRunError('invalid_cwd', `The working directory does not exist: ${cwd}`);
        return cwd;
    }

    /** The job of this id when the caller owns it; one that is not theirs answers like one that does not exist. */
    private owned(id: string, caller: QdCaller): ShellJob {
        this.assertAllowed(caller);
        const job = this.jobs.get(id);
        if (!job || !job.background || job.ownerKey !== this.ownerKeyOf(caller)) throw new QdShellRunError('not_found', `No such background command: ${id}`);
        return job;
    }

    // ----------------------------------------------------------------- launch

    private launch(request: ShellRunRequest, caller: QdCaller, background: boolean): ShellJob {
        this.assertAllowed(caller);
        const command = typeof request.command === 'string' ? request.command : '';
        if (!command.trim()) throw new QdShellRunError('spawn_failed', 'The command is empty');
        const ownerKey = this.ownerKeyOf(caller);
        this.assertRoom(caller, ownerKey);
        const cwd = this.resolveCwd(request.cwd);

        const options = this.manager.options;
        const { shell, args } = this.manager.getShellInfo(command);
        const shellId = newShellId();
        const env = { ...buildShellEnv(options.env, { shell, cols: 80, rows: 24 }), [SHELL_ID_ENV]: shellId };
        const maxDuration = options.maxDurationMs && options.maxDurationMs > 0 ? options.maxDurationMs : undefined;
        const limitMs = background
            ? (maxDuration ?? SHELL_BACKGROUND_DEFAULT_MS)
            : Math.min(request.timeoutMs && request.timeoutMs > 0 ? request.timeoutMs : SHELL_DEFAULT_TIMEOUT_MS, maxDuration ?? Infinity);

        const job: ShellJob = {
            id: `cmd-${this.nextId++}`,
            ownerKey,
            ownerCaller: caller,
            ambient: getQdCaller(),
            ambientOrigin: getQdToolOrigin(),
            command,
            cwd,
            background,
            startedAt: Date.now(),
            ring: new OutputRing(),
            shellId,
            running: true,
            exitCode: null,
            timedOut: false,
            killed: false,
            done: Promise.resolve(),
            timers: [],
            kill: () => undefined,
        };

        let child: ChildProcess;
        try {
            child = spawn(shell, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], detached: os.platform() !== 'win32', windowsHide: true });
        } catch (err: any) {
            logger.error('Shell command spawn failed: %s', err?.message ?? err);
            throw new QdShellRunError('spawn_failed', 'Failed to start the shell');
        }
        job.child = child;
        job.kill = () => {
            if (!job.running || child.pid === undefined) return;
            if (os.platform() === 'win32') {
                try {
                    child.kill();
                } catch {
                    // already gone
                }
            } else {
                terminateProcessTree(child.pid, undefined, shellId);
            }
        };
        this.jobs.set(job.id, job);
        if (background) this.write('shell.start', job, { id: job.id, command, cwd });

        job.done = new Promise<void>((resolve) => {
            let finished = false;
            let exited = false;
            let closed = false;
            const finish = () => {
                if (finished) return;
                finished = true;
                for (const t of job.timers) clearTimeout(t);
                job.timers = [];
                job.ring.end();
                // Whatever the shell left behind (a background job of its own, a daemon) dies with it: pipes still open mean something lives
                if (child.pid !== undefined && os.platform() !== 'win32') {
                    try {
                        if (!closed || findMarkedProcesses(shellId).length > 0) terminateProcessTree(child.pid, undefined, shellId);
                    } catch {
                        // best effort
                    }
                }
                child.stdout?.destroy();
                child.stderr?.destroy();
                job.running = false;
                job.finishedAt = Date.now();
                this.write('shell.run', job, {
                    command,
                    cwd,
                    exitCode: job.exitCode,
                    timedOut: job.timedOut,
                    background,
                    ...(job.killed ? { killed: true } : {}),
                    durationMs: job.finishedAt - job.startedAt,
                });
                if (background) this.retire(job);
                resolve();
            };
            child.stdout?.on('data', (chunk: Buffer) => job.ring.write(chunk, 0));
            child.stderr?.on('data', (chunk: Buffer) => job.ring.write(chunk, 1));
            child.once('error', (err) => {
                logger.error('Shell command failed: %s', err?.message ?? err);
                job.ring.write(Buffer.from('failed to start the shell\n'), 1);
                exited = true;
                finish();
            });
            child.once('exit', (code) => {
                exited = true;
                job.exitCode = code;
                const wait = setTimeout(finish, PIPE_CLOSE_WAIT_MS);
                wait.unref?.();
                job.timers.push(wait);
            });
            child.once('close', () => {
                closed = true;
                if (exited) finish();
            });
            const limit = setTimeout(() => {
                job.timedOut = true;
                job.kill();
            }, Math.min(limitMs, 2 ** 31 - 1));
            limit.unref?.();
            job.timers.push(limit);
        });
        return job;
    }

    /** Keeps a finished background command readable for a while, and no more than a fixed number of them. */
    private retire(job: ShellJob): void {
        const timer = setTimeout(() => this.jobs.delete(job.id), SHELL_FINISHED_KEEP_MS);
        timer.unref?.();
        const finished = [...this.jobs.values()].filter((j) => !j.running && j.background).sort((a, b) => (a.finishedAt ?? 0) - (b.finishedAt ?? 0));
        for (const old of finished.slice(0, Math.max(0, finished.length - SHELL_FINISHED_KEEP_COUNT))) this.jobs.delete(old.id);
    }

    private killAll(): void {
        for (const job of this.jobs.values()) {
            if (!job.running) continue;
            job.killed = true;
            // The server is going away, maybe before a delayed SIGKILL could run: no grace period
            if (job.child?.pid !== undefined && os.platform() !== 'win32') killProcessTreeNow(job.child.pid, job.shellId);
            else job.kill();
        }
    }

    /** Writes an audit entry as the caller of the command, so a tool call's origin is stamped on it even from a later event. */
    private write(event: ShellRunAuditEntry['event'], job: ShellJob, metadata: Record<string, unknown>): void {
        if (!this.audit) return;
        const caller = job.ownerCaller;
        const entry: ShellRunAuditEntry = {
            event,
            username: caller.userName,
            userId: caller.userId,
            details: job.command.length > 200 ? `${job.command.slice(0, 200)}…` : job.command,
            metadata,
        };
        try {
            // Inside the tool call that started the command (its origin), also when the entry is written later by an event
            if (job.ambient) runAsQdCaller(job.ambient, () => this.audit!(entry));
            else if (job.ambientOrigin) runWithQdToolOrigin(job.ambientOrigin, () => this.audit!(entry));
            else this.audit(entry);
        } catch (err: any) {
            logger.error('Shell audit failed: %s', err?.message ?? err);
        }
    }
}
