import {
    QD_SERVER_RESTART_PERMISSION,
    CliCommandParameterDescriptor,
    CliCommandProcessor,
    CliProcessCommand,
    QdServerRestartStatus,
    getQdCaller,
    hasQdPermission,
    col,
    ICliCommandProcessor,
    ICliOutput,
    IQdServerRestart,
} from '@qodalis/server-abstractions';

const jsonParam = new CliCommandParameterDescriptor('json', 'Print the result as JSON', false, 'boolean');

/**
 * The pending changes: a table Change, Source, Since (datetime) under a heading with their count, or a text when there
 * are none.
 */
function writePending(status: QdServerRestartStatus, out: ICliOutput): void {
    if (status.pending.length === 0) return out.text('No changes are waiting for a restart.');
    out.heading(`${status.pending.length} change(s) take effect after a restart`, { level: 2, icon: 'refresh' });
    out.table(
        status.pending.map((p) => [p.description, p.source, p.since]),
        [col.text('Change'), col.text('Source'), col.datetime('Since')],
    );
}

/** How the server restarts. */
function modeText(status: QdServerRestartStatus): string {
    if (!status.supported) return `not supported (${status.reason ?? 'no mode'})`;
    const how =
        status.mode === 'exit'
            ? `exits for ${status.supervisor ?? 'the supervisor'} to start it again`
            : status.mode === 'self'
              ? 'starts itself again'
              : "the host's handler";
    return `${status.mode} (${how})`;
}

class AdminRestartStatusProcessor extends CliCommandProcessor {
    command = 'status';
    readOnly = true;
    description = 'Whether the server can restart itself, how, since when it runs, and the changes waiting for a restart';
    parameters = [jsonParam];

    constructor(private readonly restart: IQdServerRestart) {
        super();
    }

    /** Output v2: a key-value Running since (datetime), Mode, Supported (bool); the pending changes; action Restart when some wait. */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<void> {
        const status = this.restart.status();
        if (command.args?.json) return out.text(JSON.stringify(status, null, 2));
        out.keyValue([
            { key: 'Running since', value: status.startedAt, type: 'datetime' },
            { key: 'Mode', value: modeText(status) },
            { key: 'Supported', value: status.supported, type: 'bool' },
        ]);
        writePending(status, out);
        if (status.supported && status.pending.length) out.actions([{ label: 'Restart', command: 'admin restart' }]);
    }
}

/**
 * `admin restart [--yes] [--reason <text>]`: restarts the server (`server:restart`) after a confirm (`--yes` / `-y`
 * answers it; a request that cannot answer prompts needs it). `admin restart status` needs only `admin:access`.
 */
export class AdminRestartProcessor extends CliCommandProcessor {
    command = 'restart';
    destructive = true;
    description = 'Restarts the server after a confirm (--yes skips it; needs server:restart); restart status shows the changes waiting for it';
    parameters = [
        new CliCommandParameterDescriptor('yes', 'Restart without asking', false, 'boolean', ['y']),
        new CliCommandParameterDescriptor('reason', 'Why, kept in the audit log', false, 'string'),
    ];
    examples = [
        { command: 'admin restart', description: 'What is pending, then asks to restart' },
        { command: 'admin restart --yes --reason "apply CORS"', description: 'Restart now' },
        { command: 'admin restart status', description: 'Mode, supervisor, start time, pending changes' },
    ];
    processors: ICliCommandProcessor[];

    constructor(private readonly restart: IQdServerRestart) {
        super();
        this.processors = [new AdminRestartStatusProcessor(restart)];
    }

    /**
     * Output v2: the pending changes (see `restart status`), a key-value Mode, then the confirm `Restart the server
     * now?` (flag `yes`); a callout warning when restarting.
     */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        const status = this.restart.status();
        const caller = getQdCaller();
        // Checked here, not as requiredPermissions: `admin restart status` needs only admin:access
        if (caller && !hasQdPermission(caller.permissions, QD_SERVER_RESTART_PERMISSION)) {
            out.error(`Error: forbidden: missing permission ${QD_SERVER_RESTART_PERMISSION}`);
            return 1;
        }
        if (!status.supported) {
            out.error(`Error: restart not supported: ${status.reason}`);
            writePending(status, out);
            return 1;
        }
        writePending(status, out);
        out.keyValue([{ key: 'Mode', value: modeText(status) }]);
        const yes = command.args?.y === true || command.args?.y === 'true' || (await out.confirm('Restart the server now?', { flag: 'yes' }));
        if (!yes) {
            out.info('Not restarted.');
            return 0;
        }
        const reason = command.args?.reason;
        try {
            const result = await this.restart.restart({
                ...(typeof reason === 'string' && reason.trim() ? { reason: reason.trim() } : {}),
                ...(caller ? { actor: { userId: caller.userId, userName: caller.userName } } : {}),
                via: 'command',
            });
            const applied = result.pending.length ? ` to apply ${result.pending.length} pending change(s)` : '';
            out.callout('warning', 'The connection drops and comes back once it runs again.', { title: `Restarting the server${applied} (${status.mode} mode)` });
            return 0;
        } catch (err) {
            out.error(`Error: ${(err as Error)?.message ?? err}`);
            return 1;
        }
    }
}
