import { DockerError } from './engine';
import { DockerPermissions } from './controller';
import type { DockerService } from './service';

// The server's MCP tool shapes, repeated here so the plugin does not depend on @qodalis/server-node
// (mountPlugin registers `mcpProviders` with the server's MCP endpoint).
type PropertySchema = { type: 'string' | 'integer' | 'boolean' | 'array'; items?: { type: 'string' }; description?: string; default?: unknown };
type ToolResult = { text: string; structured?: Record<string, unknown>; isError: boolean };

/** An MCP tool of the Docker plugin (structurally the server's `McpTool`). */
export interface DockerMcpTool {
    name: string;
    description: string;
    inputSchema: { type: 'object'; properties: Record<string, PropertySchema>; required: string[]; additionalProperties: false };
    requiredPermissions: string[];
    annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
    call(args: Record<string, unknown>, context: { auth?: { userName?: string } }): Promise<ToolResult>;
}

const schema = (properties: Record<string, PropertySchema>, required: string[] = []): DockerMcpTool['inputSchema'] => ({ type: 'object', properties, required, additionalProperties: false });
const json = (value: Record<string, unknown>, text?: string): ToolResult => ({ text: text ?? JSON.stringify(value, null, 2), structured: value, isError: false });
const error = (message: string): ToolResult => ({ text: message, isError: true });

const hostProp = { host: { type: 'string' as const, description: 'The Docker host (default: local)' } };
const containerProp = { container: { type: 'string' as const, description: 'A container name, id or id prefix' } };
const optional = (value: unknown): string | undefined => (typeof value === 'string' && value ? value : undefined);

/**
 * Docker tools, the REST shapes as JSON: `docker_list_containers`, `docker_inspect_container`, `docker_logs`,
 * `docker_stats`, `docker_list_images`, `docker_list_stacks`, `docker_system_info` (`docker:read`), `docker_start`,
 * `docker_stop`, `docker_restart` (`docker:manage`) and `docker_exec` (`docker:exec`). No remove or prune tools.
 */
export class DockerMcpToolProvider {
    readonly name = 'docker';

    constructor(private readonly service: DockerService) {}

    getTools(): DockerMcpTool[] {
        const s = this.service;
        const guarded =
            (fn: (args: Record<string, unknown>, caller: { name?: string }) => Promise<ToolResult>) =>
            async (args: Record<string, unknown>, context: { auth?: { userName?: string } }) => {
                try {
                    const caller = { name: context.auth?.userName, signedIn: !!context.auth };
                    s.assertCaller(caller);
                    return await fn(args, caller);
                } catch (err) {
                    if (err instanceof DockerError) return error(err.message);
                    return error(err instanceof Error ? err.message : String(err));
                }
            };
        const action = (name: 'start' | 'stop' | 'restart') =>
            guarded(async (args, caller) => {
                const result = await s.containerAction(optional(args.host), String(args.container), name, caller);
                return json({ ...result }, `${name}: ${result.container.name} is ${result.container.state}`);
            });
        const lifecycle = (name: 'start' | 'stop' | 'restart', text: string): DockerMcpTool => ({
            name: `docker_${name}`,
            description: text,
            inputSchema: schema({ ...containerProp, ...hostProp }, ['container']),
            requiredPermissions: [DockerPermissions.Manage],
            // Stopping and restarting interrupt what runs in the container
            ...(name === 'start' ? {} : { annotations: { destructiveHint: true } }),
            call: action(name),
        });
        return [
            {
                name: 'docker_list_containers',
                description: 'The containers of a Docker host (all by default, or only the running ones), optionally of one compose stack',
                inputSchema: schema({ all: { type: 'boolean', description: 'Include stopped containers (default true)', default: true }, stack: { type: 'string', description: 'Only this compose stack' }, ...hostProp }),
                requiredPermissions: [DockerPermissions.Read],
                annotations: { readOnlyHint: true },
                call: guarded(async (args) => json({ ...(await s.listContainers(optional(args.host), { all: args.all !== false, stack: optional(args.stack) })) })),
            },
            {
                name: 'docker_inspect_container',
                description: 'A container in detail: command, environment (secret-looking values masked), mounts, networks, restart policy, exit code',
                inputSchema: schema({ ...containerProp, ...hostProp }, ['container']),
                requiredPermissions: [DockerPermissions.Read],
                annotations: { readOnlyHint: true },
                call: guarded(async (args) => json({ ...(await s.getContainer(optional(args.host), String(args.container))) })),
            },
            {
                name: 'docker_logs',
                description: 'The last lines of a container\'s log, oldest first',
                inputSchema: schema({ ...containerProp, tail: { type: 'integer', description: 'How many lines (1-2000, default 100)', default: 100 }, since: { type: 'string', description: 'Only lines after this ISO 8601 time' }, ...hostProp }, ['container']),
                requiredPermissions: [DockerPermissions.Read],
                annotations: { readOnlyHint: true },
                call: guarded(async (args) => {
                    const result = await s.logs(optional(args.host), String(args.container), { tail: typeof args.tail === 'number' ? args.tail : undefined, since: optional(args.since), timestamps: true });
                    return json({ ...result }, result.lines.map((l) => `${l.time ?? ''} ${l.stream === 'stderr' ? '[stderr] ' : ''}${l.text}`.trim()).join('\n') || 'No log lines');
                }),
            },
            {
                name: 'docker_stats',
                description: 'CPU, memory, network and block I/O of the running containers (or of the given ones)',
                inputSchema: schema({ containers: { type: 'array', items: { type: 'string' }, description: 'Container names or ids (default: every running container)' }, ...hostProp }),
                requiredPermissions: [DockerPermissions.Read],
                annotations: { readOnlyHint: true },
                call: guarded(async (args) => json({ ...(await s.stats(optional(args.host), Array.isArray(args.containers) ? (args.containers as string[]) : undefined)) })),
            },
            {
                name: 'docker_list_images',
                description: 'The images of a Docker host: tags, size, containers using them, dangling or not',
                inputSchema: schema({ ...hostProp }),
                requiredPermissions: [DockerPermissions.Read],
                annotations: { readOnlyHint: true },
                call: guarded(async (args) => json({ ...(await s.images(optional(args.host))) })),
            },
            {
                name: 'docker_list_stacks',
                description: 'The compose stacks of a Docker host (grouped by the compose project label) with their state',
                inputSchema: schema({ ...hostProp }),
                requiredPermissions: [DockerPermissions.Read],
                annotations: { readOnlyHint: true },
                call: guarded(async (args) => json({ ...(await s.stacks(optional(args.host))) })),
            },
            {
                name: 'docker_system_info',
                description: 'The Docker engine: version, OS, CPUs, memory, storage driver and the container and image counts',
                inputSchema: schema({ ...hostProp }),
                requiredPermissions: [DockerPermissions.Read],
                annotations: { readOnlyHint: true },
                call: guarded(async (args) => json({ ...(await s.info(optional(args.host))) })),
            },
            lifecycle('start', 'Start a container (nothing happens when it is running)'),
            lifecycle('stop', 'Stop a container (nothing happens when it is stopped)'),
            lifecycle('restart', 'Restart a container'),
            {
                name: 'docker_exec',
                description: 'Run a command inside a running container and return its output and exit code (not interactive; each stream is capped at 1 MB)',
                inputSchema: schema(
                    {
                        ...containerProp,
                        command: { type: 'array', items: { type: 'string' }, description: 'The command and its arguments, e.g. ["ls", "-la", "/app"]' },
                        user: { type: 'string', description: 'Run as this user' },
                        workdir: { type: 'string', description: 'Working directory' },
                        timeoutSeconds: { type: 'integer', description: 'Give up after this many seconds (1-300, default 30)', default: 30 },
                        ...hostProp,
                    },
                    ['container', 'command'],
                ),
                requiredPermissions: [DockerPermissions.Exec],
                annotations: { destructiveHint: true },
                call: guarded(async (args, caller) => {
                    const result = await s.exec(
                        optional(args.host),
                        String(args.container),
                        { command: args.command, user: optional(args.user), workdir: optional(args.workdir), timeoutSeconds: typeof args.timeoutSeconds === 'number' ? args.timeoutSeconds : undefined },
                        caller,
                    );
                    return { ...json({ ...result }, `exit code ${result.exitCode}\n${result.stdout}${result.stderr ? `\n[stderr]\n${result.stderr}` : ''}`), isError: result.exitCode !== 0 };
                }),
            },
        ];
    }
}
