import { QD_UPDATES_READ_PERMISSION, CliCommandProcessor, CliProcessCommand, col, getQdCaller, type QdUpdateItem, type QdUpdatesResult, type ICliCommandProcessor, type ICliOutput } from '@qodalis/server-abstractions';
import { canReadUpdates } from '../controllers/updates-controller';
import type { UpdateCheckerApi } from '../services/update-checker';
import { SERVER_PLUGIN_PLATFORM } from '../services/server-plugin-marketplace';
import { json, jsonParam } from './admin-output';

/** `dashboard` -> `Console plugin`, `server` -> `server plugin`, `core` -> `server`. */
function kindText(item: QdUpdateItem): string {
    if (item.kind === 'core') return 'server';
    return item.kind === 'server' ? 'server plugin' : 'Console plugin';
}

/** The command that updates it here, or null (updated in code). */
function updateCommand(item: QdUpdateItem): string | null {
    if (!item.canUpdate || item.source !== 'marketplace') return null;
    return item.kind === 'server' ? `admin plugins update ${item.name}` : `admin console update ${item.name}`;
}

/** How to update it: the command, else this platform's install command, else why it cannot be updated here. */
function howText(item: QdUpdateItem): string {
    return updateCommand(item) ?? item.install?.[SERVER_PLUGIN_PLATFORM] ?? item.reason ?? 'update in code';
}

/** The `updates:read` (or `plugins:install`) check of `GET /updates`; an error text when refused. */
function refused(): string | undefined {
    const caller = getQdCaller();
    if (caller && !canReadUpdates(caller.permissions)) return `Error: forbidden: missing permission ${QD_UPDATES_READ_PERMISSION}`;
    return undefined;
}

/**
 * The result: a key-value Last checked (datetime), Updates (number); the last check's error as a callout; a table
 * Kind, Name, Package, Current, Latest, Update with (each row that can be updated here opens its update command), or
 * a success line; action Check now.
 */
function writeResult(result: QdUpdatesResult, out: ICliOutput): void {
    const items = [...result.serverPlugins, ...result.consolePlugins, ...result.codePlugins, ...(result.server?.updateAvailable ? [result.server] : [])];
    out.keyValue([
        { key: 'Last checked', value: result.checkedAt ?? 'never', type: result.checkedAt ? 'datetime' : undefined },
        { key: 'Updates', value: result.count, type: 'number' },
        ...(result.checking ? [{ key: 'Checking', value: true, type: 'bool' as const }] : []),
    ]);
    if (result.error) out.callout('warning', result.error, { title: 'The last check failed' });
    if (items.length) {
        out.table(
            items.map((i) => [kindText(i), i.name, i.package, i.current, i.latest, howText(i)]),
            [col.text('Kind'), col.text('Name'), col.text('Package'), col.text('Current'), col.text('Latest'), col.code('Update with')],
            { rowCommand: items.map(updateCommand) },
        );
    } else if (result.checkedAt) {
        out.success('Everything is up to date.');
    } else {
        out.info('Not checked yet: admin updates check asks the plugin store now.');
    }
    out.actions([{ label: 'Check now', command: 'admin updates check' }]);
}

class AdminUpdatesCheckProcessor extends CliCommandProcessor {
    command = 'check';
    readOnly = true;
    description = 'Checks the plugin store (and npm for the server package) for updates now, then lists them';
    parameters = [jsonParam];

    constructor(private readonly checker: UpdateCheckerApi) {
        super();
    }

    /** Output v2: a progress `Checking for updates ...` done with `Checked.`, then the result as `admin updates`. */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        const denied = refused();
        if (denied) {
            out.error(denied);
            return 1;
        }
        const quiet = !!command.args?.json;
        const progress = quiet ? undefined : out.progress('Checking for updates ...');
        let result: QdUpdatesResult;
        try {
            result = await this.checker.check();
        } catch (err) {
            const text = `Error: ${(err as Error)?.message ?? 'update check failed'}`;
            if (progress) progress.fail(text);
            else out.error(text);
            return 1;
        }
        progress?.done('Checked.');
        if (quiet) out.text(json(result));
        else writeResult(result, out);
        return 0;
    }
}

/**
 * `admin updates [check]`: the available updates of server and Console plugins (plugin store installs, plugins added
 * in code) and the server package, as the Console's Updates tab; `updates:read` or `plugins:install` on a protected
 * server, like `GET /api/v1/qd/updates`.
 */
export class AdminUpdatesProcessor extends CliCommandProcessor {
    command = 'updates';
    readOnly = true;
    description = 'The available updates: server and Console plugins, plugins added in code, the server package; updates check checks now';
    parameters = [jsonParam];
    processors: ICliCommandProcessor[];
    examples = [
        { command: 'admin updates', description: 'The last check' },
        { command: 'admin updates check', description: 'Check now' },
    ];

    constructor(private readonly checker: UpdateCheckerApi) {
        super();
        this.processors = [new AdminUpdatesCheckProcessor(checker)];
    }

    /** Output v2: the last check's result (see {@link writeResult}). `--json`: the result as `GET /updates`. */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        const denied = refused();
        if (denied) {
            out.error(denied);
            return 1;
        }
        const result = await this.checker.current();
        if (command.args?.json) out.text(json(result));
        else writeResult(result, out);
        return 0;
    }
}
