import {
    CLI_SECRET_NAME_PATTERN,
    CliCommandParameterDescriptor,
    CliCommandProcessor,
    CliSecretError,
    CliPromptUnavailableError,
    col,
    getPositionals,
    type CliProcessCommand,
    type ICliCommandProcessor,
    type ICliOutput,
} from '@qodalis/cli-server-abstractions';
import { getCliCaller } from '../auth/cli-caller';
import { commandPermissionRefusal } from '../auth/command-permission';
import { SECRETS_ADMIN, SECRETS_READ, SECRETS_REVEAL, SECRETS_WRITE, secretAuditEntry, type CliSecretsApiOptions } from './secrets-controller';

const fail = (out: ICliOutput, message: string): number => {
    out.error(`Error: ${message}`);
    return 1;
};
const text = (command: CliProcessCommand, name: string): string | undefined => (typeof command.args?.[name] === 'string' && command.args[name] ? (command.args[name] as string) : undefined);
const intArg = (command: CliProcessCommand, name: string, fallback: number, max: number): number => {
    const raw = command.args?.[name];
    const n = typeof raw === 'number' ? raw : typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : NaN;
    return Number.isInteger(n) && n >= 1 && n <= max ? n : fallback;
};
const printable = (value: unknown): string => String(value ?? '').replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ');
const audit = (options: CliSecretsApiOptions, event: string, details: string): void => {
    void options.audit?.(secretAuditEntry(event, getCliCaller()?.userName ?? 'anonymous', details));
};
/** The error of the vault as one line. */
const vaultError = (out: ICliOutput, err: unknown): number => {
    if (err instanceof CliSecretError || err instanceof CliPromptUnavailableError) return fail(out, err.message);
    throw err;
};
const nameOf = (command: CliProcessCommand, out: ICliOutput, usage: string): string | undefined => {
    const name = text(command, 'name') ?? getPositionals(command)[0];
    if (!name) {
        fail(out, `usage: ${usage}`);
        return undefined;
    }
    if (!CLI_SECRET_NAME_PATTERN.test(name)) {
        fail(out, `${printable(name)} is not a valid secret name`);
        return undefined;
    }
    return name;
};
const nameParam = new CliCommandParameterDescriptor('name', 'The secret name', true, 'string');

/** The vault, once it started (the command is registered before the settings store settles). */
type VaultOptions = () => CliSecretsApiOptions | undefined;

abstract class SecretsProcessor extends CliCommandProcessor {
    constructor(private readonly vault: VaultOptions) {
        super();
    }

    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        const options = this.vault();
        if (!options) return fail(out, 'the secrets vault is not started yet');
        // The rule of the route, also when nothing ran the executor's check first (a terminal)
        const refusal = commandPermissionRefusal(this.requiredPermissions?.[0], options.allowAnonymous);
        if (refusal) return fail(out, refusal);
        return this.run(command, out, options);
    }

    protected abstract run(command: CliProcessCommand, out: ICliOutput, options: CliSecretsApiOptions): Promise<number>;
}

class SecretsListProcessor extends SecretsProcessor {
    command = 'list';
    description = 'Lists the secrets: names, owners and state, never values';
    requiredPermissions = [SECRETS_READ];
    parameters = [
        new CliCommandParameterDescriptor('owner', 'Only the secrets of this plugin (`none`: the shared ones)', false, 'string'),
        new CliCommandParameterDescriptor('q', 'Only names or descriptions containing this text', false, 'string'),
        new CliCommandParameterDescriptor('page', 'Page, from 1', false, 'number', undefined, 1),
        new CliCommandParameterDescriptor('size', 'Rows per page (1 to 100)', false, 'number', undefined, 20),
    ];
    async run(command: CliProcessCommand, out: ICliOutput, options: CliSecretsApiOptions): Promise<number> {
        const owner = text(command, 'owner');
        const result = await options.secrets.list({
            page: intArg(command, 'page', 1, 1_000_000),
            size: intArg(command, 'size', 20, 100),
            ...(text(command, 'q') ? { q: text(command, 'q') } : {}),
            ...(owner !== undefined ? { owner: owner === 'none' ? null : owner } : {}),
        });
        if (!result.items.length) {
            out.info('No secrets.');
            return 0;
        }
        out.table(
            result.items.map((s) => [printable(s.name), s.owner ?? '(shared)', s.managed ? 'yes' : '', s.version, s.rotatedAt, s.readable ? '' : `unreadable (needs ${s.kid})`, printable(s.description ?? '')]),
            [col.code('Name'), col.text('Owner'), col.text('Managed'), col.number('Version'), col.text('Rotated'), col.text('State'), col.text('Description')],
        );
        out.info(`${result.total} secret(s)`);
        return 0;
    }
}

class SecretsStatusProcessor extends SecretsProcessor {
    command = 'status';
    description = 'The vault: where the master key comes from, unreadable secrets, plain-text settings';
    requiredPermissions = [SECRETS_READ];
    async run(_command: CliProcessCommand, out: ICliOutput, options: CliSecretsApiOptions): Promise<number> {
        const s = options.secrets.status();
        const plain = await options.plainTextSettings();
        out.keyValue({
            Backend: options.backend ?? 'file',
            'Key source': s.keySource,
            'Key id': s.kid ?? '(none yet)',
            'Previous keys': s.previousKids.join(', ') || '(none)',
            Writable: s.writable ? 'yes' : 'no',
            Unreadable: String(s.unreadable),
            'Need a rekey': String(s.needsRekey),
            'Plain-text settings': String(plain.length),
        });
        if (s.keySource === 'generated') out.warning('The master key is kept in secrets.key next to the data it protects: set QCLI_SECRETS_KEY to keep it elsewhere.');
        if (!s.writable) out.warning('The vault is read-only: set QCLI_SECRETS_KEY.');
        if (s.unreadable) out.warning(`${s.unreadable} secret(s) cannot be read with this server's keys (QCLI_SECRETS_KEY_PREVIOUS may hold the key they need).`);
        return 0;
    }
}

class SecretsSetProcessor extends SecretsProcessor {
    command = 'set';
    description = 'Creates or replaces a secret; asks for the value without echoing it';
    requiredPermissions = [SECRETS_WRITE];
    acceptsValue = true;
    parameters = [
        nameParam,
        new CliCommandParameterDescriptor('description', 'What the secret is for', false, 'string'),
        new CliCommandParameterDescriptor('value', 'The value; WARNING: the terminal history keeps it. Leave it out to be asked without echo', false, 'string'),
    ];
    async run(command: CliProcessCommand, out: ICliOutput, options: CliSecretsApiOptions): Promise<number> {
        const name = nameOf(command, out, 'secrets set <name> [--description <text>]');
        if (!name) return 1;
        const existing = await options.secrets.describe(name);
        if (existing?.managed) return fail(out, `${printable(name)} is managed by the server: change the setting or connection it belongs to`);
        try {
            let value = typeof command.args?.value === 'string' ? command.args.value : undefined;
            if (value === undefined) {
                if (!out.interactive) return fail(out, 'this terminal cannot ask for the value: pass --value (the terminal history keeps it)');
                value = await out.password(`Value of ${printable(name)}`);
                if (!value) return fail(out, 'no value given');
            }
            const description = text(command, 'description');
            await options.secrets.set(name, value, description !== undefined ? { description } : {});
        } catch (err) {
            return vaultError(out, err);
        }
        audit(options, existing ? 'secrets.set' : 'secrets.create', name);
        out.success(`${existing ? 'Replaced' : 'Created'} ${printable(name)}.`);
        return 0;
    }
}

class SecretsRmProcessor extends SecretsProcessor {
    command = 'rm';
    description = 'Deletes a secret (refused while a setting or connection uses it, unless --force)';
    requiredPermissions = [SECRETS_WRITE];
    acceptsValue = true;
    parameters = [nameParam, new CliCommandParameterDescriptor('force', 'Delete although it is used', false, 'boolean')];
    async run(command: CliProcessCommand, out: ICliOutput, options: CliSecretsApiOptions): Promise<number> {
        const name = nameOf(command, out, 'secrets rm <name> [--force]');
        if (!name) return 1;
        const existing = await options.secrets.describe(name);
        if (!existing) return fail(out, `no secret ${printable(name)}`);
        if (existing.managed) return fail(out, `${printable(name)} is managed by the server: it is removed with the setting or connection it belongs to`);
        const uses = options.usedBy(name);
        if (uses.length && command.args?.force !== true) return fail(out, `${printable(name)} is used by ${uses.length} setting(s) or connection(s): add --force to delete it anyway`);
        try {
            await options.secrets.delete(name);
        } catch (err) {
            return vaultError(out, err);
        }
        audit(options, 'secrets.delete', uses.length ? `${name} (forced, used by ${uses.length})` : name);
        out.success(`Deleted ${printable(name)}.`);
        return 0;
    }
}

class SecretsRevealProcessor extends SecretsProcessor {
    command = 'reveal';
    description = 'Shows the value of a secret (needs a reason; audited)';
    requiredPermissions = [SECRETS_REVEAL];
    acceptsValue = true;
    parameters = [nameParam, new CliCommandParameterDescriptor('reason', 'Why the value is needed (3 to 200 characters)', true, 'string')];
    async run(command: CliProcessCommand, out: ICliOutput, options: CliSecretsApiOptions): Promise<number> {
        const name = nameOf(command, out, 'secrets reveal <name> --reason <text>');
        if (!name) return 1;
        const reason = (text(command, 'reason') ?? '').trim();
        if (reason.length < 3 || reason.length > 200) return fail(out, 'give --reason <text>: 3 to 200 characters');
        const info = await options.secrets.describe(name);
        if (!info) return fail(out, `no secret ${printable(name)}`);
        const value = await options.secrets.get(name);
        if (value === undefined) return fail(out, `${printable(name)} cannot be read with this server's keys (it needs ${info.kid})`);
        audit(options, 'secrets.reveal', `${name}: ${reason}`);
        out.text(value);
        return 0;
    }
}

class SecretsMigrateProcessor extends SecretsProcessor {
    command = 'migrate';
    description = 'Moves the secret settings that hold plain text into the vault (safe to repeat)';
    requiredPermissions = [SECRETS_ADMIN];
    async run(_command: CliProcessCommand, out: ICliOutput, options: CliSecretsApiOptions): Promise<number> {
        try {
            const result = await options.migrate();
            audit(options, 'secrets.migrate', `${result.moved} moved, ${result.failed} failed`);
            if (result.failed) out.warning(`${result.moved} setting(s) moved, ${result.failed} failed (see the server log).`);
            else out.success(`${result.moved} setting(s) moved into the vault.`);
            return result.failed ? 1 : 0;
        } catch (err) {
            return vaultError(out, err);
        }
    }
}

class SecretsRekeyProcessor extends SecretsProcessor {
    command = 'rekey';
    description = 'Wraps the data keys of the secrets under the current master key (values are not re-encrypted)';
    requiredPermissions = [SECRETS_ADMIN];
    async run(_command: CliProcessCommand, out: ICliOutput, options: CliSecretsApiOptions): Promise<number> {
        try {
            const result = await options.secrets.rekey();
            audit(options, 'secrets.rekey', `${result.rewrapped} re-wrapped, ${result.unreadable} unreadable`);
            out.success(`${result.rewrapped} secret(s) re-wrapped${result.unreadable ? `, ${result.unreadable} unreadable (their key is not known)` : ''}.`);
            return 0;
        } catch (err) {
            return vaultError(out, err);
        }
    }
}

/**
 * `secrets`: list, status, set, rm, reveal, migrate and rekey. Each sub-command needs the permission of its API route; only
 * `reveal` prints a value. `set` asks for the value without echo when the terminal can; otherwise `--value` (the history keeps it).
 */
export class CliSecretsCommandProcessor extends CliCommandProcessor {
    command = 'secrets';
    description = 'Encrypted secrets that settings and connections refer to (the secrets vault)';
    module = 'secrets';
    icon = '🔐';
    processors: ICliCommandProcessor[];
    private readonly status: SecretsStatusProcessor;

    constructor(options: VaultOptions) {
        super();
        this.status = new SecretsStatusProcessor(options);
        this.processors = [
            new SecretsListProcessor(options),
            this.status,
            new SecretsSetProcessor(options),
            new SecretsRmProcessor(options),
            new SecretsRevealProcessor(options),
            new SecretsMigrateProcessor(options),
            new SecretsRekeyProcessor(options),
        ];
    }

    /** Without a sub-command: the status (the root has no permission of its own, so it is checked here). */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return this.status.handleOutputAsync(command, out);
    }
}
