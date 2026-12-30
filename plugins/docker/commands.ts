/**
 * The `docker` terminal commands, output v2 (typed tables with status tones, key-value panels, progress; errors are one
 * `Error: <text>` line, exit 1). They call the same service as the routes, so hide, protect and read-only hold for
 * them too. The exact output of each is in `docs/output-v2-commands.md`.
 */
import {
    CliCommandParameterDescriptor,
    CliCommandProcessor,
    CliModule,
    CliPromptUnavailableError,
    QdSessionUnavailableError,
    col,
    getPositionals,
    splitShellWords,
    quoteShellWord,
    getQdCaller,
    hasQdPermission,
    type CliOutputTone,
    type CliProcessCommand,
    type ICliCommandProcessor,
    type ICliModule,
    type ICliOutput,
} from '@qodalis/server-abstractions';
import { DockerError } from './engine';
import { DockerPermissions } from './controller';
import { EXEC_SOCKET_PATH } from './exec-socket';
import { dockerInstalledPlugin } from './package-info';
import { CONTAINER_ACTIONS, type ContainerAction, type DockerCaller, type DockerService } from './service';
import type { DockerContainer, DockerOperation } from './shapes';
import { parseOptions, RUN_OPTION_NAMES, wordsAfterVerb } from './run-options';
import { normalizeRegistryServer } from './registries';

// ---------------------------------------------------------------------------------------------------------------
// Parameters, tones and small helpers
// ---------------------------------------------------------------------------------------------------------------

const hostParam = new CliCommandParameterDescriptor('host', 'The Docker host (default: local)', false, 'string');
const jsonParam = new CliCommandParameterDescriptor('json', 'Print the result as JSON', false, 'boolean');
const yesParam = new CliCommandParameterDescriptor('yes', 'Do not ask for confirmation', false, 'boolean', ['y']);
const forceParam = (text: string) => new CliCommandParameterDescriptor('force', text, false, 'boolean');

export const CONTAINER_STATE_TONES: Record<string, CliOutputTone> = { running: 'success', paused: 'warning', restarting: 'warning', removing: 'warning', created: 'muted', exited: 'muted', dead: 'error' };
export const HEALTH_TONES: Record<string, CliOutputTone> = { healthy: 'success', unhealthy: 'error', starting: 'warning' };
export const STACK_STATE_TONES: Record<string, CliOutputTone> = { running: 'success', partial: 'warning', stopped: 'muted', down: 'muted' };
export const HOST_STATE_TONES: Record<string, CliOutputTone> = { reachable: 'success', unreachable: 'error' };

const hostOf = (command: CliProcessCommand): string | undefined => {
    const h = command.args?.host;
    return typeof h === 'string' && h ? h : undefined;
};
const flag = (command: CliProcessCommand, name: string, alias?: string): boolean => {
    for (const key of [name, alias]) {
        if (!key) continue;
        const v = command.args?.[key];
        if (v === true || v === 'true') return true;
    }
    return false;
};
const callerOf = (): DockerCaller => {
    const caller = getQdCaller();
    const name = caller?.userName;
    return { ...(name ? { name } : {}), signedIn: !!caller, admin: caller ? hasQdPermission((caller as { permissions?: string[] }).permissions, 'docker:admin') : true };
};

/** `Error: <message>` (error style); exit code 1. */
function fail(out: ICliOutput, err: unknown): number {
    const text = err instanceof Error ? err.message : String(err);
    out.error(text.startsWith('Error: ') ? text : `Error: ${text}`);
    return 1;
}

/** Runs a command body, turning any error into the `Error:` line. */
async function guarded(out: ICliOutput, body: () => Promise<number | void>): Promise<number> {
    try {
        return (await body()) ?? 0;
    } catch (err) {
        // the framework writes the one error of a prompt or a session nobody can answer
        if (err instanceof CliPromptUnavailableError || err instanceof QdSessionUnavailableError) throw err;
        return fail(out, err);
    }
}

const printJson = (out: ICliOutput, payload: unknown): number => {
    out.text(JSON.stringify(payload, null, 2));
    return 0;
};

/** 1536 -> `1.5 KB`. */
export function formatBytes(bytes: number): string {
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let value = bytes;
    let unit = 0;
    while (value >= 1024 && unit < units.length - 1) {
        value /= 1024;
        unit++;
    }
    return `${unit === 0 ? value : value.toFixed(value < 10 ? 1 : 0)} ${units[unit]}`;
}

/** `8080->80/tcp, 5432/tcp`: the ports of a container, the IPv4 and IPv6 binding of one port shown once. */
export function portsText(c: Pick<DockerContainer, 'ports'>): string {
    const seen = new Set<string>();
    for (const p of c.ports) seen.add(p.public ? `${p.public}->${p.private}/${p.type}` : `${p.private}/${p.type}`);
    return Array.from(seen).join(', ');
}

/** `30s`, `10m`, `2h`, `1d` -> seconds; undefined when it is not a duration. */
function durationSeconds(text: string): number | undefined {
    const m = /^(\d+)([smhd])$/.exec(text.trim());
    if (!m) return undefined;
    return Number(m[1]) * { s: 1, m: 60, h: 3600, d: 86400 }[m[2] as 's' | 'm' | 'h' | 'd'];
}

/** `--since`: a duration (`10m`) before now or an ISO time; an `Error:` text when invalid. */
function sinceOf(command: CliProcessCommand, now: Date): { iso?: string; seconds?: number } | string {
    const raw = command.args?.since;
    if (raw === undefined || raw === null) return {};
    const text = String(raw);
    if (raw === true || !text) return 'Error: --since needs a value';
    const seconds = durationSeconds(text);
    if (seconds !== undefined) return { seconds, iso: new Date(now.getTime() - seconds * 1000).toISOString() };
    if (isNaN(Date.parse(text))) return 'Error: --since must be a duration (30s, 10m, 2h, 1d) or an ISO 8601 time';
    return { iso: new Date(text).toISOString(), seconds: Math.max(1, Math.round((now.getTime() - Date.parse(text)) / 1000)) };
}

function wholeArg(command: CliProcessCommand, name: string, min: number, max: number): number | undefined | string {
    const raw = command.args?.[name];
    if (raw === undefined || raw === null || raw === true) return undefined;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < min || n > max) return `Error: --${name} must be a whole number from ${min} to ${max}`;
    return n;
}

const names = (items: string[]) => items.join(', ');

/** Asks `question` (flag `yes`, `-y`); false when declined. */
async function confirmed(command: CliProcessCommand, out: ICliOutput, question: string): Promise<boolean> {
    if (flag(command, 'y')) return true;
    return out.confirm(question, { flag: 'yes' });
}

/** The container table of `docker ps` and `docker stacks show`. */
function writeContainers(out: ICliOutput, containers: DockerContainer[], withStack: boolean): void {
    const columns = [col.text('Name'), col.text('Image'), col.status('State', CONTAINER_STATE_TONES), col.text('Status'), col.status('Health', HEALTH_TONES), col.text('Ports')];
    if (withStack) columns.push(col.text('Stack'));
    out.table(
        containers.map((c) => [c.name, c.image, c.state, c.status, c.health ?? '', portsText(c), ...(withStack ? [c.stack ?? ''] : [])]),
        columns,
        { rowCommand: containers.map((c) => `docker inspect ${c.name}`) },
    );
}

/** Follows an operation (pull): one progress block whose label shows the bytes; the final label says the result. */
async function followOperation(service: DockerService, start: DockerOperation, out: ICliOutput, running: string, done: string, failed: string): Promise<number> {
    const progress = out.progress(running);
    let last = '';
    const tickMs = service.progressTickMs;
    const tick = tickMs > 0 ? setInterval(() => {
        try {
            const op = service.operation(start.id, callerOf()).operation;
            const label = op.progress && (op.kind === 'pull' || op.kind.startsWith('container-')) ? `${running}: ${formatBytes(op.progress.current)} / ${formatBytes(op.progress.total)}` : op.message ? `${running}: ${op.message}` : running;
            if (label !== last) {
                last = label;
                progress.update(0, label);
            }
        } catch {
            // the operation is gone
        }
    }, tickMs) : undefined;
    const final = await service.waitOperation(start.id);
    if (tick) clearInterval(tick);
    if (final.state === 'failed') {
        progress.fail(failed);
        out.error(`Error: ${final.error}`);
        return 1;
    }
    progress.done(done);
    return 0;
}

// ---------------------------------------------------------------------------------------------------------------
// Base for the processors
// ---------------------------------------------------------------------------------------------------------------

abstract class DockerProcessor extends CliCommandProcessor {
    constructor(protected readonly service: DockerService) {
        super();
    }
    parameters = [hostParam];

    /** {@link guarded}, after the sign-in rule (the Docker plugin needs a protected server unless `allowUnprotected` is on). */
    protected guarded(out: ICliOutput, body: () => Promise<number | void>): Promise<number> {
        return guarded(out, async () => {
            this.service.assertCaller(callerOf());
            return body();
        });
    }
}

/** `docker <group>` run alone: a heading and the sub-commands. */
function writeSubCommands(out: ICliOutput, path: string, description: string, processors: ICliCommandProcessor[]): void {
    out.heading(description, { icon: 'server' });
    out.table(
        processors.map((p) => [p.command, p.description ?? '']),
        [col.code('Command'), col.text('Description')],
        { rowCommand: processors.map((p) => (p.valueRequired ? null : `${path} ${p.command}`)) },
    );
}

// ---------------------------------------------------------------------------------------------------------------
// hosts, ps, inspect, logs, stats
// ---------------------------------------------------------------------------------------------------------------

function writeHosts(out: ICliOutput, hosts: Awaited<ReturnType<DockerService['hosts']>>['hosts']): void {
    out.table(
        hosts.map((h) => [h.name, h.endpoint, h.reachable ? 'reachable' : 'unreachable', h.version ?? '', h.containers ?? null]),
        [col.text('Name'), col.text('Endpoint'), col.status('State', HOST_STATE_TONES), col.text('Version'), col.number('Containers')],
    );
    for (const h of hosts.filter((x) => !x.reachable && x.error)) out.warning(`${h.name}: ${h.error}`);
}

class HostsProcessor extends DockerProcessor {
    command = 'hosts';
    readOnly = true;
    description = 'Lists the Docker hosts and whether they answer';
    parameters = [jsonParam];
    /** Output v2: a table Name, Endpoint, State (status), Version, Containers (number); a warning line per unreachable host. `--json`: the route's answer. */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return this.guarded(out, async () => {
            const result = await this.service.hosts();
            if (flag(command, 'json')) return printJson(out, result);
            writeHosts(out, result.hosts);
        });
    }
}

class PsProcessor extends DockerProcessor {
    command = 'ps';
    readOnly = true;
    description = 'Lists containers (the running ones; --all for every one)';
    aliases = ['ls'];
    parameters = [hostParam, new CliCommandParameterDescriptor('all', 'Include stopped containers', false, 'boolean', ['a']), new CliCommandParameterDescriptor('stack', 'Only this compose stack', false, 'string'), jsonParam];
    examples = [{ command: 'docker ps --all --stack shop', description: 'Every container of the stack shop' }];
    /** Output v2: a table Name, Image, State (status), Status, Health (status), Ports, Stack; a row opens `docker inspect <name>`. */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return this.guarded(out, async () => {
            const stack = typeof command.args?.stack === 'string' ? command.args.stack : undefined;
            const result = await this.service.listContainers(hostOf(command), { all: flag(command, 'all', 'a'), stack });
            if (flag(command, 'json')) return printJson(out, result);
            if (result.containers.length === 0) {
                out.info('No containers.');
                return;
            }
            writeContainers(out, result.containers, true);
        });
    }
}

class InspectProcessor extends DockerProcessor {
    command = 'inspect';
    readOnly = true;
    description = 'Shows a container in detail';
    acceptsValue = true;
    valueRequired = true;
    parameters = [hostParam, jsonParam];
    /** Output v2: panels Container (key-value), Ports (table), Mounts (table), Networks (table), Environment (key-value). */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return this.guarded(out, async () => {
            const [ref] = getPositionals(command);
            if (!ref) return fail(out, 'name a container: docker inspect <container>');
            const result = await this.service.getContainer(hostOf(command), ref);
            if (flag(command, 'json')) return printJson(out, result);
            const c = result.container;
            out.panel('Container', (p) =>
                p.keyValue([
                    { key: 'Name', value: c.name },
                    { key: 'ID', value: c.shortId },
                    { key: 'Image', value: c.image },
                    { key: 'State', value: { value: c.state, type: 'status', tones: CONTAINER_STATE_TONES } },
                    { key: 'Status', value: c.status },
                    { key: 'Health', value: { value: c.health ?? '', type: 'status', tones: HEALTH_TONES } },
                    { key: 'Created', value: { value: c.createdAt, type: 'datetime' } },
                    { key: 'Started', value: { value: c.startedAt, type: 'datetime' } },
                    { key: 'Finished', value: { value: c.finishedAt, type: 'datetime' } },
                    { key: 'Exit code', value: c.exitCode, type: 'number' },
                    { key: 'Restart policy', value: c.restartPolicy },
                    { key: 'Restarts', value: c.restartCount, type: 'number' },
                    { key: 'Command', value: c.command.join(' ') },
                    { key: 'Stack', value: c.stack ?? '' },
                    { key: 'Service', value: c.service ?? '' },
                    { key: 'Platform', value: c.platform },
                    { key: 'Protected', value: { value: c.protected, type: 'bool' } },
                ] as any),
            );
            out.panel('Ports', (p) => {
                if (c.ports.length === 0) p.info('No ports.');
                else p.table(c.ports.map((x) => [x.ip ?? '', x.public ?? null, x.private, x.type]), [col.text('IP'), col.number('Public'), col.number('Private'), col.text('Type')]);
            });
            out.panel('Mounts', (p) => {
                if (c.mounts.length === 0) p.info('No mounts.');
                else p.table(c.mounts.map((m) => [m.type, m.source, m.destination, m.rw]), [col.text('Type'), col.text('Source'), col.text('Destination'), col.bool('Writable')]);
            });
            out.panel('Networks', (p) => {
                if (c.networks.length === 0) p.info('No networks.');
                else p.table(c.networks.map((n) => [n.name, n.ip, n.gateway, n.mac]), [col.text('Name'), col.text('IP'), col.text('Gateway'), col.text('MAC')]);
            });
            out.panel('Environment', (p) => {
                if (c.env.length === 0) p.info('No environment.');
                else p.keyValue(c.env.map((e) => ({ key: e.includes('=') ? e.slice(0, e.indexOf('=')) : e, value: e.includes('=') ? e.slice(e.indexOf('=') + 1) : '' })));
            });
        });
    }
}

class LogsProcessor extends DockerProcessor {
    command = 'logs';
    readOnly = true;
    description = 'Shows the log of a container';
    acceptsValue = true;
    valueRequired = true;
    parameters = [
        hostParam,
        new CliCommandParameterDescriptor('tail', 'How many lines (1-2000, default 100)', false, 'number', ['n'], 100),
        new CliCommandParameterDescriptor('since', 'Only lines after this: 10m, 2h, 1d or an ISO 8601 time', false, 'string'),
        new CliCommandParameterDescriptor('timestamps', 'Show the time of each line', false, 'boolean', ['t']),
        new CliCommandParameterDescriptor('follow', 'Keep streaming new lines until stopped', false, 'boolean', ['f']),
        jsonParam,
    ];
    examples = [{ command: 'docker logs web --tail 50 --since 10m', description: 'The last 50 lines of the last ten minutes' }];

    /**
     * Output v2: the lines grouped by stream (consecutive lines of one stream are one text block; stderr blocks are
     * warning-toned); with `--timestamps` each line starts with its time. `--follow` streams new lines until aborted
     * (streaming terminals only).
     */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput, signal?: AbortSignal): Promise<number> {
        return this.guarded(out, async () => {
            const [ref] = getPositionals(command);
            if (!ref) return fail(out, 'name a container: docker logs <container>');
            const tail = wholeArg(command, 'tail', 1, 2000) ?? wholeArg(command, 'n', 1, 2000);
            if (typeof tail === 'string') return fail(out, tail);
            const since = sinceOf(command, this.service.clock);
            if (typeof since === 'string') return fail(out, since);
            const timestamps = flag(command, 'timestamps', 't');
            const write = (lines: Array<{ stream: string; time?: string; text: string }>) => {
                let group: string[] = [];
                let stream = '';
                const flush = () => {
                    if (group.length) out.text(group.join('\n'), stream === 'stderr' ? 'warning' : undefined);
                    group = [];
                };
                for (const l of lines) {
                    if (l.stream !== stream) flush();
                    stream = l.stream;
                    group.push(timestamps && l.time ? `${l.time} ${l.text}` : l.text);
                }
                flush();
            };
            if (flag(command, 'follow', 'f')) {
                if (!command.interactive) return fail(out, '--follow needs a streaming terminal');
                const controller = new AbortController();
                signal?.addEventListener('abort', () => controller.abort(), { once: true });
                await this.service.followLogs(hostOf(command), ref, { tail, since: since.iso, timestamps: true, signal: controller.signal }, write).catch((err) => {
                    if (!controller.signal.aborted) throw err;
                });
                return;
            }
            const result = await this.service.logs(hostOf(command), ref, { tail, since: since.iso, timestamps: true });
            if (flag(command, 'json')) return printJson(out, result);
            if (result.lines.length === 0) {
                out.info('No log lines.');
                return;
            }
            write(result.lines);
        });
    }
}

class StatsProcessor extends DockerProcessor {
    command = 'stats';
    readOnly = true;
    description = 'Shows CPU, memory, network and block I/O of the running containers';
    acceptsValue = true;
    parameters = [hostParam, new CliCommandParameterDescriptor('watch', 'Refresh every 2 seconds until stopped', false, 'boolean', ['w']), jsonParam];
    /** Output v2: a table Name, CPU (%) (number), Memory (bytes), Limit (bytes), Memory (%) (number), Net in, Net out, Block read, Block write (bytes), PIDs (number); `--watch` replaces the table (id `docker-stats`) every 2 s. */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput, signal?: AbortSignal): Promise<number> {
        return this.guarded(out, async () => {
            const refs = getPositionals(command);
            const columns = [col.text('Name'), col.number('CPU (%)', 'cpu'), col.bytes('Memory'), col.bytes('Limit'), col.number('Memory (%)', 'memoryPercent'), col.bytes('Net in'), col.bytes('Net out'), col.bytes('Block read'), col.bytes('Block write'), col.number('PIDs')];
            const rows = (stats: Awaited<ReturnType<DockerService['stats']>>['stats']) =>
                stats.map((s) => [s.name, s.cpuPercent, s.memoryBytes, s.memoryLimitBytes, s.memoryPercent, s.netRxBytes, s.netTxBytes, s.blockReadBytes, s.blockWriteBytes, s.pids]);
            const once = async () => this.service.stats(hostOf(command), refs.length ? refs : undefined);
            const first = await once();
            if (flag(command, 'json')) return printJson(out, first);
            if (first.stats.length === 0) {
                out.info('No running containers.');
                return;
            }
            const watch = flag(command, 'watch', 'w');
            out.table(rows(first.stats), columns, watch ? { id: 'docker-stats' } : {});
            if (!watch) return;
            if (!command.interactive) return fail(out, '--watch needs a streaming terminal');
            while (!signal?.aborted) {
                await new Promise<void>((resolve) => {
                    const t = setTimeout(resolve, 2000);
                    signal?.addEventListener('abort', () => (clearTimeout(t), resolve()), { once: true });
                });
                if (signal?.aborted) break;
                out.table(rows((await once()).stats), columns, { id: 'docker-stats' });
            }
        });
    }
}

// ---------------------------------------------------------------------------------------------------------------
// Container actions, rm, exec
// ---------------------------------------------------------------------------------------------------------------

const PAST: Record<ContainerAction, string> = { start: 'started', stop: 'stopped', restart: 'restarted', kill: 'killed', pause: 'paused', unpause: 'unpaused' };

class ActionProcessor extends DockerProcessor {
    acceptsValue = true;
    valueRequired = true;
    requiredPermissions = [DockerPermissions.Manage];
    command: string;
    description: string;
    constructor(
        service: DockerService,
        private readonly action: ContainerAction,
    ) {
        super(service);
        this.destructive = action === 'stop' || action === 'restart' || action === 'kill';
        if (!this.destructive) this.readOnly = false;
        this.command = action;
        this.description = `${action[0].toUpperCase()}${action.slice(1)}s one or more containers`;
        this.examples = [{ command: `docker ${action} web db` }];
    }
    /** Output v2: one line per container: a success `<name>: <started|stopped|...>` or an error `Error: <name>: <message>`; exit 1 when any failed. */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return this.guarded(out, async () => {
            const refs = getPositionals(command);
            if (refs.length === 0) return fail(out, `name a container: docker ${this.action} <container...>`);
            let code = 0;
            for (const ref of refs) {
                try {
                    const result = await this.service.containerAction(hostOf(command), ref, this.action, callerOf());
                    out.success(`${result.container.name}: ${PAST[this.action]}`);
                } catch (err) {
                    code = 1;
                    out.error(`Error: ${ref}: ${err instanceof Error ? err.message : err}`);
                }
            }
            return code;
        });
    }
}

class RmProcessor extends DockerProcessor {
    command = 'rm';
    destructive = true;
    description = 'Removes one or more containers';
    acceptsValue = true;
    valueRequired = true;
    requiredPermissions = [DockerPermissions.Admin];
    parameters = [hostParam, forceParam('Remove a running container (kill it first)'), new CliCommandParameterDescriptor('volumes', 'Remove the anonymous volumes of the containers too', false, 'boolean', ['v']), yesParam];
    /** Output v2: a confirm `Remove container(s) <names>?`; declined: info `Not removed.`; then a line per container as for the actions (`removed`). */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return this.guarded(out, async () => {
            const refs = getPositionals(command);
            if (refs.length === 0) return fail(out, 'name a container: docker rm <container...>');
            this.service.assertWritable();
            if (!(await confirmed(command, out, `Remove ${refs.length === 1 ? 'container' : 'containers'} ${names(refs)}?`))) {
                out.info('Not removed.');
                return;
            }
            let code = 0;
            for (const ref of refs) {
                try {
                    await this.service.removeContainer(hostOf(command), ref, { force: flag(command, 'force'), volumes: flag(command, 'volumes', 'v') }, callerOf());
                    out.success(`${ref}: removed`);
                } catch (err) {
                    code = 1;
                    out.error(`Error: ${ref}: ${err instanceof Error ? err.message : err}`);
                }
            }
            return code;
        });
    }
}

const INTERACTIVE_FLAGS = ['it', 'ti', 'interactive', 'i', 'tty', 't'];
/** Flags of `docker exec` that take a value. */
const EXEC_VALUE_FLAGS = new Set(['user', 'u', 'workdir', 'w', 'timeout', 'host']);

/** What `docker exec` was typed with: its options (only those before the container), the container and the command words. */
interface ExecInvocation {
    interactive: boolean;
    host?: string;
    user?: string;
    workdir?: string;
    timeout?: string;
    ref?: string;
    words: string[];
}

/**
 * `docker exec [options] <container> [command...]`, as in the docker CLI: the options (`-i`, `-t`, `-it`, `--interactive`,
 * `--tty`, `--user`/`-u`, `--workdir`/`-w`, `--timeout`, `--host`, also as `--name=value`) are recognised only BEFORE the
 * container; everything after the container word is the command, taken verbatim from the raw command line and split like a
 * shell line (quotes respected), including words that start with `-`. The request's own `args` are not used when the raw
 * line is there: its parser takes `-a` or `-c` of the command for options of this command. Without a raw line (MCP, other
 * clients) the parsed positionals and args are used.
 */
function parseExec(command: CliProcessCommand): ExecInvocation {
    const tokens = splitShellWords(command.rawCommand ?? '');
    const start = tokens.indexOf('exec');
    if (start < 0) return fromParsedArgs(command);
    const result: ExecInvocation = { interactive: false, words: [] };
    // a host given before `exec` (`docker --host prod exec web ls`) is the command's own option
    for (let k = 0; k < start; k++) {
        const m = /^--host(?:=(.*))?$/.exec(tokens[k]);
        if (m) result.host = m[1] ?? tokens[k + 1];
    }
    let i = start + 1;
    for (; i < tokens.length; i++) {
        const t = tokens[i];
        const m = /^--?([A-Za-z][\w-]*)(?:=(.*))?$/.exec(t);
        if (!m) break; // the container
        const name = m[1];
        if (INTERACTIVE_FLAGS.includes(name) && m[2] === undefined) {
            result.interactive = true;
        } else if (EXEC_VALUE_FLAGS.has(name)) {
            const value = m[2] ?? tokens[++i];
            if (value === undefined) break;
            if (name === 'user' || name === 'u') result.user = value;
            else if (name === 'workdir' || name === 'w') result.workdir = value;
            else if (name === 'timeout') result.timeout = value;
            else result.host = value;
        } else {
            break; // an unknown option is taken as the container, which then does not exist: the error says so
        }
    }
    result.ref = tokens[i];
    result.words = tokens.slice(i + 1);
    return result;
}

function fromParsedArgs(command: CliProcessCommand): ExecInvocation {
    const text = (...keys: string[]) => keys.map((k) => command.args?.[k]).find((v): v is string => typeof v === 'string' && v !== '');
    const interactive = INTERACTIVE_FLAGS.some((k) => {
        const v = command.args?.[k];
        return v !== undefined && v !== null && v !== false && v !== 'false';
    });
    const [ref, ...words] = getPositionals(command);
    const timeout = command.args?.timeout;
    return { interactive, host: hostOf(command), user: text('user', 'u'), workdir: text('workdir', 'w'), timeout: timeout === undefined || timeout === true ? undefined : String(timeout), ref, words };
}

class ExecProcessor extends DockerProcessor {
    command = 'exec';
    destructive = true;
    description = 'Runs a command in a running container and prints its output';
    documentation =
        'docker exec [options] <container> [command...]. Options (-i, -t, -it, --interactive, --tty, --user/-u, --workdir/-w, --timeout, --host) go BEFORE the container; ' +
        'everything after the container is the command, flags included (docker exec web ls -la /, docker exec web sh -c "echo a; exit 3"). ' +
        'Without a command, or with -it, it opens an interactive session in a web terminal.';
    acceptsValue = true;
    valueRequired = true;
    requiredPermissions = [DockerPermissions.Exec];
    parameters = [
        hostParam,
        new CliCommandParameterDescriptor('user', 'Run as this user', false, 'string', ['u']),
        new CliCommandParameterDescriptor('workdir', 'Working directory', false, 'string', ['w']),
        new CliCommandParameterDescriptor('timeout', 'Give up after this many seconds (1-300, default 30)', false, 'number', undefined, 30),
        new CliCommandParameterDescriptor('interactive', 'Open an interactive session in the terminal', false, 'boolean', ['i']),
        new CliCommandParameterDescriptor('tty', 'Allocate a TTY (an interactive session always has one)', false, 'boolean', ['t']),
        new CliCommandParameterDescriptor('it', 'Short for --interactive --tty', false, 'boolean'),
    ];
    examples = [
        { command: 'docker exec web nginx -t', description: 'Run a command' },
        { command: 'docker exec db ls -la /var/lib', description: 'Everything after the container is the command, flags included' },
        { command: 'docker exec -u root web sh -c "echo a; exit 3"', description: 'Options go before the container' },
        { command: 'docker exec -it web', description: 'An interactive shell in the container' },
    ];
    /**
     * Output v2: the standard output as a text block, then the standard error as a warning-toned text block, a warning
     * when the output was cut at 1 MB. The exit code of the command is the exit code of this one. The command is the words
     * after the container; one quoted word with spaces is split like a shell line. Without a command, or with
     * `-it` / `-i` / `-t` / `--interactive` / `--tty`, it ends with a `session` block (path `/ws/v1/qd/docker/exec`,
     * params `host`, `container` (the name), `cmd` (the command words as a shell line, when given), `user` (when given),
     * title the container's name) after the rules passed; a request that cannot open sessions gets the executor's error
     * `This command opens an interactive session (<container>). Run it in a web CLI terminal, version 2.12 or newer`.
     */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return this.guarded(out, async () => {
            const inv = parseExec(command);
            const { interactive, ref, user } = inv;
            // one quoted word is a command line, as in the non-interactive form
            const words = inv.words.length === 1 && /\s/.test(inv.words[0]) ? splitShellWords(inv.words[0]) : inv.words;
            if (!ref) return fail(out, 'usage: docker exec [options] <container> [command...]');
            if (interactive || words.length === 0) {
                const checked = await this.service.checkExec(inv.host, ref, callerOf());
                out.session(
                    EXEC_SOCKET_PATH,
                    { host: checked.host, container: checked.container.name, ...(words.length ? { cmd: words.map(quoteShellWord).join(' ') } : {}), ...(user ? { user } : {}) },
                    { title: checked.container.name },
                );
                return 0;
            }
            let timeout: number | undefined;
            if (inv.timeout !== undefined) {
                timeout = Number(inv.timeout);
                if (!Number.isInteger(timeout) || timeout < 1 || timeout > 300) return fail(out, 'Error: --timeout must be a whole number from 1 to 300');
            }
            const result = await this.service.exec(inv.host, ref, { command: words, user, workdir: inv.workdir, timeoutSeconds: timeout }, callerOf());
            if (result.stdout) out.text(result.stdout.replace(/\n$/, ''));
            if (result.stderr) out.text(result.stderr.replace(/\n$/, ''), 'warning');
            if (result.truncated) out.warning('The output was cut at 1 MB.');
            return result.exitCode;
        });
    }
}

// ---------------------------------------------------------------------------------------------------------------
// Creating and editing containers (section 13)
// ---------------------------------------------------------------------------------------------------------------

const runParameters = [
    hostParam,
    ...RUN_OPTION_NAMES.filter((o) => o.name !== 'host').map((o) => new CliCommandParameterDescriptor(o.name, `Option --${o.name} of docker run`, false, o.kind === 'bool' ? 'boolean' : 'string', o.short ? [o.short] : undefined)),
];

/** `Created <name> (<shortId>), <state>` after a create, run or update. */
function writeResult(service: DockerService, op: DockerOperation, out: ICliOutput, verb: string, ok: boolean): void {
    const container = service.operation(op.id, callerOf()).operation.result?.container;
    if (!container) return;
    const line = `${verb} ${container.name} (${container.shortId}), ${container.state}`;
    if (ok) out.success(line);
    else out.info(`The container ${container.name} (${container.shortId}) exists, ${container.state}.`);
}

abstract class CreateProcessor extends DockerProcessor {
    acceptsValue = true;
    valueRequired = true;
    requiredPermissions = [DockerPermissions.Admin];
    parameters = runParameters;
    protected abstract readonly startAfter: boolean;
    /**
     * Output v2: a progress block `Creating <name or image>` whose label shows the step (and the pull's bytes), then a
     * success line `Created <name> (<shortId>), <state>`; a failure ends with `Error: <message>` (exit 1), and when the
     * container exists (a failed start leaves it, as `docker run` does) an info line says so. Options go before the image;
     * everything after the image is the command, taken from the raw line.
     */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return this.guarded(out, async () => {
            this.service.assertWritable();
            const { host, words } = wordsAfterVerb(splitShellWords(command.rawCommand ?? ''), this.command);
            const parsed = parseOptions(words, 'run');
            const [image, ...rest] = parsed.positionals;
            if (!image) return fail(out, `name an image: docker ${this.command} [options] <image> [command...]`);
            const spec = { ...parsed.spec, image, ...(rest.length ? { command: rest } : {}) };
            const label = spec.name ?? image;
            const op = await this.service.createContainer(parsed.host ?? host ?? hostOf(command), { spec, start: this.startAfter, ...(parsed.pull ? { pull: parsed.pull } : {}) }, callerOf());
            const code = await followOperation(this.service, op, out, `Creating ${label}`, `Created ${label}`, `Could not create ${label}`);
            writeResult(this.service, op, out, 'Created', code === 0);
            return code;
        });
    }
}

class RunProcessor extends CreateProcessor {
    command = 'run';
    readOnly = false;
    description = 'Creates and starts a container from an image';
    documentation =
        'docker run [options] <image> [command...]. Options (as the docker CLI spells them: --name, -p, -e, -v, --network, --restart, -m, --cpus, ...) go BEFORE the image; everything after it is the command. ' +
        'The container always runs detached: use docker exec -it to get a terminal in it. Needs docker:admin; bind mounts and privileged settings are checked against the bindMounts and allowPrivileged settings.';
    examples = [
        { command: 'docker run --name web -p 8080:80 nginx:1.27', description: 'Start nginx on port 8080' },
        { command: 'docker run --name db -e POSTGRES_PASSWORD=secret -v pgdata:/var/lib/postgresql/data --restart unless-stopped postgres:17' },
        { command: 'docker run --rm alpine:3.20 echo hello', description: 'Everything after the image is the command' },
    ];
    protected readonly startAfter = true;
}

class CreateContainerProcessor extends CreateProcessor {
    command = 'create';
    readOnly = false;
    description = 'Creates a container from an image without starting it';
    documentation = 'docker create [options] <image> [command...]: the same options as docker run; the container is created and left stopped.';
    examples = [{ command: 'docker create --name web -p 8080:80 nginx:1.27' }];
    protected readonly startAfter = false;
}

class UpdateProcessor extends DockerProcessor {
    command = 'update';
    readOnly = false;
    description = 'Changes the restart policy and resource limits of a container in place';
    documentation = 'docker update [--restart <policy>[:<n>]] [--memory <size>] [--memory-reservation <size>] [--memory-swap <size>] [--cpus <n>] [--cpu-shares <n>] [--cpuset-cpus <list>] [--pids-limit <n>] <container>. An in-place change only; nothing is recreated.';
    acceptsValue = true;
    valueRequired = true;
    requiredPermissions = [DockerPermissions.Admin];
    parameters = [
        hostParam,
        ...['restart', 'memory', 'memory-reservation', 'memory-swap', 'cpus', 'cpu-shares', 'cpuset-cpus', 'pids-limit'].map((n) => new CliCommandParameterDescriptor(n, `Option --${n} of docker update`, false, 'string', n === 'memory' ? ['m'] : undefined)),
    ];
    examples = [{ command: 'docker update --memory 512m --cpus 1.5 web' }, { command: 'docker update --restart on-failure:3 worker' }];
    /** Output v2: a progress block `Updating <name>`, then a success line `Updated <name> (<shortId>), <state>`; errors as the other commands. */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return this.guarded(out, async () => {
            this.service.assertWritable();
            const { host, words } = wordsAfterVerb(splitShellWords(command.rawCommand ?? ''), 'update');
            const parsed = parseOptions(words, 'update');
            if (parsed.positionals.length === 0) return fail(out, 'name a container: docker update [options] <container>');
            if (parsed.positionals.length > 1) return fail(out, 'docker update takes one container');
            if (parsed.options === 0) return fail(out, 'nothing to update: give at least one option (--restart, --memory, --cpus, ...)');
            const [ref] = parsed.positionals;
            const hostName = parsed.host ?? host ?? hostOf(command);
            const current = (await this.service.containerSpec(hostName, ref)).spec;
            const patched: Record<string, unknown> = { ...current, ...parsed.spec };
            if (parsed.spec.restartPolicy !== undefined && parsed.spec.maxRetries === undefined) delete patched.maxRetries;
            const op = await this.service.updateContainer(hostName, ref, { spec: patched }, callerOf(), { inPlaceOnly: true });
            const code = await followOperation(this.service, op, out, `Updating ${ref}`, `Updated ${ref}`, `Could not update ${ref}`);
            writeResult(this.service, op, out, 'Updated', code === 0);
            return code;
        });
    }
}

// ---------------------------------------------------------------------------------------------------------------
// Images
// ---------------------------------------------------------------------------------------------------------------

class ImagesPruneProcessor extends DockerProcessor {
    command = 'prune';
    destructive = true;
    description = 'Removes dangling images (--all: every unused image)';
    requiredPermissions = [DockerPermissions.Admin];
    parameters = [hostParam, new CliCommandParameterDescriptor('all', 'Every unused image, not only dangling ones', false, 'boolean', ['a']), yesParam];
    /** Output v2: a confirm `Remove dangling images?` / `Remove every unused image?`; declined: info `Nothing removed.`; a success `Removed <n> item(s), reclaimed <size>`. */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return this.guarded(out, async () => {
            const all = flag(command, 'all', 'a');
            this.service.assertWritable();
            if (!(await confirmed(command, out, all ? 'Remove every unused image?' : 'Remove dangling images?'))) {
                out.info('Nothing removed.');
                return;
            }
            const r = await this.service.pruneImages(hostOf(command), { all }, callerOf());
            out.success(`Removed ${r.removed.length} item(s), reclaimed ${formatBytes(r.reclaimedBytes)}`);
        });
    }
}

class ImagesProcessor extends DockerProcessor {
    command = 'images';
    readOnly = true;
    description = 'Lists images (images prune removes unused ones)';
    parameters = [hostParam, jsonParam];
    processors: ICliCommandProcessor[];
    constructor(service: DockerService) {
        super(service);
        this.processors = [new ImagesPruneProcessor(service)];
    }
    /** Output v2: a table Image (tags, `<none>` for a dangling image), ID (code), Size (bytes), Created (datetime), Used by (number). */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return this.guarded(out, async () => {
            const result = await this.service.images(hostOf(command));
            if (flag(command, 'json')) return printJson(out, result);
            if (result.images.length === 0) {
                out.info('No images.');
                return;
            }
            out.table(
                result.images.map((i) => [i.tags.length ? names(i.tags) : '<none>', i.shortId, i.sizeBytes, i.createdAt, i.containers]),
                [col.text('Image'), col.code('ID'), col.bytes('Size'), col.datetime('Created'), col.number('Used by')],
            );
        });
    }
}

class PullProcessor extends DockerProcessor {
    command = 'pull';
    readOnly = false;
    description = 'Pulls an image';
    acceptsValue = true;
    valueRequired = true;
    requiredPermissions = [DockerPermissions.Manage];
    examples = [{ command: 'docker pull busybox:musl' }];
    /** Output v2: a progress `Pulling <image>` (label with the bytes while running), final label `Pulled <image>`; a failed pull: the progress fails and an error `Error: <message>`, exit 1. */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return this.guarded(out, async () => {
            const [image] = getPositionals(command);
            if (!image) return fail(out, 'name an image: docker pull <image>');
            const op = await this.service.pull(hostOf(command), image, callerOf());
            const ref = op.title.replace(/^Pull /, '');
            return followOperation(this.service, op, out, `Pulling ${ref}`, `Pulled ${ref}`, `Could not pull ${ref}`);
        });
    }
}

class RmiProcessor extends DockerProcessor {
    command = 'rmi';
    destructive = true;
    description = 'Removes one or more images';
    acceptsValue = true;
    valueRequired = true;
    requiredPermissions = [DockerPermissions.Admin];
    parameters = [hostParam, forceParam('Remove an image that containers use'), yesParam];
    /** Output v2: a confirm `Remove image(s) <refs>?`; declined: info `Not removed.`; a line per image: success `<ref>: removed`, or error `Error: <ref>: <message>`. */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return this.guarded(out, async () => {
            const refs = getPositionals(command);
            if (refs.length === 0) return fail(out, 'name an image: docker rmi <image...>');
            this.service.assertWritable();
            if (!(await confirmed(command, out, `Remove ${refs.length === 1 ? 'image' : 'images'} ${names(refs)}?`))) {
                out.info('Not removed.');
                return;
            }
            let code = 0;
            for (const ref of refs) {
                try {
                    await this.service.removeImage(hostOf(command), ref, { force: flag(command, 'force') }, callerOf());
                    out.success(`${ref}: removed`);
                } catch (err) {
                    code = 1;
                    out.error(`Error: ${ref}: ${err instanceof Error ? err.message : err}`);
                }
            }
            return code;
        });
    }
}

// ---------------------------------------------------------------------------------------------------------------
// Stacks
// ---------------------------------------------------------------------------------------------------------------

class StacksShowProcessor extends DockerProcessor {
    command = 'show';
    readOnly = true;
    description = 'Shows the containers of a stack and its compose file';
    acceptsValue = true;
    valueRequired = true;
    parameters = [hostParam, jsonParam];
    /** Output v2: a heading `Stack <name> (<state>)`, the container table (as `docker ps`, without Stack), then the compose file as a code block (yaml, title its path) when it can be read. */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return this.guarded(out, async () => {
            const [name] = getPositionals(command);
            if (!name) return fail(out, 'name a stack: docker stacks show <name>');
            const result = await this.service.stack(hostOf(command), name);
            if (flag(command, 'json')) return printJson(out, result);
            out.heading(`Stack ${result.stack.name} (${result.stack.state})`, { icon: 'server' });
            writeContainers(out, result.containers, false);
            if (result.composeFile) out.code(result.composeFile.content, { language: 'yaml', title: result.composeFile.path });
        });
    }
}

class StackActionProcessor extends DockerProcessor {
    acceptsValue = true;
    valueRequired = true;
    requiredPermissions = [DockerPermissions.Manage];
    command: string;
    description: string;
    constructor(
        service: DockerService,
        private readonly action: 'start' | 'stop' | 'restart',
        aliases: string[] = [],
    ) {
        super(service);
        this.destructive = action === 'stop' || action === 'restart';
        if (!this.destructive) this.readOnly = false;
        this.command = action;
        this.aliases = aliases.length ? aliases : undefined;
        this.description = `${action[0].toUpperCase()}${action.slice(1)}s the containers of a stack`;
    }
    /** Output v2: a line per container (success `<name>: <started|stopped|restarted>`, error `Error: <name>: <message>`); exit 1 when any failed. */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return this.guarded(out, async () => {
            const [name] = getPositionals(command);
            if (!name) return fail(out, `name a stack: docker stacks ${this.action} <name>`);
            const result = await this.service.stackAction(hostOf(command), name, this.action, callerOf());
            for (const r of result.results) {
                if (r.ok) out.success(`${r.container}: ${PAST[this.action]}`);
                else out.error(`Error: ${r.container}: ${r.error}`);
            }
            return result.ok ? 0 : 1;
        });
    }
}

class StackPullProcessor extends DockerProcessor {
    command = 'pull';
    readOnly = false;
    description = 'Pulls the images of a stack';
    acceptsValue = true;
    valueRequired = true;
    requiredPermissions = [DockerPermissions.Manage];
    /** Output v2: a progress `Pulling the images of <stack>` (label: the image and i/n), final label `Pulled the images of <stack>`; a failure as `docker pull`. */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return this.guarded(out, async () => {
            const [name] = getPositionals(command);
            if (!name) return fail(out, 'name a stack: docker stacks pull <name>');
            const op = await this.service.stackPull(hostOf(command), name, callerOf());
            return followOperation(this.service, op, out, `Pulling the images of ${name}`, `Pulled the images of ${name}`, `Could not pull the images of ${name}`);
        });
    }
}

class StackDownProcessor extends DockerProcessor {
    command = 'down';
    destructive = true;
    description = 'Stops and removes the containers and networks of a stack (volumes stay unless --volumes)';
    acceptsValue = true;
    valueRequired = true;
    requiredPermissions = [DockerPermissions.Admin];
    parameters = [hostParam, new CliCommandParameterDescriptor('volumes', 'Remove the stack\'s volumes too (a stack with a compose file)', false, 'boolean', ['v']), yesParam];
    /** Output v2: a confirm `Remove the containers and networks of stack <name>?`; declined: info `Not removed.`; success lines `Removed containers: <a, b>` and `Removed networks: <a>`; an error line per failure, exit 1. */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return this.guarded(out, async () => {
            const [name] = getPositionals(command);
            if (!name) return fail(out, 'name a stack: docker stacks down <name>');
            this.service.assertWritable();
            const shown = await this.service.stack(hostOf(command), name);
            const volumes = flag(command, 'volumes', 'v');
            if (volumes && !shown.stack.composeFile) return fail(out, 'volumes needs a compose file');
            if (!(await confirmed(command, out, volumes ? `Remove the containers, networks and volumes of stack ${name}?` : `Remove the containers and networks of stack ${name}?`))) {
                out.info('Not removed.');
                return;
            }
            const r = await this.service.stackDown(hostOf(command), name, callerOf(), volumes ? { volumes: true } : {});
            if (r.removedContainers.length) out.success(`Removed containers: ${names(r.removedContainers)}`);
            if (r.removedNetworks.length) out.success(`Removed networks: ${names(r.removedNetworks)}`);
            for (const e of r.errors) out.error(`Error: ${e}`);
            return r.ok ? 0 : 1;
        });
    }
}

class StackUpProcessor extends DockerProcessor {
    command = 'up';
    readOnly = false;
    description = 'Deploys a stack from its compose file (docker compose up -d)';
    acceptsValue = true;
    valueRequired = true;
    requiredPermissions = [DockerPermissions.Admin];
    parameters = [
        hostParam,
        new CliCommandParameterDescriptor('file', 'A compose file under composeRoots, for a stack that has none by the rule', false, 'string'),
        new CliCommandParameterDescriptor('pull', 'Pull the images first (--pull always)', false, 'boolean'),
    ];
    examples = [{ command: 'docker stacks up shop --pull' }];
    /** Output v2: a progress `Deploying stack <name>` whose label is the last line of compose's output; final `Deployed stack <name>`, or on failure `Could not deploy stack <name>`, `Error: <error>` and the log as a code block (title `Compose output`). */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return this.guarded(out, async () => {
            const [name] = getPositionals(command);
            if (!name) return fail(out, 'name a stack: docker stacks up <name>');
            const file = command.args?.file;
            const op = await this.service.upStack(hostOf(command), name, { ...(typeof file === 'string' && file ? { file } : {}), ...(flag(command, 'pull') ? { pull: true } : {}) }, callerOf());
            const code = await followOperation(this.service, op, out, `Deploying stack ${name}`, `Deployed stack ${name}`, `Could not deploy stack ${name}`);
            const log = this.service.operation(op.id, callerOf()).operation.log;
            if (code !== 0 && log.length) out.code(log.join('\n'), { title: 'Compose output' });
            return code;
        });
    }
}

class StackRmProcessor extends DockerProcessor {
    command = 'rm';
    destructive = true;
    description = 'Deletes the compose file of a stack that is down';
    acceptsValue = true;
    valueRequired = true;
    requiredPermissions = [DockerPermissions.Admin];
    parameters = [hostParam, yesParam];
    /** Output v2: a confirm `Delete the compose file of stack <name>?`; declined: info `Not removed.`; success `Deleted the compose file of stack <name>`. */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return this.guarded(out, async () => {
            const [name] = getPositionals(command);
            if (!name) return fail(out, 'name a stack: docker stacks rm <name>');
            this.service.assertWritable();
            if (!(await confirmed(command, out, `Delete the compose file of stack ${name}?`))) {
                out.info('Not removed.');
                return;
            }
            await this.service.deleteStackCompose(hostOf(command), name, callerOf());
            out.success(`Deleted the compose file of stack ${name}`);
        });
    }
}

class StacksProcessor extends DockerProcessor {
    command = 'stacks';
    readOnly = true;
    description = 'Lists the compose stacks (the containers with a compose project label)';
    aliases = ['stack', 'compose'];
    parameters = [hostParam, jsonParam];
    processors: ICliCommandProcessor[];
    constructor(service: DockerService) {
        super(service);
        this.processors = [
            new StacksShowProcessor(service),
            new StackUpProcessor(service),
            new StackActionProcessor(service, 'start'),
            new StackActionProcessor(service, 'stop'),
            new StackActionProcessor(service, 'restart'),
            new StackPullProcessor(service),
            new StackDownProcessor(service),
            new StackRmProcessor(service),
        ];
    }
    /** Output v2: a table Name, State (status), Containers (number), Services; a row opens `docker stacks show <name>`. */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return this.guarded(out, async () => {
            const result = await this.service.stacks(hostOf(command));
            if (flag(command, 'json')) return printJson(out, result);
            if (result.stacks.length === 0) {
                out.info('No stacks.');
                return;
            }
            out.table(
                result.stacks.map((s) => [s.name, s.state, s.containers, names(s.services)]),
                [col.text('Name'), col.status('State', STACK_STATE_TONES), col.number('Containers'), col.text('Services')],
                { rowCommand: result.stacks.map((s) => `docker stacks show ${s.name}`) },
            );
        });
    }
}

// ---------------------------------------------------------------------------------------------------------------
// Volumes and networks
// ---------------------------------------------------------------------------------------------------------------

class VolumesInspectProcessor extends DockerProcessor {
    command = 'inspect';
    readOnly = true;
    description = 'Shows a volume';
    acceptsValue = true;
    valueRequired = true;
    parameters = [hostParam, jsonParam];
    /** Output v2: a key-value Name, Driver, Mountpoint, Created (datetime), Stack, In use (bool), Labels (tags); then a table Container, ID (12) when containers use it. */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return this.guarded(out, async () => {
            const [name] = getPositionals(command);
            if (!name) return fail(out, 'name a volume: docker volumes inspect <name>');
            const result = await this.service.volume(hostOf(command), name);
            if (flag(command, 'json')) return printJson(out, result);
            const v = result.volume;
            out.keyValue([
                { key: 'Name', value: v.name },
                { key: 'Driver', value: v.driver },
                { key: 'Mountpoint', value: v.mountpoint },
                { key: 'Created', value: { value: v.createdAt, type: 'datetime' } },
                { key: 'Stack', value: v.stack ?? '' },
                { key: 'In use', value: { value: v.inUse, type: 'bool' } },
                { key: 'Labels', value: { value: Object.entries(v.labels).map(([k, x]) => `${k}=${x}`), type: 'tags' } },
            ] as any);
            if (result.containers.length) out.table(result.containers.map((c) => [c.name, c.id.slice(0, 12)]), [col.text('Container'), col.text('ID')]);
        });
    }
}

class VolumesCreateProcessor extends DockerProcessor {
    command = 'create';
    readOnly = false;
    description = 'Creates a volume';
    acceptsValue = true;
    valueRequired = true;
    requiredPermissions = [DockerPermissions.Admin];
    parameters = [hostParam, new CliCommandParameterDescriptor('driver', 'The volume driver (default local)', false, 'string', ['d'])];
    /** Output v2: a success `Created volume <name>`. */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return this.guarded(out, async () => {
            const [name] = getPositionals(command);
            if (!name) return fail(out, 'name a volume: docker volumes create <name>');
            const driver = typeof command.args?.driver === 'string' ? command.args.driver : typeof command.args?.d === 'string' ? command.args.d : undefined;
            const r = await this.service.createVolume(hostOf(command), { name, driver }, callerOf());
            out.success(`Created volume ${r.volume.name}`);
        });
    }
}

class VolumesRmProcessor extends DockerProcessor {
    command = 'rm';
    destructive = true;
    description = 'Removes one or more volumes';
    acceptsValue = true;
    valueRequired = true;
    requiredPermissions = [DockerPermissions.Admin];
    parameters = [hostParam, forceParam('Force the removal'), yesParam];
    /** Output v2: a confirm `Remove volume(s) <names>?`; declined: info `Not removed.`; a line per volume (`<name>: removed` / `Error: <name>: <message>`). */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return this.guarded(out, async () => {
            const refs = getPositionals(command);
            if (refs.length === 0) return fail(out, 'name a volume: docker volumes rm <name...>');
            this.service.assertWritable();
            if (!(await confirmed(command, out, `Remove ${refs.length === 1 ? 'volume' : 'volumes'} ${names(refs)}?`))) {
                out.info('Not removed.');
                return;
            }
            let code = 0;
            for (const ref of refs) {
                try {
                    await this.service.removeVolume(hostOf(command), ref, { force: flag(command, 'force') }, callerOf());
                    out.success(`${ref}: removed`);
                } catch (err) {
                    code = 1;
                    out.error(`Error: ${ref}: ${err instanceof Error ? err.message : err}`);
                }
            }
            return code;
        });
    }
}

class VolumesPruneProcessor extends DockerProcessor {
    command = 'prune';
    destructive = true;
    description = 'Removes the unused volumes';
    requiredPermissions = [DockerPermissions.Admin];
    parameters = [hostParam, yesParam];
    /** Output v2: a confirm `Remove every unused volume?`; declined: info `Nothing removed.`; a success `Removed <n> volume(s), reclaimed <size>`. */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return this.guarded(out, async () => {
            this.service.assertWritable();
            if (!(await confirmed(command, out, 'Remove every unused volume?'))) {
                out.info('Nothing removed.');
                return;
            }
            const r = await this.service.pruneVolumes(hostOf(command), callerOf());
            out.success(`Removed ${r.removed.length} volume(s), reclaimed ${formatBytes(r.reclaimedBytes)}`);
        });
    }
}

class VolumesProcessor extends DockerProcessor {
    command = 'volumes';
    readOnly = true;
    description = 'Lists volumes';
    aliases = ['volume'];
    parameters = [hostParam, jsonParam];
    processors: ICliCommandProcessor[];
    constructor(service: DockerService) {
        super(service);
        this.processors = [new VolumesInspectProcessor(service), new VolumesCreateProcessor(service), new VolumesRmProcessor(service), new VolumesPruneProcessor(service)];
    }
    /** Output v2: a table Name, Driver, Stack, In use (bool), Created (datetime); a row opens `docker volumes inspect <name>`. */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return this.guarded(out, async () => {
            const result = await this.service.volumes(hostOf(command));
            if (flag(command, 'json')) return printJson(out, result);
            if (result.volumes.length === 0) {
                out.info('No volumes.');
                return;
            }
            out.table(
                result.volumes.map((v) => [v.name, v.driver, v.stack ?? '', v.inUse, v.createdAt]),
                [col.text('Name'), col.text('Driver'), col.text('Stack'), col.bool('In use'), col.datetime('Created')],
                { rowCommand: result.volumes.map((v) => `docker volumes inspect ${v.name}`) },
            );
        });
    }
}

class NetworksInspectProcessor extends DockerProcessor {
    command = 'inspect';
    readOnly = true;
    description = 'Shows a network and the containers attached to it';
    acceptsValue = true;
    valueRequired = true;
    parameters = [hostParam, jsonParam];
    /** Output v2: a key-value Name, ID, Driver, Scope, Internal (bool), Created (datetime), Subnets (tags), Stack, Built-in (bool); then a table Container, IP when containers are attached. */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return this.guarded(out, async () => {
            const [name] = getPositionals(command);
            if (!name) return fail(out, 'name a network: docker networks inspect <name>');
            const result = await this.service.network(hostOf(command), name);
            if (flag(command, 'json')) return printJson(out, result);
            const n = result.network;
            out.keyValue([
                { key: 'Name', value: n.name },
                { key: 'ID', value: n.shortId },
                { key: 'Driver', value: n.driver },
                { key: 'Scope', value: n.scope },
                { key: 'Internal', value: { value: n.internal, type: 'bool' } },
                { key: 'Created', value: { value: n.createdAt, type: 'datetime' } },
                { key: 'Subnets', value: { value: n.subnets, type: 'tags' } },
                { key: 'Stack', value: n.stack ?? '' },
                { key: 'Built-in', value: { value: n.builtin, type: 'bool' } },
            ] as any);
            if (result.containers.length) out.table(result.containers.map((c) => [c.name, c.ip]), [col.text('Container'), col.text('IP')]);
        });
    }
}

class NetworksCreateProcessor extends DockerProcessor {
    command = 'create';
    readOnly = false;
    description = 'Creates a network';
    acceptsValue = true;
    valueRequired = true;
    requiredPermissions = [DockerPermissions.Admin];
    parameters = [
        hostParam,
        new CliCommandParameterDescriptor('driver', 'The network driver (default bridge)', false, 'string', ['d']),
        new CliCommandParameterDescriptor('internal', 'No access to the outside', false, 'boolean'),
        new CliCommandParameterDescriptor('subnet', 'The subnet as a CIDR, e.g. 10.20.0.0/24', false, 'string'),
    ];
    /** Output v2: a success `Created network <name>`. */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return this.guarded(out, async () => {
            const [name] = getPositionals(command);
            if (!name) return fail(out, 'name a network: docker networks create <name>');
            const driver = typeof command.args?.driver === 'string' ? command.args.driver : typeof command.args?.d === 'string' ? command.args.d : undefined;
            const subnet = typeof command.args?.subnet === 'string' ? command.args.subnet : undefined;
            const r = await this.service.createNetwork(hostOf(command), { name, driver, internal: flag(command, 'internal') ? true : undefined, subnet }, callerOf());
            out.success(`Created network ${r.network.name}`);
        });
    }
}

/** The values of a flag given once or several times (`--alias a --alias b`). */
function listArg(command: CliProcessCommand, name: string): string[] {
    const v = command.args?.[name];
    return (Array.isArray(v) ? v : [v]).filter((x): x is string => typeof x === 'string' && x !== '');
}

class NetworksConnectProcessor extends DockerProcessor {
    command = 'connect';
    readOnly = false;
    description = 'Connects a container to a network';
    acceptsValue = true;
    valueRequired = true;
    requiredPermissions = [DockerPermissions.Admin];
    parameters = [hostParam, new CliCommandParameterDescriptor('alias', 'A name the container answers to on the network (repeat the flag for more)', false, 'string')];
    /** Output v2: a success `Connected <container> to <network>`. */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return this.guarded(out, async () => {
            const [network, container] = getPositionals(command);
            if (!network || !container) return fail(out, 'name a network and a container: docker networks connect <network> <container>');
            const aliases = listArg(command, 'alias');
            await this.service.changeNetwork(hostOf(command), network, 'connect', { container, ...(aliases.length ? { aliases } : {}) }, callerOf());
            out.success(`Connected ${container} to ${network}`);
        });
    }
}

class NetworksDisconnectProcessor extends DockerProcessor {
    command = 'disconnect';
    readOnly = false;
    description = 'Disconnects a container from a network';
    acceptsValue = true;
    valueRequired = true;
    requiredPermissions = [DockerPermissions.Admin];
    parameters = [hostParam, forceParam('Force the disconnect')];
    /** Output v2: a success `Disconnected <container> from <network>`. */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return this.guarded(out, async () => {
            const [network, container] = getPositionals(command);
            if (!network || !container) return fail(out, 'name a network and a container: docker networks disconnect <network> <container>');
            await this.service.changeNetwork(hostOf(command), network, 'disconnect', { container, ...(flag(command, 'force') ? { force: true } : {}) }, callerOf());
            out.success(`Disconnected ${container} from ${network}`);
        });
    }
}

class NetworksRmProcessor extends DockerProcessor {
    command = 'rm';
    destructive = true;
    description = 'Removes one or more networks';
    acceptsValue = true;
    valueRequired = true;
    requiredPermissions = [DockerPermissions.Admin];
    parameters = [hostParam, yesParam];
    /** Output v2: a confirm `Remove network(s) <names>?`; declined: info `Not removed.`; a line per network (`<name>: removed` / `Error: <name>: <message>`). */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return this.guarded(out, async () => {
            const refs = getPositionals(command);
            if (refs.length === 0) return fail(out, 'name a network: docker networks rm <name...>');
            this.service.assertWritable();
            if (!(await confirmed(command, out, `Remove ${refs.length === 1 ? 'network' : 'networks'} ${names(refs)}?`))) {
                out.info('Not removed.');
                return;
            }
            let code = 0;
            for (const ref of refs) {
                try {
                    await this.service.removeNetwork(hostOf(command), ref, callerOf());
                    out.success(`${ref}: removed`);
                } catch (err) {
                    code = 1;
                    out.error(`Error: ${ref}: ${err instanceof Error ? err.message : err}`);
                }
            }
            return code;
        });
    }
}

class NetworksPruneProcessor extends DockerProcessor {
    command = 'prune';
    destructive = true;
    description = 'Removes the unused networks';
    requiredPermissions = [DockerPermissions.Admin];
    parameters = [hostParam, yesParam];
    /** Output v2: a confirm `Remove every unused network?`; declined: info `Nothing removed.`; a success `Removed <n> network(s)`. */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return this.guarded(out, async () => {
            this.service.assertWritable();
            if (!(await confirmed(command, out, 'Remove every unused network?'))) {
                out.info('Nothing removed.');
                return;
            }
            const r = await this.service.pruneNetworks(hostOf(command), callerOf());
            out.success(`Removed ${r.removed.length} network(s)`);
        });
    }
}

class NetworksProcessor extends DockerProcessor {
    command = 'networks';
    readOnly = true;
    description = 'Lists networks';
    aliases = ['network'];
    parameters = [hostParam, jsonParam];
    processors: ICliCommandProcessor[];
    constructor(service: DockerService) {
        super(service);
        this.processors = [new NetworksInspectProcessor(service), new NetworksCreateProcessor(service), new NetworksConnectProcessor(service), new NetworksDisconnectProcessor(service), new NetworksRmProcessor(service), new NetworksPruneProcessor(service)];
    }
    /** Output v2: a table Name, Driver, Scope, Subnets (tags), Containers (number), Stack; a row opens `docker networks inspect <name>`. */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return this.guarded(out, async () => {
            const result = await this.service.networks(hostOf(command));
            if (flag(command, 'json')) return printJson(out, result);
            out.table(
                result.networks.map((n) => [n.name, n.driver, n.scope, n.subnets, n.containers, n.stack ?? '']),
                [col.text('Name'), col.text('Driver'), col.text('Scope'), col.tags('Subnets'), col.number('Containers'), col.text('Stack')],
                { rowCommand: result.networks.map((n) => `docker networks inspect ${n.name}`) },
            );
        });
    }
}

// ---------------------------------------------------------------------------------------------------------------
// system
// ---------------------------------------------------------------------------------------------------------------

class SystemInfoProcessor extends DockerProcessor {
    command = 'info';
    readOnly = true;
    description = 'Shows the Docker engine';
    parameters = [hostParam, jsonParam];
    /** Output v2: a key-value Host, Engine, API version, OS, Kernel, Architecture, CPUs (number), Memory (bytes), Name, Storage driver, Root directory, Containers (`<running> running, <paused> paused, <stopped> stopped`), Images (number). */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return this.guarded(out, async () => {
            const i = await this.service.info(hostOf(command));
            if (flag(command, 'json')) return printJson(out, i);
            out.keyValue([
                { key: 'Host', value: i.host },
                { key: 'Engine', value: i.version },
                { key: 'API version', value: i.apiVersion },
                { key: 'OS', value: i.os },
                { key: 'Kernel', value: i.kernel },
                { key: 'Architecture', value: i.arch },
                { key: 'CPUs', value: { value: i.cpus, type: 'number' } },
                { key: 'Memory', value: { value: i.memoryBytes, type: 'bytes' } },
                { key: 'Name', value: i.name },
                { key: 'Storage driver', value: i.storageDriver },
                { key: 'Root directory', value: i.rootDir },
                { key: 'Containers', value: `${i.containers.running} running, ${i.containers.paused} paused, ${i.containers.stopped} stopped` },
                { key: 'Images', value: { value: i.images, type: 'number' } },
            ] as any);
        });
    }
}

class SystemDfProcessor extends DockerProcessor {
    command = 'df';
    readOnly = true;
    description = 'Shows the disk usage of Docker and what can be reclaimed';
    parameters = [hostParam, jsonParam];
    /** Output v2: a table Type (Images, Containers, Volumes, Build cache), Count (number), Size (bytes), Reclaimable (bytes). */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return this.guarded(out, async () => {
            const d = await this.service.df(hostOf(command));
            if (flag(command, 'json')) return printJson(out, d);
            out.table(
                [['Images', d.images], ['Containers', d.containers], ['Volumes', d.volumes], ['Build cache', d.buildCache]].map(([type, u]: any) => [type, u.count, u.sizeBytes, u.reclaimableBytes]),
                [col.text('Type'), col.number('Count'), col.bytes('Size'), col.bytes('Reclaimable')],
            );
        });
    }
}

class SystemEventsProcessor extends DockerProcessor {
    command = 'events';
    readOnly = true;
    description = 'Shows the recent Docker events (--follow keeps streaming)';
    parameters = [
        hostParam,
        new CliCommandParameterDescriptor('since', 'How far back: 30s, 10m, 1h, 1d (default 1h, at most 1d)', false, 'string', undefined, '1h'),
        new CliCommandParameterDescriptor('follow', 'Keep streaming new events until stopped', false, 'boolean', ['f']),
        jsonParam,
    ];
    /** Output v2: a table Time (datetime), Type, Action, Name (the name, else the short id), newest first; `--follow` then streams a table per batch (oldest first) until aborted. */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput, signal?: AbortSignal): Promise<number> {
        return this.guarded(out, async () => {
            const parsed = command.args?.since === undefined ? { seconds: 3600 } : sinceOf(command, this.service.clock);
            if (typeof parsed === 'string') return fail(out, parsed);
            const seconds = parsed.seconds ?? 3600;
            const columns = [col.datetime('Time'), col.text('Type'), col.text('Action'), col.text('Name')];
            const rows = (events: Array<{ time: string | null; type: string; action: string; name: string; id: string }>) => events.map((e) => [e.time, e.type, e.action, e.name || e.id.slice(0, 12)]);
            const result = await this.service.events(hostOf(command), { since: seconds, limit: 200 });
            if (flag(command, 'json')) return printJson(out, result);
            if (result.events.length === 0) out.info('No events.');
            else out.table(rows(result.events), columns);
            if (!flag(command, 'follow', 'f')) return;
            if (!command.interactive) return fail(out, '--follow needs a streaming terminal');
            const controller = new AbortController();
            signal?.addEventListener('abort', () => controller.abort(), { once: true });
            await this.service.followEvents(hostOf(command), 1, controller.signal, (events) => out.table(rows(events), columns)).catch((err) => {
                if (!controller.signal.aborted) throw err;
            });
        });
    }
}

class SystemProcessor extends DockerProcessor {
    command = 'system';
    readOnly = true;
    description = 'The Docker engine: info, disk usage, events';
    processors: ICliCommandProcessor[];
    constructor(service: DockerService) {
        super(service);
        this.processors = [new SystemInfoProcessor(service), new SystemDfProcessor(service), new SystemEventsProcessor(service)];
    }
    /** Output v2: a heading and a table of the sub-commands (Command (code), Description). */
    async handleOutputAsync(_command: CliProcessCommand, out: ICliOutput): Promise<number> {
        writeSubCommands(out, 'docker system', this.description, this.processors);
        return 0;
    }
}

// ---------------------------------------------------------------------------------------------------------------
// Registries
// ---------------------------------------------------------------------------------------------------------------

class RegistriesProcessor extends DockerProcessor {
    command = 'registries';
    readOnly = true;
    description = 'Lists the registry logins';
    aliases = ['registry'];
    requiredPermissions = [DockerPermissions.Admin];
    parameters = [jsonParam];
    /** Output v2: a table Server, Username, Added by, Updated (datetime); empty: info `No registries.` `--json`: the route's answer. */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return this.guarded(out, async () => {
            const result = this.service.registries();
            if (flag(command, 'json')) return printJson(out, result);
            if (result.registries.length === 0) {
                out.info('No registries.');
                return;
            }
            out.table(
                result.registries.map((r) => [r.server, r.username, r.addedBy, r.updatedAt]),
                [col.text('Server'), col.text('Username'), col.text('Added by', 'addedBy'), col.datetime('Updated')],
            );
        });
    }
}

class LoginProcessor extends DockerProcessor {
    command = 'login';
    readOnly = false;
    description = 'Saves the login to a private registry (the password is asked)';
    acceptsValue = true;
    valueRequired = true;
    requiredPermissions = [DockerPermissions.Admin];
    parameters = [hostParam, new CliCommandParameterDescriptor('username', 'The user name (asked when missing)', false, 'string')];
    /**
     * Output v2: asks the user name (when `--username` is missing) and the password (a password prompt), checks the login with the engine of the host and adds or
     * updates the entry: success `Logged in to <server> as <username>`. There is no flag that takes a password.
     */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return this.guarded(out, async () => {
            const [raw] = getPositionals(command);
            if (!raw) return fail(out, 'name a registry: docker login <server>');
            if (command.args?.password !== undefined) return fail(out, 'docker login has no --password flag: it asks for the password');
            const server = normalizeRegistryServer(raw);
            this.service.assertWritable();
            if (!out.interactive) return fail(out, 'docker login needs an interactive terminal');
            const given = command.args?.username;
            const username = typeof given === 'string' && given ? given : await out.input('Username');
            if (!username) return fail(out, 'a username is required');
            const password = await out.password('Password');
            if (!password) return fail(out, 'a password is required');
            if (this.service.registry(server)) await this.service.updateRegistry(hostOf(command), server, { username, password }, callerOf());
            else await this.service.addRegistry(hostOf(command), { server, username, password }, callerOf());
            out.success(`Logged in to ${server} as ${username}`);
        });
    }
}

class LogoutProcessor extends DockerProcessor {
    command = 'logout';
    readOnly = false;
    description = 'Removes the login to a registry';
    acceptsValue = true;
    valueRequired = true;
    requiredPermissions = [DockerPermissions.Admin];
    parameters = [yesParam];
    /** Output v2: a confirm `Remove the login to <server>?`; declined: info `Not removed.`; a success `Removed the login to <server>`. */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return this.guarded(out, async () => {
            const [raw] = getPositionals(command);
            if (!raw) return fail(out, 'name a registry: docker logout <server>');
            this.service.assertWritable();
            const found = this.service.registry(raw);
            if (!found) throw new DockerError(404, `no such registry: ${raw}`);
            if (!(await confirmed(command, out, `Remove the login to ${found.server}?`))) {
                out.info('Not removed.');
                return;
            }
            await this.service.removeRegistry(found.server, callerOf());
            out.success(`Removed the login to ${found.server}`);
        });
    }
}

// ---------------------------------------------------------------------------------------------------------------
// The root
// ---------------------------------------------------------------------------------------------------------------

class DockerRootProcessor extends DockerProcessor {
    command = 'docker';
    readOnly = true;
    description = 'Docker containers, images, stacks, volumes and networks';
    module = 'docker';
    icon = '🐳';
    requiredPermissions = [DockerPermissions.Read];
    documentation =
        'Manages the Docker hosts of the server through the Docker Engine API. Every command takes --host <name> (default local) and, where it prints data, --json. ' +
        'Containers can be hidden or protected and the plugin can be read-only (settings of the docker plugin).';
    processors: ICliCommandProcessor[];

    constructor(service: DockerService) {
        super(service);
        const actions = CONTAINER_ACTIONS.map((a) => new ActionProcessor(service, a));
        this.processors = [
            new HostsProcessor(service),
            new PsProcessor(service),
            new InspectProcessor(service),
            new LogsProcessor(service),
            new StatsProcessor(service),
            ...actions,
            new RmProcessor(service),
            new ExecProcessor(service),
            new RunProcessor(service),
            new CreateContainerProcessor(service),
            new UpdateProcessor(service),
            new ImagesProcessor(service),
            new PullProcessor(service),
            new RmiProcessor(service),
            new StacksProcessor(service),
            new VolumesProcessor(service),
            new NetworksProcessor(service),
            new RegistriesProcessor(service),
            new LoginProcessor(service),
            new LogoutProcessor(service),
            new SystemProcessor(service),
        ];
    }

    /**
     * Output v2: a heading `Docker`; the hosts as `docker hosts`; for the default host a key-value Engine, Containers
     * (`<running> running of <total>`), Images when it answers; then a table of the sub-commands (Command (code),
     * Description; a row opens the sub-command that needs no value).
     */
    async handleOutputAsync(_command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return this.guarded(out, async () => {
            out.heading('Docker', { icon: 'server' });
            const { hosts, readOnly } = await this.service.hosts();
            if (hosts.length === 0) {
                out.warning('No Docker host is configured: set endpoint in the docker settings.');
            } else {
                writeHosts(out, hosts);
                const local = hosts.find((h) => h.default);
                if (local?.reachable) {
                    const info = await this.service.info(local.name);
                    out.keyValue([
                        { key: 'Engine', value: info.version },
                        { key: 'Containers', value: `${info.containers.running} running of ${info.containers.total}` },
                        { key: 'Images', value: { value: info.images, type: 'number' } },
                        { key: 'Mode', value: readOnly ? 'read only' : 'read-write' },
                    ] as any);
                }
            }
            writeSubCommands(out, 'docker', 'Commands', this.processors);
        });
    }
}

/** The `docker` commands as a module. */
export function createDockerModule(service: DockerService): ICliModule {
    return new (class extends CliModule {
        static readonly installedPlugin = dockerInstalledPlugin;
        name = 'docker';
        version = '1.0.0';
        description = 'Docker containers, images, stacks, volumes and networks';
        icon = '🐳';
        processors: ICliCommandProcessor[] = [new DockerRootProcessor(service)];
    })();
}

export { DockerError };
