import {
    QD_CONNECTION_NAME_PATTERN,
    CliCommandParameterDescriptor,
    CliCommandProcessor,
    QdConnectionError,
    CliPromptUnavailableError,
    QdSecretError,
    col,
    getPositionals,
    isSecretReference,
    secretReferenceName,
    type QdConfigValue,
    type QdConnectionTypeDescriptor,
    type CliProcessCommand,
    type ICliCommandProcessor,
    type ICliOutput,
} from '@qodalis/server-abstractions';
import { getQdCaller } from '../auth/qd-caller';
import { commandPermissionRefusal } from '../auth/command-permission';
import { CONNECTIONS_READ, CONNECTIONS_WRITE, connectionAuditEntry, type QdConnectionsApiOptions } from './connections-controller';

const fail = (out: ICliOutput, message: string): number => {
    out.error(`Error: ${message}`);
    return 1;
};
const text = (command: CliProcessCommand, name: string): string | undefined => (typeof command.args?.[name] === 'string' && command.args[name] ? (command.args[name] as string) : undefined);
const printable = (value: unknown): string => String(value ?? '').replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ');
const audit = (options: QdConnectionsApiOptions, event: string, details: string): void => {
    void options.audit?.(connectionAuditEntry(event, getQdCaller()?.userName ?? 'anonymous', details));
};
const nameParam = new CliCommandParameterDescriptor('name', 'The connection name', true, 'string');

/** The error of the service as one line. */
const serviceError = (out: ICliOutput, err: unknown): number => {
    if (err instanceof QdConnectionError) {
        return fail(out, printable(err.message));
    }
    if (err instanceof QdSecretError || err instanceof CliPromptUnavailableError) return fail(out, err.message);
    throw err;
};

/** The values of a repeated `--set key=value` (one text or a list). */
function setPairs(command: CliProcessCommand): Array<[string, string]> | string {
    const raw = command.args?.set;
    // `--set a=1 --set b=2` may arrive as a list; a terminal that keeps only the last `--set` still gets the rest as words after it (`--set a=1 b=2`)
    const extra = getPositionals(command).slice(1).filter((word) => word.includes('='));
    const list = [...(Array.isArray(raw) ? raw : typeof raw === 'string' ? [raw] : []), ...extra];
    const pairs: Array<[string, string]> = [];
    for (const item of list) {
        const text = String(item);
        const at = text.indexOf('=');
        if (at < 1) return `${printable(text)} is not key=value`;
        pairs.push([text.slice(0, at), text.slice(at + 1)]);
    }
    return pairs;
}

/** A typed value of a field from the text of `--set key=value` (`secret://name` points a secret field at a shared secret; empty clears). */
function fieldValue(d: QdConnectionTypeDescriptor | undefined, key: string, raw: string): QdConfigValue | { secretRef: string } | null {
    const f = d?.fields.find((x) => x.key === key);
    if (raw === '') return null;
    if (f?.type === 'secret' && isSecretReference(raw)) return { secretRef: secretReferenceName(raw) };
    if (f?.type === 'number') return Number.isNaN(Number(raw)) ? raw : Number(raw);
    if (f?.type === 'boolean') return raw === 'true' ? true : raw === 'false' ? false : raw;
    return raw;
}

type ConnectionsOptions = () => QdConnectionsApiOptions | undefined;

abstract class ConnectionsProcessor extends CliCommandProcessor {
    constructor(private readonly service: ConnectionsOptions) {
        super();
    }

    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        const options = this.service();
        if (!options) return fail(out, 'the connections service is not started yet');
        // The rule of the route, also when nothing ran the executor's check first (a terminal)
        const refusal = commandPermissionRefusal(this.requiredPermissions?.[0], options.allowAnonymous);
        if (refusal) return fail(out, refusal);
        return this.run(command, out, options);
    }

    protected abstract run(command: CliProcessCommand, out: ICliOutput, options: QdConnectionsApiOptions): Promise<number>;

    protected nameOf(command: CliProcessCommand, out: ICliOutput, usage: string): string | undefined {
        const name = text(command, 'name') ?? getPositionals(command)[0];
        if (!name) {
            fail(out, `usage: ${usage}`);
            return undefined;
        }
        if (!QD_CONNECTION_NAME_PATTERN.test(name)) {
            fail(out, `${printable(name)} is not a valid connection name`);
            return undefined;
        }
        return name;
    }

    /** The patch of `--set` pairs, with the secret fields named by `--ask` (and a required secret left out) asked without echo when the terminal can. */
    protected async patch(command: CliProcessCommand, out: ICliOutput, d: QdConnectionTypeDescriptor | undefined, asks: string[]): Promise<Record<string, QdConfigValue | { secretRef: string } | null> | undefined> {
        const pairs = setPairs(command);
        if (typeof pairs === 'string') {
            fail(out, pairs);
            return undefined;
        }
        const settings: Record<string, QdConfigValue | { secretRef: string } | null> = {};
        for (const [key, raw] of pairs) settings[key] = fieldValue(d, key, raw);
        for (const key of asks) {
            const f = d?.fields.find((x) => x.key === key);
            if (!f || f.type !== 'secret') {
                fail(out, `${printable(key)} is not a secret field of this type`);
                return undefined;
            }
            if (!out.interactive) {
                fail(out, `this terminal cannot ask for ${printable(key)}: pass --set ${printable(key)}=<value> (the terminal history keeps it)`);
                return undefined;
            }
            const value = await out.password(`${f.label ?? key}`);
            if (value) settings[key] = value;
        }
        return settings;
    }
}

const asksOf = (command: CliProcessCommand): string[] => {
    const raw = command.args?.ask;
    return (Array.isArray(raw) ? raw : typeof raw === 'string' ? [raw] : []).map(String).filter(Boolean);
};
const setParam = new CliCommandParameterDescriptor('set', 'A field: key=value (repeat it); secret://<name> points a secret field at a shared secret; key= clears the field', false, 'string');
const askParam = new CliCommandParameterDescriptor('ask', 'A secret field to ask for without echo (repeat it)', false, 'string');

class ConnectionsListProcessor extends ConnectionsProcessor {
    command = 'list';
    readOnly = true;
    description = 'Lists the connections: name, type, kind, origin and which one is the default of its kind';
    requiredPermissions = [CONNECTIONS_READ];
    parameters = [new CliCommandParameterDescriptor('kind', 'Only this kind (sql, redis, ...)', false, 'string')];
    async run(command: CliProcessCommand, out: ICliOutput, options: QdConnectionsApiOptions): Promise<number> {
        const result = options.connections.list({ ...(text(command, 'kind') ? { kind: text(command, 'kind') } : {}) });
        if (!result.items.length) {
            out.info('No connections.');
            return 0;
        }
        out.table(
            result.items.map((c) => [printable(c.name), c.type, c.kind, c.origin, c.isDefault ? 'default' : '', c.lastTest ? (c.lastTest.ok ? 'ok' : 'failed') : '', printable(c.description ?? '')]),
            [col.code('Name'), col.text('Type'), col.text('Kind'), col.text('Origin'), col.text('Default'), col.text('Last test'), col.text('Description')],
        );
        out.info(`${result.total} connection(s)`);
        return 0;
    }
}

class ConnectionsShowProcessor extends ConnectionsProcessor {
    command = 'show';
    readOnly = true;
    description = 'Shows a connection and where it is used (never a secret value)';
    requiredPermissions = [CONNECTIONS_READ];
    acceptsValue = true;
    parameters = [nameParam];
    async run(command: CliProcessCommand, out: ICliOutput, options: QdConnectionsApiOptions): Promise<number> {
        const name = this.nameOf(command, out, 'connections show <name>');
        if (!name) return 1;
        const c = options.connections.get(name);
        if (!c) return fail(out, `no connection ${printable(name)}`);
        const fields: Record<string, string> = {
            Name: printable(c.name),
            Type: c.type,
            Kind: c.kind,
            Origin: c.origin,
            Default: c.isDefault ? 'yes' : 'no',
            Version: String(c.version),
        };
        for (const [key, value] of Object.entries(c.settings)) fields[printable(key)] = printable(typeof value === 'string' ? value : JSON.stringify(value));
        for (const [key, s] of Object.entries(c.secrets)) fields[printable(key)] = s.isSet ? (s.secretRef ? `(shared secret ${printable(s.secretRef)})` : '(set)') : '(not set)';
        out.keyValue(fields);
        const uses = options.connections.usedBy(name);
        if (uses.length) {
            out.info('Used by:');
            out.list(uses.map((u) => (u.kind === 'setting' ? `setting ${u.provider}.${u.section}.${u.key}${u.requiresRestart ? ' (needs a restart)' : ''}` : u.kind === 'source' ? `source ${u.source}` : `plugin ${u.plugin}`)));
        }
        return 0;
    }
}

class ConnectionsAddProcessor extends ConnectionsProcessor {
    command = 'add';
    description = 'Creates a connection of a type (see `connections types`); the first of a kind becomes its default';
    requiredPermissions = [CONNECTIONS_WRITE];
    acceptsValue = true;
    parameters = [
        nameParam,
        new CliCommandParameterDescriptor('type', 'The connection type (postgres, redis, ...)', true, 'string'),
        new CliCommandParameterDescriptor('description', 'What the connection is for', false, 'string'),
        setParam,
        askParam,
        new CliCommandParameterDescriptor('default', 'Make it the default of its kind', false, 'boolean'),
    ];
    async run(command: CliProcessCommand, out: ICliOutput, options: QdConnectionsApiOptions): Promise<number> {
        const name = this.nameOf(command, out, 'connections add <name> --type <type> [--set key=value ...] [--default]');
        if (!name) return 1;
        const type = text(command, 'type');
        if (!type) return fail(out, 'give --type <type> (see `connections types`)');
        const d = options.connections.types().find((t) => t.id === type);
        try {
            const settings = await this.patch(command, out, d, asksOf(command));
            if (!settings) return 1;
            const record = await options.connections.create({ name, type, ...(text(command, 'description') ? { description: text(command, 'description') } : {}), settings, ...(command.args?.default === true ? { default: true } : {}) }, { caller: options.callerPerson?.() });
            audit(options, 'connections.create', record.name);
            out.success(`Created ${printable(record.name)}${record.isDefault ? ` (the default ${record.kind} connection)` : ''}.`);
            return 0;
        } catch (err) {
            return serviceError(out, err);
        }
    }
}

class ConnectionsSetProcessor extends ConnectionsProcessor {
    command = 'set';
    description = 'Changes fields of a connection: a field left out stays, key= clears it';
    requiredPermissions = [CONNECTIONS_WRITE];
    acceptsValue = true;
    parameters = [nameParam, new CliCommandParameterDescriptor('description', 'What the connection is for', false, 'string'), setParam, askParam];
    async run(command: CliProcessCommand, out: ICliOutput, options: QdConnectionsApiOptions): Promise<number> {
        const name = this.nameOf(command, out, 'connections set <name> --set key=value ...');
        if (!name) return 1;
        const current = options.connections.get(name);
        if (!current) return fail(out, `no connection ${printable(name)}`);
        const d = options.connections.types().find((t) => t.id === current.type);
        try {
            const settings = await this.patch(command, out, d, asksOf(command));
            if (!settings) return 1;
            const description = typeof command.args?.description === 'string' ? command.args.description : undefined;
            if (!Object.keys(settings).length && description === undefined) return fail(out, 'nothing to change: give --set key=value');
            const { restartNeeded } = await options.connections.update(name, { ...(description !== undefined ? { description } : {}), settings }, current.version, options.callerPerson?.());
            audit(options, 'connections.update', name);
            out.success(`Updated ${printable(name)}.`);
            if (restartNeeded.length) out.warning(`${restartNeeded.length} setting(s) that use it need a restart to take it.`);
            return 0;
        } catch (err) {
            return serviceError(out, err);
        }
    }
}

class ConnectionsRmProcessor extends ConnectionsProcessor {
    command = 'rm';
    destructive = true;
    description = 'Deletes a connection (refused while a setting or source uses it, unless --force)';
    requiredPermissions = [CONNECTIONS_WRITE];
    acceptsValue = true;
    parameters = [nameParam, new CliCommandParameterDescriptor('force', 'Delete although it is used', false, 'boolean')];
    async run(command: CliProcessCommand, out: ICliOutput, options: QdConnectionsApiOptions): Promise<number> {
        const name = this.nameOf(command, out, 'connections rm <name> [--force]');
        if (!name) return 1;
        try {
            const uses = options.connections.usedBy(name).length;
            if (!(await options.connections.delete(name, { force: command.args?.force === true }))) return fail(out, `no connection ${printable(name)}`);
            audit(options, 'connections.delete', uses ? `${name} (forced, used by ${uses})` : name);
            out.success(`Deleted ${printable(name)}.`);
            return 0;
        } catch (err) {
            if (err instanceof QdConnectionError && err.code === 'in_use') return fail(out, `${printable(name)} is used by ${err.usedBy?.length ?? 0} setting(s) or source(s): add --force to delete it anyway`);
            return serviceError(out, err);
        }
    }
}

class ConnectionsTestProcessor extends ConnectionsProcessor {
    command = 'test';
    readOnly = true;
    description = 'Tries a connection: with its plugin\'s driver, else only whether the host answers';
    requiredPermissions = [CONNECTIONS_WRITE];
    acceptsValue = true;
    parameters = [nameParam];
    async run(command: CliProcessCommand, out: ICliOutput, options: QdConnectionsApiOptions): Promise<number> {
        const name = this.nameOf(command, out, 'connections test <name>');
        if (!name) return 1;
        try {
            const result = await options.connections.test(name);
            audit(options, 'connections.test', name);
            const detail = `${result.message ? ` ${printable(result.message)}` : ''}${result.serverVersion ? ` (server ${printable(result.serverVersion)})` : ''} [${result.latencyMs} ms]`;
            if (!result.ok) return fail(out, `${printable(name)} failed:${detail}`);
            if (result.level === 'reachable') out.warning(`${printable(name)} is reachable.${detail}`);
            else out.success(`${printable(name)} works.${detail}`);
            return 0;
        } catch (err) {
            return serviceError(out, err);
        }
    }
}

class ConnectionsDefaultProcessor extends ConnectionsProcessor {
    command = 'default';
    description = 'Makes a connection the default of its kind';
    requiredPermissions = [CONNECTIONS_WRITE];
    acceptsValue = true;
    parameters = [nameParam];
    async run(command: CliProcessCommand, out: ICliOutput, options: QdConnectionsApiOptions): Promise<number> {
        const name = this.nameOf(command, out, 'connections default <name>');
        if (!name) return 1;
        try {
            await options.connections.setDefault(name);
            audit(options, 'connections.default', name);
            out.success(`${printable(name)} is the default ${options.connections.get(name)?.kind ?? ''} connection.`);
            return 0;
        } catch (err) {
            return serviceError(out, err);
        }
    }
}

class ConnectionsTypesProcessor extends ConnectionsProcessor {
    command = 'types';
    readOnly = true;
    description = 'Lists the connection types and their fields (a field marked * is a secret)';
    requiredPermissions = [CONNECTIONS_READ];
    async run(_command: CliProcessCommand, out: ICliOutput, options: QdConnectionsApiOptions): Promise<number> {
        out.table(
            options.connections.types().map((t) => [t.id, t.title, t.kind, t.fields.map((f) => `${f.key}${f.type === 'secret' ? '*' : ''}${f.validation?.required ? ' (required)' : ''}`).join(', '), options.connections.testable(t.id) ? 'yes' : 'host only']),
            [col.code('Type'), col.text('Title'), col.text('Kind'), col.text('Fields'), col.text('Testable')],
        );
        return 0;
    }
}

/**
 * `connections`: list, show, add, set, rm, test, default and types. Each sub-command needs the permission of its API route and no output carries
 * a secret value. A secret field comes with `--set key=value` or, in an interactive terminal, `--ask key` (no echo).
 */
export class CliConnectionsCommandProcessor extends CliCommandProcessor {
    command = 'connections';
    description = 'Connections to databases, Redis and other systems that settings and plugins pick by name';
    module = 'connections';
    icon = '🔌';
    processors: ICliCommandProcessor[];
    private readonly list: ConnectionsListProcessor;

    constructor(options: ConnectionsOptions) {
        super();
        this.list = new ConnectionsListProcessor(options);
        this.processors = [
            this.list,
            new ConnectionsShowProcessor(options),
            new ConnectionsAddProcessor(options),
            new ConnectionsSetProcessor(options),
            new ConnectionsRmProcessor(options),
            new ConnectionsTestProcessor(options),
            new ConnectionsDefaultProcessor(options),
            new ConnectionsTypesProcessor(options),
        ];
    }

    /** Without a sub-command: the list (the root has no permission of its own, so it is checked here). */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return this.list.handleOutputAsync(command, out);
    }
}
