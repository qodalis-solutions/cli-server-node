import * as fs from 'node:fs';
import * as path from 'node:path';
import {
    CLI_SECRET_MAX_LARGE_BYTES,
    CLI_SECRET_ON_EXPIRY,
    CLI_SECRET_STATUSES,
    CLI_SECRET_TYPES,
    CliCommandParameterDescriptor,
    CliCommandProcessor,
    CliSecretError,
    CliPromptUnavailableError,
    SecretFieldsError,
    col,
    getPositionals,
    isValidSecretName,
    type CliProcessCommand,
    type CliSecretInfo,
    type CliSecretPut,
    type CliSecretStatus,
    type CliSecretType,
    type ICliCommandProcessor,
    type ICliOutput,
} from '@qodalis/cli-server-abstractions';
import { SECRET_GENERATE_KINDS, generateSecret, type SecretGenerateKind, type SecretGenerateOptions } from './secret-generate';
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
const flag = (command: CliProcessCommand, name: string): boolean => command.args?.[name] === true || command.args?.[name] === 'true';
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
    if (!isValidSecretName(name)) {
        fail(out, `${printable(name)} is not a valid secret name`);
        return undefined;
    }
    return name;
};
const nameParam = new CliCommandParameterDescriptor('name', 'The secret name (a path such as prod/db/password)', true, 'string');
const jsonParam = new CliCommandParameterDescriptor('json', 'Print the answer as JSON (what the API answers)', false, 'boolean');

/** What a list or version row says about a secret's fields. */
const fieldsText = (names: readonly string[]): string => (names.length ? names.join(', ') : '');

/** A secret as the JSON of `--json`: the metadata the API lists, never a value. */
const infoJson = (info: CliSecretInfo, uses: { settings: number; connections: number }) => ({ ...info, usedBy: uses });
const counts = (options: CliSecretsApiOptions, name: string) => {
    const uses = options.usedBy(name);
    return { settings: uses.filter((u) => u.kind === 'setting').length, connections: uses.filter((u) => u.kind === 'connection').length };
};

/** A file the commands read a value from: a name inside `<dataDir>/secrets-input`, never a path elsewhere on the server. */
function readInputFile(options: CliSecretsApiOptions, name: string): Buffer {
    const dir = options.inputDir;
    if (!dir) throw new CliSecretError('invalid', 'reading a file is not available on this server');
    if (!name || path.isAbsolute(name) || name.split(/[\\/]/).includes('..') || name.includes('\0')) {
        throw new CliSecretError('invalid', 'the file is a name inside the secrets-input folder of the data folder (no absolute path, no ..)');
    }
    const base = fs.existsSync(dir) ? fs.realpathSync(dir) : undefined;
    const file = base ? path.join(base, name) : undefined;
    if (!base || !file || !fs.existsSync(file)) throw new CliSecretError('invalid', `no file ${printable(name)} in the secrets-input folder`);
    const real = fs.realpathSync(file);
    if (real !== base && !real.startsWith(base + path.sep)) throw new CliSecretError('invalid', 'the file is a name inside the secrets-input folder of the data folder (no absolute path, no ..)');
    const stat = fs.statSync(real);
    if (!stat.isFile() || stat.size > CLI_SECRET_MAX_LARGE_BYTES * 2) throw new CliSecretError('invalid', `${printable(name)} is not a file of a size a secret can hold`);
    return fs.readFileSync(real);
}

/** The `--field` entries: names (asked without echo) or `name=@file`; several with commas or repeated. */
function fieldSpecs(command: CliProcessCommand): Array<{ name: string; file?: string }> {
    const raw = command.args?.field;
    const list = (Array.isArray(raw) ? raw : typeof raw === 'string' ? [raw] : []).flatMap((v) => String(v).split(',')).map((v) => v.trim()).filter(Boolean);
    return list.map((entry) => {
        const at = entry.indexOf('=@');
        return at < 0 ? { name: entry } : { name: entry.slice(0, at), file: entry.slice(at + 2) };
    });
}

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
    description = 'Lists the secrets: names, types, owners and state, never values';
    requiredPermissions = [SECRETS_READ];
    parameters = [
        new CliCommandParameterDescriptor('folder', 'Only the secrets in this folder and below (`$settings` and `$connections`: the managed ones)', false, 'string'),
        new CliCommandParameterDescriptor('type', `Only secrets of this type (${CLI_SECRET_TYPES.join(', ')})`, false, 'string'),
        new CliCommandParameterDescriptor('owner', 'Only the secrets of this plugin (`none`: the shared ones)', false, 'string'),
        new CliCommandParameterDescriptor('status', `Only secrets in this state (${CLI_SECRET_STATUSES.join(', ')})`, false, 'string'),
        new CliCommandParameterDescriptor('never-used', 'Only secrets nothing used in the last 90 days', false, 'boolean'),
        new CliCommandParameterDescriptor('q', 'Only names or descriptions containing this text', false, 'string'),
        new CliCommandParameterDescriptor('page', 'Page, from 1', false, 'number', undefined, 1),
        new CliCommandParameterDescriptor('size', 'Rows per page (1 to 100)', false, 'number', undefined, 20),
        jsonParam,
    ];
    async run(command: CliProcessCommand, out: ICliOutput, options: CliSecretsApiOptions): Promise<number> {
        const owner = text(command, 'owner');
        const type = text(command, 'type');
        if (type !== undefined && !CLI_SECRET_TYPES.includes(type as CliSecretType)) return fail(out, `type is one of ${CLI_SECRET_TYPES.join(', ')}`);
        const status = text(command, 'status');
        if (status !== undefined && !CLI_SECRET_STATUSES.includes(status as CliSecretStatus)) return fail(out, `status is one of ${CLI_SECRET_STATUSES.join(', ')}`);
        const folder = typeof command.args?.folder === 'string' ? command.args.folder.replace(/^\/+|\/+$/g, '') : undefined;
        const result = await options.secrets.list({
            page: intArg(command, 'page', 1, 1_000_000),
            size: intArg(command, 'size', 20, 100),
            ...(text(command, 'q') ? { q: text(command, 'q') } : {}),
            ...(owner !== undefined ? { owner: owner === 'none' ? null : owner } : {}),
            ...(type !== undefined ? { type: type as CliSecretType } : {}),
            ...(folder !== undefined ? { folder } : {}),
            ...(status !== undefined ? { status: status as CliSecretStatus } : {}),
            ...(flag(command, 'never-used') ? { neverUsed: true } : {}),
        });
        if (flag(command, 'json')) {
            out.text(JSON.stringify({ items: result.items.map((i) => infoJson(i, counts(options, i.name))), total: result.total }));
            return 0;
        }
        if (!result.items.length) {
            out.info('No secrets.');
            return 0;
        }
        out.table(
            result.items.map((s) => [printable(s.name), s.type, s.owner ?? '(shared)', s.managed ? 'yes' : '', s.version, s.rotatedAt, s.status === 'ok' ? '' : s.status, s.readable ? '' : `unreadable (needs ${s.kid})`, printable(s.description ?? '')]),
            [col.code('Name'), col.text('Type'), col.text('Owner'), col.text('Managed'), col.number('Version'), col.text('Rotated'), col.text('Expiry'), col.text('State'), col.text('Description')],
        );
        out.info(`${result.total} secret(s)`);
        return 0;
    }
}

class SecretsStatusProcessor extends SecretsProcessor {
    command = 'status';
    description = 'The vault: where the master key comes from, unreadable secrets, plain-text settings';
    requiredPermissions = [SECRETS_READ];
    parameters = [jsonParam];
    async run(command: CliProcessCommand, out: ICliOutput, options: CliSecretsApiOptions): Promise<number> {
        const s = options.secrets.status();
        const plain = await options.plainTextSettings();
        if (flag(command, 'json')) {
            out.text(JSON.stringify({ backend: options.backend ?? 'file', keySource: s.keySource, ...(s.kid ? { kid: s.kid } : {}), previousKids: s.previousKids, unreadable: s.unreadable, needsRekey: s.needsRekey, writable: s.writable, plainTextSettings: plain }));
            return 0;
        }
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
    description = 'Creates or changes a secret; the value is asked for without echo or read from a file, never taken from an argument';
    requiredPermissions = [SECRETS_WRITE];
    acceptsValue = true;
    parameters = [
        nameParam,
        new CliCommandParameterDescriptor('type', `The type of a new secret: ${CLI_SECRET_TYPES.join(', ')} (default text)`, false, 'string'),
        new CliCommandParameterDescriptor('field', 'A field of a login, keyvalue or certificate secret: its name (asked without echo) or name=@file (a file of the secrets-input folder); several with commas', false, 'string'),
        new CliCommandParameterDescriptor('file', 'Read the value (text), the document (json) or the content (file) from this file of the secrets-input folder of the data folder', false, 'string'),
        new CliCommandParameterDescriptor('description', 'What the secret is for', false, 'string'),
        new CliCommandParameterDescriptor('comment', 'Why the value changes (kept with the version)', false, 'string'),
        new CliCommandParameterDescriptor('expires', 'When the secret expires (2027-01-31 or 2027-01-31T12:00:00Z); none removes the date', false, 'string'),
        new CliCommandParameterDescriptor('rotate-every-days', 'It should be rotated at least this often (1 to 3650); none removes it', false, 'string'),
        new CliCommandParameterDescriptor('on-expiry', `What an expired secret does: ${CLI_SECRET_ON_EXPIRY.join(' (still resolves) or ')} (unresolved)`, false, 'string'),
        new CliCommandParameterDescriptor('value', 'Text secrets only. WARNING: the terminal history keeps it. Leave it out to be asked without echo or give --file', false, 'string'),
        jsonParam,
    ];

    /** The content of the write: from `--field`s, `--file`, `--value` or a prompt. */
    private async content(command: CliProcessCommand, out: ICliOutput, options: CliSecretsApiOptions, name: string, type: CliSecretType): Promise<Pick<CliSecretPut, 'value' | 'fields'> | undefined> {
        const file = text(command, 'file');
        const specs = fieldSpecs(command);
        if (type === 'text') {
            if (specs.length) {
                fail(out, 'a text secret has one value: use --file or a prompt, not --field');
                return undefined;
            }
            if (file !== undefined) return { value: readInputFile(options, file).toString('utf8') };
            const given = typeof command.args?.value === 'string' ? command.args.value : undefined;
            if (given !== undefined) return { value: given };
            if (!out.interactive) {
                fail(out, 'this terminal cannot ask for the value: pass --file <name> (a file of the secrets-input folder) or --value (the terminal history keeps it)');
                return undefined;
            }
            const value = await out.password(`Value of ${printable(name)}`);
            if (!value) {
                fail(out, 'no value given');
                return undefined;
            }
            return { value };
        }
        if (type === 'json') {
            if (file === undefined) {
                fail(out, 'a json secret is read from a file: pass --file <name> (a file of the secrets-input folder)');
                return undefined;
            }
            try {
                return { fields: { $: JSON.parse(readInputFile(options, file).toString('utf8')) } };
            } catch (err) {
                if (err instanceof CliSecretError) throw err;
                fail(out, `${printable(file)} does not hold a JSON document`);
                return undefined;
            }
        }
        if (type === 'file') {
            if (file === undefined) {
                fail(out, 'a file secret is read from a file: pass --file <name> (a file of the secrets-input folder)');
                return undefined;
            }
            return { fields: { content: readInputFile(options, file).toString('base64'), fileName: path.basename(file) } };
        }
        if (!specs.length) {
            fail(out, `give the fields: --field <name>[,<name>...] (asked without echo) or --field <name>=@<file> (a ${type} secret)`);
            return undefined;
        }
        const fields: Record<string, unknown> = {};
        for (const spec of specs) {
            if (spec.file !== undefined) {
                fields[spec.name] = readInputFile(options, spec.file).toString('utf8');
                continue;
            }
            if (!out.interactive) {
                fail(out, `this terminal cannot ask for ${printable(spec.name)}: pass --field ${printable(spec.name)}=@<file> (a file of the secrets-input folder)`);
                return undefined;
            }
            const value = await out.password(`${printable(name)}: ${printable(spec.name)}`);
            if (!value) {
                fail(out, `no value given for ${printable(spec.name)}`);
                return undefined;
            }
            fields[spec.name] = value;
        }
        return { fields };
    }

    async run(command: CliProcessCommand, out: ICliOutput, options: CliSecretsApiOptions): Promise<number> {
        const name = nameOf(command, out, 'secrets set <name> [--type <type>] [--field <name>[,<name>]] [--file <name>] [--description <text>]');
        if (!name) return 1;
        const existing = await options.secrets.describe(name);
        if (existing?.managed) return fail(out, `${printable(name)} is managed by the server: change the setting or connection it belongs to`);
        try {
            const askedType = text(command, 'type');
            if (askedType !== undefined && !CLI_SECRET_TYPES.includes(askedType as CliSecretType)) return fail(out, `type is one of ${CLI_SECRET_TYPES.join(', ')}`);
            const type = (askedType as CliSecretType | undefined) ?? existing?.type ?? 'text';
            const description = text(command, 'description');
            const comment = text(command, 'comment');
            const expires = text(command, 'expires');
            const every = text(command, 'rotate-every-days');
            const onExpiry = text(command, 'on-expiry');
            if (onExpiry !== undefined && !CLI_SECRET_ON_EXPIRY.includes(onExpiry as never)) return fail(out, `on-expiry is one of ${CLI_SECRET_ON_EXPIRY.join(', ')}`);
            if (every !== undefined && every !== 'none' && !/^\d+$/.test(every)) return fail(out, 'rotate-every-days is a whole number of days (1 to 3650) or none');
            const dates = {
                ...(expires !== undefined ? { expiresAt: expires === 'none' ? null : expires } : {}),
                ...(every !== undefined ? { rotateEveryDays: every === 'none' ? null : Number(every) } : {}),
                ...(onExpiry !== undefined ? { onExpiry: onExpiry as 'warn' | 'block' } : {}),
            };
            const hasContent = command.args?.file !== undefined || command.args?.field !== undefined || command.args?.value !== undefined || !existing;
            const content = hasContent || !Object.keys(dates).length ? await this.content(command, out, options, name, type) : {};
            if (!content) return 1;
            const info = await options.secrets.put(name, {
                ...content,
                ...dates,
                ...(askedType !== undefined || !existing ? { type } : {}),
                ...(description !== undefined ? { description } : {}),
                ...(comment !== undefined ? { comment } : {}),
                by: getCliCaller()?.userName ?? 'anonymous',
            });
            audit(options, existing ? 'secrets.set' : 'secrets.create', name);
            if (flag(command, 'json')) out.text(JSON.stringify(infoJson(info, counts(options, name))));
            else out.success(`${existing ? 'Replaced' : 'Created'} ${printable(name)}.`);
        } catch (err) {
            if (err instanceof SecretFieldsError) return fail(out, Object.entries(err.fields).map(([k, v]) => `${printable(k)}: ${v}`).join('; '));
            return vaultError(out, err);
        }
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
    description = 'Shows the value of a secret, or of one field (needs a reason; audited)';
    requiredPermissions = [SECRETS_REVEAL];
    acceptsValue = true;
    parameters = [
        nameParam,
        new CliCommandParameterDescriptor('reason', 'Why the value is needed (3 to 200 characters)', true, 'string'),
        new CliCommandParameterDescriptor('field', 'One field of a typed secret (a json secret takes a dot path)', false, 'string'),
        jsonParam,
    ];
    async run(command: CliProcessCommand, out: ICliOutput, options: CliSecretsApiOptions): Promise<number> {
        const name = nameOf(command, out, 'secrets reveal <name> --reason <text> [--field <name>]');
        if (!name) return 1;
        const reason = (text(command, 'reason') ?? '').trim();
        if (reason.length < 3 || reason.length > 200) return fail(out, 'give --reason <text>: 3 to 200 characters');
        const field = text(command, 'field');
        const info = await options.secrets.describe(name);
        if (!info) return fail(out, `no secret ${printable(name)}`);
        const value = await options.secrets.get(name, field);
        if (value === undefined) return fail(out, info.readable ? `${printable(name)} has no field ${printable(field)}` : `${printable(name)} cannot be read with this server's keys (it needs ${info.kid})`);
        audit(options, 'secrets.reveal', `${name}${field ? `#${field}` : ''}: ${reason}`);
        if (flag(command, 'json')) out.text(JSON.stringify({ value }));
        else out.text(value);
        return 0;
    }
}

class SecretsVersionsProcessor extends SecretsProcessor {
    command = 'versions';
    description = 'Lists the versions of a secret: who changed it, when and which fields, never values';
    requiredPermissions = [SECRETS_READ];
    acceptsValue = true;
    parameters = [nameParam, new CliCommandParameterDescriptor('page', 'Page, from 1', false, 'number', undefined, 1), new CliCommandParameterDescriptor('size', 'Rows per page (1 to 100)', false, 'number', undefined, 20), jsonParam];
    async run(command: CliProcessCommand, out: ICliOutput, options: CliSecretsApiOptions): Promise<number> {
        const name = nameOf(command, out, 'secrets versions <name>');
        if (!name) return 1;
        try {
            const result = await options.secrets.versions(name, { page: intArg(command, 'page', 1, 1_000_000), size: intArg(command, 'size', 20, 100) });
            if (flag(command, 'json')) {
                out.text(JSON.stringify(result));
                return 0;
            }
            out.table(
                result.items.map((v) => [v.version, v.current ? 'current' : '', v.createdAt, printable(v.createdBy ?? ''), fieldsText(v.changedFields), v.readable ? '' : 'unreadable', printable(v.comment ?? '')]),
                [col.number('Version'), col.text('State'), col.text('When'), col.text('By'), col.text('Fields changed'), col.text('Readable'), col.text('Comment')],
            );
            out.info(`${result.total} version(s)`);
            return 0;
        } catch (err) {
            return vaultError(out, err);
        }
    }
}

class SecretsRestoreProcessor extends SecretsProcessor {
    command = 'restore';
    description = 'Makes an old version of a secret the current one again, as a new version';
    requiredPermissions = [SECRETS_WRITE];
    acceptsValue = true;
    parameters = [nameParam, new CliCommandParameterDescriptor('version', 'The version to restore', true, 'number'), jsonParam];
    async run(command: CliProcessCommand, out: ICliOutput, options: CliSecretsApiOptions): Promise<number> {
        const name = nameOf(command, out, 'secrets restore <name> --version <n>');
        if (!name) return 1;
        const raw = command.args?.version;
        const version = typeof raw === 'number' ? raw : typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : NaN;
        if (!Number.isInteger(version) || version < 1) return fail(out, 'give --version <n>: the version to restore');
        const existing = await options.secrets.describe(name);
        if (!existing) return fail(out, `no secret ${printable(name)}`);
        if (existing.managed) return fail(out, `${printable(name)} is managed by the server`);
        try {
            const info = await options.secrets.restore(name, version, { by: getCliCaller()?.userName ?? 'anonymous' });
            audit(options, 'secrets.restore', `${name} v${version}`);
            if (flag(command, 'json')) out.text(JSON.stringify(infoJson(info, counts(options, name))));
            else out.success(`Restored ${printable(name)} from version ${version} as version ${info.version}.`);
            return 0;
        } catch (err) {
            return vaultError(out, err);
        }
    }
}

class SecretsGenerateProcessor extends SecretsProcessor {
    command = 'generate';
    description = 'Makes a random value (password, token, hex, base64, uuid or passphrase) and prints it; nothing is stored';
    requiredPermissions = [SECRETS_WRITE];
    acceptsValue = true;
    parameters = [
        new CliCommandParameterDescriptor('kind', `The kind: ${SECRET_GENERATE_KINDS.join(', ')}`, true, 'string'),
        new CliCommandParameterDescriptor('length', 'Characters of a password, bytes of a token, hex or base64 value', false, 'number'),
        new CliCommandParameterDescriptor('words', 'Words of a passphrase (2 to 32, default 5)', false, 'number'),
        new CliCommandParameterDescriptor('upper', 'Upper-case letters in a password (default true)', false, 'boolean'),
        new CliCommandParameterDescriptor('lower', 'Lower-case letters in a password (default true)', false, 'boolean'),
        new CliCommandParameterDescriptor('digits', 'Digits in a password (default true)', false, 'boolean'),
        new CliCommandParameterDescriptor('symbols', 'Symbols in a password (default true)', false, 'boolean'),
        new CliCommandParameterDescriptor('exclude-ambiguous', 'Leave out 0 O 1 l I', false, 'boolean'),
        jsonParam,
    ];
    async run(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        const kind = text(command, 'kind') ?? getPositionals(command)[0];
        if (!kind) return fail(out, `usage: secrets generate <kind> (${SECRET_GENERATE_KINDS.join(', ')})`);
        try {
            const result = generateSecret(generateOptions(command, kind));
            if (flag(command, 'json')) out.text(JSON.stringify(result));
            else {
                out.text(result.value);
                out.info(`${result.entropyBits} bits of entropy`);
            }
            return 0;
        } catch (err) {
            return vaultError(out, err);
        }
    }
}

/** The options of a generated value from the arguments of a command (a flag given as `false` turns a class off). */
function generateOptions(command: CliProcessCommand, kind: string): SecretGenerateOptions {
    const num = (name: string): number | undefined => {
        const raw = command.args?.[name];
        if (raw === undefined) return undefined;
        const n = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN;
        return n;
    };
    const bool = (name: string): boolean | undefined => {
        const raw = command.args?.[name];
        if (raw === undefined) return undefined;
        return raw === true || raw === 'true' ? true : raw === false || raw === 'false' ? false : (raw as never);
    };
    const out: Record<string, unknown> = { kind };
    for (const key of ['length', 'words'] as const) if (num(key) !== undefined) out[key] = num(key);
    for (const key of ['upper', 'lower', 'digits', 'symbols'] as const) if (bool(key) !== undefined) out[key] = bool(key);
    if (bool('exclude-ambiguous') !== undefined) out.excludeAmbiguous = bool('exclude-ambiguous');
    return out as unknown as SecretGenerateOptions;
}

class SecretsRotateProcessor extends SecretsProcessor {
    command = 'rotate';
    description = 'Gives a secret a new value as a new version: generated here, read from a file or asked without echo (the value is not printed; the service itself is not changed)';
    requiredPermissions = [SECRETS_WRITE];
    acceptsValue = true;
    parameters = [
        nameParam,
        new CliCommandParameterDescriptor('generate', `Generate the new value: ${SECRET_GENERATE_KINDS.join(', ')}`, false, 'string'),
        new CliCommandParameterDescriptor('length', 'Characters of a generated password, bytes of a token, hex or base64 value', false, 'number'),
        new CliCommandParameterDescriptor('words', 'Words of a generated passphrase', false, 'number'),
        new CliCommandParameterDescriptor('field', 'The field of a login (default password) or keyvalue secret to change', false, 'string'),
        new CliCommandParameterDescriptor('file', 'Read the new value from this file of the secrets-input folder of the data folder', false, 'string'),
        new CliCommandParameterDescriptor('comment', 'Why (kept with the version)', false, 'string'),
        jsonParam,
    ];
    async run(command: CliProcessCommand, out: ICliOutput, options: CliSecretsApiOptions): Promise<number> {
        const name = nameOf(command, out, 'secrets rotate <name> [--generate <kind>] [--field <name>] [--file <name>] [--comment <text>]');
        if (!name) return 1;
        const existing = await options.secrets.describe(name);
        if (!existing) return fail(out, `no secret ${printable(name)}`);
        if (existing.managed) return fail(out, `${printable(name)} is managed by the server`);
        try {
            const kind = text(command, 'generate');
            const file = text(command, 'file');
            let value: string | undefined;
            if (kind === undefined) {
                if (file !== undefined) value = readInputFile(options, file).toString('utf8');
                else if (out.interactive) value = (await out.password(`New value of ${printable(name)}`)) || undefined;
                if (!value) return fail(out, 'give the new value: --generate <kind>, --file <name> (a file of the secrets-input folder) or answer the prompt');
            }
            const info = await options.secrets.rotate(name, {
                ...(kind !== undefined ? { generate: generateOptions(command, kind) } : { value }),
                ...(text(command, 'field') ? { field: text(command, 'field') } : {}),
                ...(text(command, 'comment') ? { comment: text(command, 'comment') } : {}),
                by: getCliCaller()?.userName ?? 'anonymous',
            });
            audit(options, 'secrets.rotate', name);
            if (flag(command, 'json')) out.text(JSON.stringify(infoJson(info, counts(options, name))));
            else out.success(`Rotated ${printable(name)} to version ${info.version}. The password or key of the service itself is not changed.`);
            return 0;
        } catch (err) {
            if (err instanceof SecretFieldsError) return fail(out, Object.entries(err.fields).map(([k, v]) => `${printable(k)}: ${v}`).join('; '));
            return vaultError(out, err);
        }
    }
}

class SecretsActivityProcessor extends SecretsProcessor {
    command = 'activity';
    description = 'Shows who changed or revealed a secret (the audit) and which consumers used it, never values';
    requiredPermissions = [SECRETS_READ];
    acceptsValue = true;
    parameters = [
        nameParam,
        new CliCommandParameterDescriptor('kind', 'Only audit entries or only usage (audit, usage)', false, 'string'),
        new CliCommandParameterDescriptor('page', 'Page, from 1', false, 'number', undefined, 1),
        new CliCommandParameterDescriptor('size', 'Rows per page (1 to 100)', false, 'number', undefined, 20),
        jsonParam,
    ];
    async run(command: CliProcessCommand, out: ICliOutput, options: CliSecretsApiOptions): Promise<number> {
        const name = nameOf(command, out, 'secrets activity <name> [--kind audit|usage]');
        if (!name) return 1;
        const kind = text(command, 'kind');
        if (kind !== undefined && kind !== 'audit' && kind !== 'usage') return fail(out, 'kind is audit or usage');
        if (!(await options.secrets.describe(name))) return fail(out, `no secret ${printable(name)}`);
        const items: Array<Record<string, unknown>> = [];
        if (kind !== 'audit') for (const u of options.secrets.usageOf(name)) items.push({ kind: 'usage', at: u.lastUsedAt, consumer: u.consumer, firstUsedAt: u.firstUsedAt, lastUsedAt: u.lastUsedAt, count: u.count });
        if (kind !== 'usage' && options.auditEntries) {
            for (const e of await options.auditEntries(name)) {
                const details = String(e.details ?? '');
                if (details !== name && !details.startsWith(`${name} `) && !details.startsWith(`${name}#`) && !details.startsWith(`${name}:`)) continue;
                items.push({ kind: 'audit', at: new Date(e.timestamp ?? Date.now()).toISOString(), event: e.event, actor: e.actor ?? e.username, details });
            }
        }
        items.sort((a, b) => (a.at! < b.at! ? 1 : a.at! > b.at! ? -1 : 0));
        const size = intArg(command, 'size', 20, 100);
        const page = intArg(command, 'page', 1, 1_000_000);
        const slice = items.slice((page - 1) * size, page * size);
        if (flag(command, 'json')) {
            out.text(JSON.stringify({ items: slice, total: items.length }));
            return 0;
        }
        if (!slice.length) {
            out.info('No activity.');
            return 0;
        }
        out.table(
            slice.map((i) => [printable(i.at), i.kind, i.kind === 'usage' ? printable(i.consumer) : printable(i.event), i.kind === 'usage' ? `${i.count} use(s)` : printable(i.actor ?? ''), printable(i.kind === 'audit' ? (i.details ?? '') : '')]),
            [col.text('When'), col.text('Kind'), col.text('Who or what'), col.text('Detail'), col.text('Details')],
        );
        out.info(`${items.length} entr${items.length === 1 ? 'y' : 'ies'}`);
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
 * `secrets`: list, status, set, rm, reveal, versions, restore, migrate and rekey. Each sub-command needs the permission of its API route; only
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
            new SecretsVersionsProcessor(options),
            new SecretsRestoreProcessor(options),
            new SecretsRotateProcessor(options),
            new SecretsGenerateProcessor(options),
            new SecretsActivityProcessor(options),
            new SecretsMigrateProcessor(options),
            new SecretsRekeyProcessor(options),
        ];
    }

    /** Without a sub-command: the status (the root has no permission of its own, so it is checked here). */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return this.status.handleOutputAsync(command, out);
    }
}
