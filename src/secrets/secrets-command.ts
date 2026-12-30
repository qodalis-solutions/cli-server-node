import * as fs from 'node:fs';
import * as path from 'node:path';
import {
    QD_SECRET_MAX_LARGE_BYTES,
    QD_SECRET_ON_EXPIRY,
    QD_SECRET_STATUSES,
    QD_SECRET_TYPES,
    CliCommandParameterDescriptor,
    CliCommandProcessor,
    QdSecretError,
    QdSecretMountError,
    type QdSecretMountInfo,
    CliPromptUnavailableError,
    SecretFieldsError,
    col,
    getPositionals,
    isValidSecretEnvironment,
    isValidSecretName,
    secretKey,
    splitSecretKey,
    QD_SECRET_ACTIONS,
    type CliProcessCommand,
    type QdSecretAction,
    type QdSecretRule,
    type QdSecretInfo,
    type QdSecretPut,
    type QdSecretStatus,
    type QdSecretType,
    type ICliCommandProcessor,
    type ICliOutput,
} from '@qodalis/server-abstractions';
import { SECRET_GENERATE_KINDS, generateSecret, type SecretGenerateKind, type SecretGenerateOptions } from './secret-generate';
import { getQdCaller } from '../auth/qd-caller';
import { commandPermissionRefusal } from '../auth/command-permission';
import { SECRETS_ADMIN, SECRETS_READ, SECRETS_REVEAL, SECRETS_WRITE, auditTransferItems, secretAuditActivity, secretAuditEntry, type QdSecretsApiOptions } from './secrets-controller';
import type { SecretPerson } from './secret-access';
import { SECRET_EXPORT_MIN_PASSPHRASE, SecretExportFileError, openExportFile, sealExportFile } from './secret-transfer';
import { TransferRequestError, applyTransfer, buildImport, buildRestore, countRows, itemsOfExport, type TransferPlan, type TransferRow } from './secrets-transfer';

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
const audit = (options: QdSecretsApiOptions, event: string, details: string): void => {
    void options.audit?.(secretAuditEntry(event, getQdCaller()?.userName ?? 'anonymous', details));
};
/** Writes the entry and waits; false when the audit store refused it (the caller then returns nothing). */
const auditNow = async (options: QdSecretsApiOptions, event: string, details: string): Promise<boolean> => {
    try {
        await options.audit?.(secretAuditEntry(event, getQdCaller()?.userName ?? 'anonymous', details));
        return true;
    } catch {
        return false;
    }
};
/** The error of the vault as one line. */
const vaultError = (out: ICliOutput, err: unknown): number => {
    if (err instanceof QdSecretError || err instanceof CliPromptUnavailableError || err instanceof QdSecretMountError) return fail(out, err.message);
    throw err;
};
const nameOf = (command: CliProcessCommand, out: ICliOutput, usage: string, allowEnv = true): string | undefined => {
    const name = text(command, 'name') ?? getPositionals(command)[0];
    if (!name) {
        fail(out, `usage: ${usage}`);
        return undefined;
    }
    if (!isValidSecretName(name)) {
        fail(out, `${printable(name)} is not a valid secret name`);
        return undefined;
    }
    const env = envArg(command, out);
    if (env === null) return undefined;
    if (env !== undefined && !allowEnv) {
        fail(out, 'rules belong to the secret, not to one of its environments');
        return undefined;
    }
    return secretKey(name, env);
};
/** `--env <name>`: undefined without it, null (after an error line) when it is not an environment name. */
const envArg = (command: CliProcessCommand, out: ICliOutput): string | undefined | null => {
    const raw = command.args?.env;
    if (raw === undefined || raw === '' || raw === false) return undefined;
    if (typeof raw !== 'string' || !isValidSecretEnvironment(raw)) {
        fail(out, 'env is an environment name: lower case letters, digits and - (1 to 32 characters)');
        return null;
    }
    return raw;
};
const envParam = new CliCommandParameterDescriptor('env', 'The value of this environment (dev, staging, prod, ...) instead of the base value', false, 'string');
/** The caller of the command as the rules of the vault judge them. */
const personOf = (options: QdSecretsApiOptions): SecretPerson => {
    if (options.callerPerson) return options.callerPerson();
    const caller = getQdCaller();
    return { kind: 'person', ...(caller?.userId ? { userId: caller.userId } : {}), ...(caller?.userName ? { userName: caller.userName } : {}), ...(caller?.groups ? { groups: caller.groups } : {}), ...(caller?.tokenId ? { tokenId: caller.tokenId } : {}), admin: true };
};
/** The vault as the person of this command sees it. */
const view = (options: QdSecretsApiOptions) => options.secrets.forCaller(personOf(options));
const nameParam = new CliCommandParameterDescriptor('name', 'The secret name (a path such as prod/db/password)', true, 'string');
const jsonParam = new CliCommandParameterDescriptor('json', 'Print the answer as JSON (what the API answers)', false, 'boolean');

/** What a list or version row says about a secret's fields. */
const fieldsText = (names: readonly string[]): string => (names.length ? names.join(', ') : '');

/** A secret as the JSON of `--json`: the metadata the API lists, never a value. */
const infoJson = (info: QdSecretInfo, uses: { settings: number; connections: number }) => ({ ...info, usedBy: uses });
const counts = (options: QdSecretsApiOptions, name: string) => {
    const uses = options.usedBy(name);
    return { settings: uses.filter((u) => u.kind === 'setting').length, connections: uses.filter((u) => u.kind === 'connection').length };
};

/** A file the commands read a value from: a name inside `<dataDir>/secrets-input`, never a path elsewhere on the server. */
function readInputFile(options: QdSecretsApiOptions, name: string): Buffer {
    const dir = options.inputDir;
    if (!dir) throw new QdSecretError('invalid', 'reading a file is not available on this server');
    if (!name || path.isAbsolute(name) || name.split(/[\\/]/).includes('..') || name.includes('\0')) {
        throw new QdSecretError('invalid', 'the file is a name inside the secrets-input folder of the data folder (no absolute path, no ..)');
    }
    const base = fs.existsSync(dir) ? fs.realpathSync(dir) : undefined;
    const file = base ? path.join(base, name) : undefined;
    if (!base || !file || !fs.existsSync(file)) throw new QdSecretError('invalid', `no file ${printable(name)} in the secrets-input folder`);
    const real = fs.realpathSync(file);
    if (real !== base && !real.startsWith(base + path.sep)) throw new QdSecretError('invalid', 'the file is a name inside the secrets-input folder of the data folder (no absolute path, no ..)');
    const stat = fs.statSync(real);
    if (!stat.isFile() || stat.size > QD_SECRET_MAX_LARGE_BYTES * 2) throw new QdSecretError('invalid', `${printable(name)} is not a file of a size a secret can hold`);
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
type VaultOptions = () => QdSecretsApiOptions | undefined;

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

    protected abstract run(command: CliProcessCommand, out: ICliOutput, options: QdSecretsApiOptions): Promise<number>;
}

class SecretsListProcessor extends SecretsProcessor {
    command = 'list';
    readOnly = true;
    description = 'Lists the secrets: names, types, owners and state, never values';
    requiredPermissions = [SECRETS_READ];
    parameters = [
        envParam,
        new CliCommandParameterDescriptor('folder', 'Only the secrets in this folder and below (`$settings` and `$connections`: the managed ones)', false, 'string'),
        new CliCommandParameterDescriptor('type', `Only secrets of this type (${QD_SECRET_TYPES.join(', ')})`, false, 'string'),
        new CliCommandParameterDescriptor('owner', 'Only the secrets of this plugin (`none`: the shared ones)', false, 'string'),
        new CliCommandParameterDescriptor('status', `Only secrets in this state (${QD_SECRET_STATUSES.join(', ')})`, false, 'string'),
        new CliCommandParameterDescriptor('never-used', 'Only secrets nothing used in the last 90 days', false, 'boolean'),
        new CliCommandParameterDescriptor('q', 'Only names or descriptions containing this text', false, 'string'),
        new CliCommandParameterDescriptor('page', 'Page, from 1', false, 'number', undefined, 1),
        new CliCommandParameterDescriptor('size', 'Rows per page (1 to 100)', false, 'number', undefined, 20),
        jsonParam,
    ];
    async run(command: CliProcessCommand, out: ICliOutput, options: QdSecretsApiOptions): Promise<number> {
        const owner = text(command, 'owner');
        const type = text(command, 'type');
        if (type !== undefined && !QD_SECRET_TYPES.includes(type as QdSecretType)) return fail(out, `type is one of ${QD_SECRET_TYPES.join(', ')}`);
        const status = text(command, 'status');
        if (status !== undefined && !QD_SECRET_STATUSES.includes(status as QdSecretStatus)) return fail(out, `status is one of ${QD_SECRET_STATUSES.join(', ')}`);
        const folder = typeof command.args?.folder === 'string' ? command.args.folder.replace(/^\/+|\/+$/g, '') : undefined;
        const env = envArg(command, out);
        if (env === null) return 1;
        const result = await view(options).list({
            ...(env ? { environment: env } : {}),
            page: intArg(command, 'page', 1, 1_000_000),
            size: intArg(command, 'size', 20, 100),
            ...(text(command, 'q') ? { q: text(command, 'q') } : {}),
            ...(owner !== undefined ? { owner: owner === 'none' ? null : owner } : {}),
            ...(type !== undefined ? { type: type as QdSecretType } : {}),
            ...(folder !== undefined ? { folder } : {}),
            ...(status !== undefined ? { status: status as QdSecretStatus } : {}),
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
    readOnly = true;
    description = 'The vault: where the master key comes from, unreadable secrets, plain-text settings';
    requiredPermissions = [SECRETS_READ];
    parameters = [jsonParam];
    async run(command: CliProcessCommand, out: ICliOutput, options: QdSecretsApiOptions): Promise<number> {
        // What the route tells: the unreadable secrets this person may see
        const s = view(options).status();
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
        if (s.keySource === 'generated') out.warning('The master key is kept in secrets.key next to the data it protects: set QD_SECRETS_KEY to keep it elsewhere.');
        if (!s.writable) out.warning('The vault is read-only: set QD_SECRETS_KEY.');
        if (s.unreadable) out.warning(`${s.unreadable} secret(s) cannot be read with this server's keys (QD_SECRETS_KEY_PREVIOUS may hold the key they need).`);
        return 0;
    }
}

class SecretsSetProcessor extends SecretsProcessor {
    command = 'set';
    description = 'Creates or changes a secret; the value is asked for without echo or read from a file, never taken from an argument';
    requiredPermissions = [SECRETS_WRITE];
    acceptsValue = true;
    parameters = [
        envParam,
        nameParam,
        new CliCommandParameterDescriptor('type', `The type of a new secret: ${QD_SECRET_TYPES.join(', ')} (default text)`, false, 'string'),
        new CliCommandParameterDescriptor('field', 'A field of a login, keyvalue or certificate secret: its name (asked without echo) or name=@file (a file of the secrets-input folder); several with commas', false, 'string'),
        new CliCommandParameterDescriptor('file', 'Read the value (text), the document (json) or the content (file) from this file of the secrets-input folder of the data folder', false, 'string'),
        new CliCommandParameterDescriptor('description', 'What the secret is for', false, 'string'),
        new CliCommandParameterDescriptor('comment', 'Why the value changes (kept with the version)', false, 'string'),
        new CliCommandParameterDescriptor('expires', 'When the secret expires (2027-01-31 or 2027-01-31T12:00:00Z); none removes the date', false, 'string'),
        new CliCommandParameterDescriptor('rotate-every-days', 'It should be rotated at least this often (1 to 3650); none removes it', false, 'string'),
        new CliCommandParameterDescriptor('on-expiry', `What an expired secret does: ${QD_SECRET_ON_EXPIRY.join(' (still resolves) or ')} (unresolved)`, false, 'string'),
        new CliCommandParameterDescriptor('value', 'Text secrets only. WARNING: the terminal history keeps it. Leave it out to be asked without echo or give --file', false, 'string'),
        jsonParam,
    ];

    /** The content of the write: from `--field`s, `--file`, `--value` or a prompt. */
    private async content(command: CliProcessCommand, out: ICliOutput, options: QdSecretsApiOptions, name: string, type: QdSecretType): Promise<Pick<QdSecretPut, 'value' | 'fields'> | undefined> {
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
                if (err instanceof QdSecretError) throw err;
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

    async run(command: CliProcessCommand, out: ICliOutput, options: QdSecretsApiOptions): Promise<number> {
        const name = nameOf(command, out, 'secrets set <name> [--type <type>] [--field <name>[,<name>]] [--file <name>] [--description <text>]');
        if (!name) return 1;
        const existing = await view(options).describe(name);
        if (existing?.managed) return fail(out, `${printable(name)} is managed by the server: change the setting or connection it belongs to`);
        try {
            const askedType = text(command, 'type');
            if (askedType !== undefined && !QD_SECRET_TYPES.includes(askedType as QdSecretType)) return fail(out, `type is one of ${QD_SECRET_TYPES.join(', ')}`);
            const type = (askedType as QdSecretType | undefined) ?? existing?.type ?? 'text';
            const description = text(command, 'description');
            const comment = text(command, 'comment');
            const expires = text(command, 'expires');
            const every = text(command, 'rotate-every-days');
            const onExpiry = text(command, 'on-expiry');
            if (onExpiry !== undefined && !QD_SECRET_ON_EXPIRY.includes(onExpiry as never)) return fail(out, `on-expiry is one of ${QD_SECRET_ON_EXPIRY.join(', ')}`);
            if (every !== undefined && every !== 'none' && !/^\d+$/.test(every)) return fail(out, 'rotate-every-days is a whole number of days (1 to 3650) or none');
            const dates = {
                ...(expires !== undefined ? { expiresAt: expires === 'none' ? null : expires } : {}),
                ...(every !== undefined ? { rotateEveryDays: every === 'none' ? null : Number(every) } : {}),
                ...(onExpiry !== undefined ? { onExpiry: onExpiry as 'warn' | 'block' } : {}),
            };
            const hasContent = command.args?.file !== undefined || command.args?.field !== undefined || command.args?.value !== undefined || !existing;
            const content = hasContent || !Object.keys(dates).length ? await this.content(command, out, options, name, type) : {};
            if (!content) return 1;
            const info = await view(options).put(name, {
                ...content,
                ...dates,
                ...(askedType !== undefined || !existing ? { type } : {}),
                ...(description !== undefined ? { description } : {}),
                ...(comment !== undefined ? { comment } : {}),
                by: getQdCaller()?.userName ?? 'anonymous',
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
    destructive = true;
    description = 'Deletes a secret (refused while a setting or connection uses it, unless --force)';
    requiredPermissions = [SECRETS_WRITE];
    acceptsValue = true;
    parameters = [envParam, nameParam, new CliCommandParameterDescriptor('force', 'Delete although it is used', false, 'boolean')];
    async run(command: CliProcessCommand, out: ICliOutput, options: QdSecretsApiOptions): Promise<number> {
        const name = nameOf(command, out, 'secrets rm <name> [--force]');
        if (!name) return 1;
        const existing = await view(options).describe(name);
        if (!existing) return fail(out, `no secret ${printable(name)}`);
        if (existing.managed) return fail(out, `${printable(name)} is managed by the server: it is removed with the setting or connection it belongs to`);
        const uses = options.usedBy(name);
        if (uses.length && command.args?.force !== true) return fail(out, `${printable(name)} is used by ${uses.length} setting(s) or connection(s): add --force to delete it anyway`);
        try {
            await view(options).delete(name);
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
        envParam,
        nameParam,
        new CliCommandParameterDescriptor('reason', 'Why the value is needed (3 to 200 characters)', true, 'string'),
        new CliCommandParameterDescriptor('field', 'One field of a typed secret (a json secret takes a dot path)', false, 'string'),
        jsonParam,
    ];
    async run(command: CliProcessCommand, out: ICliOutput, options: QdSecretsApiOptions): Promise<number> {
        const name = nameOf(command, out, 'secrets reveal <name> --reason <text> [--field <name>]');
        if (!name) return 1;
        const reason = (text(command, 'reason') ?? '').trim();
        if (reason.length < 3 || reason.length > 200) return fail(out, 'give --reason <text>: 3 to 200 characters');
        const field = text(command, 'field');
        const info = await view(options).describe(name);
        if (!info) return fail(out, `no secret ${printable(name)}`);
        if (!view(options).can(name, 'reveal')) return fail(out, `you may not reveal ${printable(splitSecretKey(name).name)}`);
        const limit = options.revealLimit;
        if (limit) {
            const key = getQdCaller()?.userName ?? 'anonymous';
            if (limit.reserve(key) === undefined) return fail(out, 'too many reveals: wait a moment');
        }
        const value = await view(options).get(name, field, true);
        if (value === undefined) return fail(out, info.readable ? `${printable(name)} has no field ${printable(field)}` : `${printable(name)} cannot be read with this server's keys (it needs ${info.kid})`);
        // The value leaves only when the reveal is on record
        if (!(await auditNow(options, 'secrets.reveal', `${name}${field ? `#${field}` : ''}: ${reason}`))) return fail(out, 'the reveal could not be audited, so the value is not returned');
        if (flag(command, 'json')) out.text(JSON.stringify({ value }));
        else out.text(value);
        return 0;
    }
}

class SecretsVersionsProcessor extends SecretsProcessor {
    command = 'versions';
    readOnly = true;
    description = 'Lists the versions of a secret: who changed it, when and which fields, never values';
    requiredPermissions = [SECRETS_READ];
    acceptsValue = true;
    parameters = [envParam, nameParam, new CliCommandParameterDescriptor('page', 'Page, from 1', false, 'number', undefined, 1), new CliCommandParameterDescriptor('size', 'Rows per page (1 to 100)', false, 'number', undefined, 20), jsonParam];
    async run(command: CliProcessCommand, out: ICliOutput, options: QdSecretsApiOptions): Promise<number> {
        const name = nameOf(command, out, 'secrets versions <name>');
        if (!name) return 1;
        try {
            const result = await view(options).versions(name, { page: intArg(command, 'page', 1, 1_000_000), size: intArg(command, 'size', 20, 100) });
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
    destructive = true;
    description = 'Makes an old version of a secret the current one again, as a new version';
    requiredPermissions = [SECRETS_WRITE];
    acceptsValue = true;
    parameters = [envParam, nameParam, new CliCommandParameterDescriptor('version', 'The version to restore', true, 'number'), jsonParam];
    async run(command: CliProcessCommand, out: ICliOutput, options: QdSecretsApiOptions): Promise<number> {
        const name = nameOf(command, out, 'secrets restore <name> --version <n>');
        if (!name) return 1;
        const raw = command.args?.version;
        const version = typeof raw === 'number' ? raw : typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : NaN;
        if (!Number.isInteger(version) || version < 1) return fail(out, 'give --version <n>: the version to restore');
        const existing = await view(options).describe(name);
        if (!existing) return fail(out, `no secret ${printable(name)}`);
        if (existing.managed) return fail(out, `${printable(name)} is managed by the server`);
        try {
            const info = await view(options).restore(name, version, { by: getQdCaller()?.userName ?? 'anonymous' });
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
        envParam,
        nameParam,
        new CliCommandParameterDescriptor('generate', `Generate the new value: ${SECRET_GENERATE_KINDS.join(', ')}`, false, 'string'),
        new CliCommandParameterDescriptor('length', 'Characters of a generated password, bytes of a token, hex or base64 value', false, 'number'),
        new CliCommandParameterDescriptor('words', 'Words of a generated passphrase', false, 'number'),
        new CliCommandParameterDescriptor('field', 'The field of a login (default password) or keyvalue secret to change', false, 'string'),
        new CliCommandParameterDescriptor('file', 'Read the new value from this file of the secrets-input folder of the data folder', false, 'string'),
        new CliCommandParameterDescriptor('comment', 'Why (kept with the version)', false, 'string'),
        jsonParam,
    ];
    async run(command: CliProcessCommand, out: ICliOutput, options: QdSecretsApiOptions): Promise<number> {
        const name = nameOf(command, out, 'secrets rotate <name> [--generate <kind>] [--field <name>] [--file <name>] [--comment <text>]');
        if (!name) return 1;
        const existing = await view(options).describe(name);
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
            const info = await view(options).rotate(name, {
                ...(kind !== undefined ? { generate: generateOptions(command, kind) } : { value }),
                ...(text(command, 'field') ? { field: text(command, 'field') } : {}),
                ...(text(command, 'comment') ? { comment: text(command, 'comment') } : {}),
                by: getQdCaller()?.userName ?? 'anonymous',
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
    readOnly = true;
    description = 'Shows who changed or revealed a secret (the audit) and which consumers used it, never values';
    requiredPermissions = [SECRETS_READ];
    acceptsValue = true;
    parameters = [
        envParam,
        nameParam,
        new CliCommandParameterDescriptor('kind', 'Only audit entries or only usage (audit, usage)', false, 'string'),
        new CliCommandParameterDescriptor('page', 'Page, from 1', false, 'number', undefined, 1),
        new CliCommandParameterDescriptor('size', 'Rows per page (1 to 100)', false, 'number', undefined, 20),
        jsonParam,
    ];
    async run(command: CliProcessCommand, out: ICliOutput, options: QdSecretsApiOptions): Promise<number> {
        const name = nameOf(command, out, 'secrets activity <name> [--kind audit|usage]');
        if (!name) return 1;
        const kind = text(command, 'kind');
        if (kind !== undefined && kind !== 'audit' && kind !== 'usage') return fail(out, 'kind is audit or usage');
        if (!(await view(options).describe(name))) return fail(out, `no secret ${printable(name)}`);
        const items: Array<Record<string, unknown>> = [];
        if (kind !== 'audit') for (const u of options.secrets.usageOf(splitSecretKey(name).name)) items.push({ kind: 'usage', at: u.lastUsedAt, consumer: u.consumer, firstUsedAt: u.firstUsedAt, lastUsedAt: u.lastUsedAt, count: u.count });
        if (kind !== 'usage') items.push(...(await secretAuditActivity(options, name, personOf(options))));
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
    destructive = true;
    description = 'Moves the secret settings that hold plain text into the vault (safe to repeat)';
    requiredPermissions = [SECRETS_ADMIN];
    async run(_command: CliProcessCommand, out: ICliOutput, options: QdSecretsApiOptions): Promise<number> {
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
    destructive = true;
    description = 'Wraps the data keys of the secrets under the current master key (values are not re-encrypted)';
    requiredPermissions = [SECRETS_ADMIN];
    async run(_command: CliProcessCommand, out: ICliOutput, options: QdSecretsApiOptions): Promise<number> {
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
/** `--rule user:ann=read,write` (repeatable): who and which actions. */
function parseRules(command: CliProcessCommand, out: ICliOutput): QdSecretRule[] | undefined | null {
    const raw = command.args?.rule;
    const list = (Array.isArray(raw) ? raw : typeof raw === 'string' ? [raw] : []).flatMap((v) => String(v).split(';')).map((v) => v.trim()).filter(Boolean);
    if (!list.length) return undefined;
    const rules: QdSecretRule[] = [];
    for (const entry of list) {
        const eq = entry.lastIndexOf('=');
        const colon = entry.indexOf(':');
        if (eq < 0 || colon < 1 || colon > eq) {
            fail(out, `a rule is kind:id=action[,action] (for example user:ann=read,write), not ${printable(entry)}`);
            return null;
        }
        rules.push({ subject: { kind: entry.slice(0, colon) as never, id: entry.slice(colon + 1, eq) }, actions: entry.slice(eq + 1).split(',').map((a) => a.trim()).filter(Boolean) as QdSecretAction[] });
    }
    return rules;
}
const ruleParams = [
    new CliCommandParameterDescriptor('rule', `A rule kind:id=action[,action] (kind: user, group, token, plugin, flow; actions: ${QD_SECRET_ACTIONS.join(', ')}); several separated by ; (or repeated); replaces the rules`, false, 'string'),
    new CliCommandParameterDescriptor('clear', 'Remove all rules', false, 'boolean'),
    new CliCommandParameterDescriptor('inherit', 'The rules of the folders above still count (default)', false, 'boolean'),
    new CliCommandParameterDescriptor('no-inherit', 'Only these rules count: the rules above are cut off', false, 'boolean'),
];
const rulesText = (out: ICliOutput, access: { inherit: boolean; rules: Array<QdSecretRule & { origin: { kind: string; path: string } }> }): void => {
    if (!access.rules.length) out.info(access.inherit ? 'No rules apply: the permissions decide.' : 'No rules apply, and the rules above are cut off.');
    else out.table(access.rules.map((r) => [`${r.subject.kind}:${printable(r.subject.id)}`, r.actions.join(', '), `${r.origin.kind} ${printable(r.origin.path)}`]), [col.code('Who'), col.text('Actions'), col.text('From')]);
    if (!access.inherit) out.info('The rules of the folders above do not apply here.');
};

class SecretsFoldersProcessor extends SecretsProcessor {
    command = 'folders';
    readOnly = true;
    description = 'Lists the folders: how many secrets each holds (only what you may read)';
    requiredPermissions = [SECRETS_READ];
    parameters = [jsonParam];
    async run(command: CliProcessCommand, out: ICliOutput, options: QdSecretsApiOptions): Promise<number> {
        const managed = options.secrets.managedCounts();
        const items = [...view(options).folders(), { path: '$settings', count: managed.settings, builtin: 'settings' }, { path: '$connections', count: managed.connections, builtin: 'connections' }];
        if (flag(command, 'json')) {
            out.text(JSON.stringify(items));
            return 0;
        }
        out.table(items.map((f) => [printable(f.path), f.count, printable((f as { description?: string }).description ?? '')]), [col.code('Folder'), col.number('Secrets'), col.text('Description')]);
        return 0;
    }
}

/** What a folder is, as the API shows it. */
const folderDetail = (options: QdSecretsApiOptions, path: string) => {
    const record = options.secrets.folderRecords().find((f) => f.path === path);
    const listed = view(options).folders().find((f) => f.path === path);
    if (!record && !listed) return undefined;
    if (record && !listed && !options.secrets.permitFolder(path, personOf(options), 'read').allowed) return undefined;
    return { path, ...(record?.description ? { description: record.description } : {}), rules: record?.rules ?? [], inherit: record?.inherit !== false, count: listed?.count ?? 0, ...(record ? { explicit: true } : {}) };
};

class SecretsFolderProcessor extends SecretsProcessor {
    command = 'folder';
    readOnly: boolean | undefined = true;
    description = 'Shows a folder: its description, rules and how many secrets it holds';
    requiredPermissions = [SECRETS_READ];
    acceptsValue = true;
    /** True for `folder-set`, which changes the folder. */
    protected readonly writes: boolean = false;
    parameters = [
        new CliCommandParameterDescriptor('path', 'The folder (a path such as prod/db)', true, 'string'),
        new CliCommandParameterDescriptor('description', 'What the folder is for (none removes it)', false, 'string'),
        ...ruleParams,
        jsonParam,
    ];
    async run(command: CliProcessCommand, out: ICliOutput, options: QdSecretsApiOptions): Promise<number> {
        const path = (text(command, 'path') ?? getPositionals(command)[0] ?? '').replace(/^\/+|\/+$/g, '');
        if (!path) return fail(out, 'usage: secrets folder <path> [--description <text>] [--rule kind:id=actions] [--clear] [--no-inherit]');
        const rules = parseRules(command, out);
        if (rules === null) return 1;
        const description = text(command, 'description');
        const person = personOf(options);
        const changesRules = rules !== undefined || flag(command, 'clear') || flag(command, 'no-inherit') || command.args?.inherit === true;
        if (!this.writes && (description !== undefined || changesRules)) return fail(out, 'to change a folder use folder-set');
        try {
            if (!this.writes) {
                const detail = folderDetail(options, path);
                if (!detail) return fail(out, `no folder ${printable(path)}`);
                if (flag(command, 'json')) out.text(JSON.stringify(detail));
                else {
                    out.info(`${printable(path)}${detail.description ? `: ${printable(detail.description)}` : ''} (${detail.count} secret(s))`);
                    rulesText(out, { inherit: detail.inherit, rules: detail.rules.map((r) => ({ ...r, origin: { kind: 'folder', path } })) });
                }
                return 0;
            }
            const refusal = view(options).folderChangeRefusal(path, changesRules);
            if (refusal) return fail(out, refusal.status === 404 ? `no folder ${printable(path)}` : refusal.message.replace(path, printable(path)));
            await options.secrets.putFolder(path, {
                ...(description !== undefined ? { description: description === 'none' ? null : description } : {}),
                ...(rules !== undefined ? { rules } : flag(command, 'clear') ? { rules: [] } : {}),
                ...(flag(command, 'no-inherit') ? { inherit: false } : command.args?.inherit === true ? { inherit: true } : {}),
            });
            audit(options, 'secrets.folder.put', changesRules ? `${path} (rules)` : path);
            const detail = folderDetail(options, path);
            if (flag(command, 'json')) out.text(JSON.stringify(detail));
            else out.success(`Saved the folder ${printable(path)}.`);
            return 0;
        } catch (err) {
            return vaultError(out, err);
        }
    }
}

class SecretsFolderSetProcessor extends SecretsFolderProcessor {
    command = 'folder-set';
    readOnly: boolean | undefined = undefined; // the read-only mark of its base class does not apply
    description = 'Makes or changes a folder: a description and the rules of everything below it (rules need secrets:admin or the admin right)';
    requiredPermissions = [SECRETS_WRITE];
    protected readonly writes: boolean = true;
}

class SecretsFolderRmProcessor extends SecretsProcessor {
    command = 'folder-rm';
    destructive = true;
    description = 'Deletes an empty folder (no secret and no folder below it)';
    requiredPermissions = [SECRETS_WRITE];
    acceptsValue = true;
    parameters = [new CliCommandParameterDescriptor('path', 'The folder', true, 'string')];
    async run(command: CliProcessCommand, out: ICliOutput, options: QdSecretsApiOptions): Promise<number> {
        const path = (text(command, 'path') ?? getPositionals(command)[0] ?? '').replace(/^\/+|\/+$/g, '');
        if (!path) return fail(out, 'usage: secrets folder-rm <path>');
        const person = personOf(options);
        if (!options.secrets.folderRecords().some((f) => f.path === path) || !options.secrets.permitFolder(path, person, 'read').allowed) return fail(out, `no folder ${printable(path)}`);
        if (!options.secrets.permitFolder(path, person, 'admin').allowed) return fail(out, `you may not delete the folder ${printable(path)}`);
        try {
            await options.secrets.deleteFolder(path);
        } catch (err) {
            return vaultError(out, err);
        }
        audit(options, 'secrets.folder.delete', path);
        out.success(`Deleted the folder ${printable(path)}.`);
        return 0;
    }
}

class SecretsFolderRenameProcessor extends SecretsProcessor {
    command = 'folder-rename';
    description = 'Renames a folder: its secrets move with it and the settings and connections that refer to them are rewritten';
    requiredPermissions = [SECRETS_ADMIN];
    acceptsValue = true;
    parameters = [new CliCommandParameterDescriptor('path', 'The folder', true, 'string'), new CliCommandParameterDescriptor('to', 'The new path', true, 'string'), jsonParam];
    async run(command: CliProcessCommand, out: ICliOutput, options: QdSecretsApiOptions): Promise<number> {
        const path = (text(command, 'path') ?? getPositionals(command)[0] ?? '').replace(/^\/+|\/+$/g, '');
        const to = (text(command, 'to') ?? '').replace(/^\/+|\/+$/g, '');
        if (!path || !to) return fail(out, 'usage: secrets folder-rename <path> --to <new path>');
        try {
            const result = await options.secrets.renameFolder(path, to);
            audit(options, 'secrets.folder.rename', `${path} -> ${to} (${result.renamed} renamed)`);
            if (flag(command, 'json')) out.text(JSON.stringify(result));
            else {
                out.success(`Renamed ${printable(path)} to ${printable(to)}: ${result.renamed} secret(s) moved, ${result.references.updated} reference(s) rewritten.`);
                for (const u of result.unrewritten) out.info(`${u.kind} ${printable(u.name)} still mentions an old name: change it by hand.`);
            }
            return 0;
        } catch (err) {
            return vaultError(out, err);
        }
    }
}

class SecretsRulesProcessor extends SecretsProcessor {
    command = 'rules';
    readOnly: boolean | undefined = true;
    description = 'Shows who may use, read, reveal, change and administer a secret';
    requiredPermissions = [SECRETS_READ];
    acceptsValue = true;
    /** True for `rules-set`, which changes the rules. */
    protected readonly writes: boolean = false;
    parameters = [nameParam, ...ruleParams, jsonParam];
    async run(command: CliProcessCommand, out: ICliOutput, options: QdSecretsApiOptions): Promise<number> {
        const name = nameOf(command, out, 'secrets rules <name> [--rule kind:id=actions] [--clear] [--no-inherit]', false);
        if (!name) return 1;
        const rules = parseRules(command, out);
        if (rules === null) return 1;
        const changes = rules !== undefined || flag(command, 'clear') || flag(command, 'no-inherit') || command.args?.inherit === true;
        if (!this.writes && changes) return fail(out, 'to change the rules use rules-set');
        if (this.writes && !changes) return fail(out, 'give --rule kind:id=actions, --clear or --no-inherit');
        try {
            const existing = await view(options).describe(name);
            if (!existing) return fail(out, `no secret ${printable(name)}`);
            if (changes) {
                if (existing.managed) return fail(out, `${printable(name)} is managed by the server and takes no rules`);
                if (!options.secrets.explicitlyGranted(name, personOf(options), 'admin', false)) return fail(out, 'changing the rules of a secret needs secrets:admin or the admin right on it');
                await options.secrets.setRules(name, rules ?? [], flag(command, 'no-inherit') ? false : command.args?.inherit === true ? true : undefined);
                audit(options, 'secrets.rules', `${name}: ${(rules ?? []).length} rule(s)${flag(command, 'no-inherit') ? ', not inherited' : ''}`);
            }
            // What the route tells: only the folders this person may read
            const access = view(options).readableAccess(name, options.secrets.explainAccess(name));
            if (flag(command, 'json')) out.text(JSON.stringify(access));
            else rulesText(out, access);
            return 0;
        } catch (err) {
            return vaultError(out, err);
        }
    }
}

class SecretsRulesSetProcessor extends SecretsRulesProcessor {
    command = 'rules-set';
    readOnly: boolean | undefined = undefined; // the read-only mark of its base class does not apply
    description = 'Sets who may use, read, reveal, change and administer a secret (needs secrets:admin or the admin right on it)';
    requiredPermissions = [SECRETS_WRITE];
    protected readonly writes: boolean = true;
}

class SecretsAccessProcessor extends SecretsProcessor {
    command = 'access';
    readOnly = true;
    description = 'Who can do what with a secret: the rules that apply, or --check <kind:id> --action <action> for one subject';
    requiredPermissions = [SECRETS_READ];
    acceptsValue = true;
    parameters = [
        envParam,
        nameParam,
        new CliCommandParameterDescriptor('check', 'Ask for one subject: user:ann, group:dev, token:<id>, plugin:<id>, flow:<id>', false, 'string'),
        new CliCommandParameterDescriptor('action', `The action asked about: ${QD_SECRET_ACTIONS.join(', ')} (default read)`, false, 'string'),
        jsonParam,
    ];
    async run(command: CliProcessCommand, out: ICliOutput, options: QdSecretsApiOptions): Promise<number> {
        const name = nameOf(command, out, 'secrets access <name> [--check <kind:id>] [--action <action>]');
        if (!name) return 1;
        try {
            const check = text(command, 'check');
            if (check !== undefined) {
                const action = text(command, 'action') ?? 'read';
                if (!(QD_SECRET_ACTIONS as readonly string[]).includes(action)) return fail(out, `action is one of ${QD_SECRET_ACTIONS.join(', ')}`);
                // The route's decision: not found for a secret that is hidden or not there (an administrator may check a name that is not there yet)
                const checked = view(options).checkAccess(name, check, action as QdSecretAction);
                if (!checked) return fail(out, `no secret ${printable(name)}`);
                const answer = { name, action, ...checked };
                if (flag(command, 'json')) out.text(JSON.stringify(answer));
                else out.info(`${check} ${answer.allowed ? 'may' : 'may not'} ${action} ${printable(name)} (${answer.reason})`);
                return 0;
            }
            const access = await view(options).explainAccess(name);
            if (!access) return fail(out, `no secret ${printable(name)}`);
            if (flag(command, 'json')) out.text(JSON.stringify(access));
            else rulesText(out, access);
            return 0;
        } catch (err) {
            return vaultError(out, err);
        }
    }
}

class SecretsEnvsProcessor extends SecretsProcessor {
    command = 'envs';
    readOnly = true;
    description = 'The environment this server runs in and the environments a secret can have a value for';
    requiredPermissions = [SECRETS_READ];
    parameters = [jsonParam];
    async run(command: CliProcessCommand, out: ICliOutput, options: QdSecretsApiOptions): Promise<number> {
        const answer = { environment: options.secrets.environment ?? null, environments: options.secrets.knownEnvironments() };
        if (flag(command, 'json')) out.text(JSON.stringify(answer));
        else {
            out.info(answer.environment ? `This server runs in ${answer.environment}.` : 'This server has no environment: it reads the base values.');
            out.info(`Environments: ${answer.environments.join(', ') || '(none)'}`);
        }
        return 0;
    }
}

const rowsTable = (out: ICliOutput, rows: readonly TransferRow[]): void => {
    out.table(
        rows.map((r) => [printable(r.originalName ? `${r.name} (was ${r.originalName})` : r.name), r.environment ?? '', r.action, r.type, fieldsText(r.fields), printable(r.reason ?? '')]),
        [col.code('Name'), col.text('Env'), col.text('Action'), col.text('Type'), col.text('Fields'), col.text('Reason')],
    );
    const c = countRows(rows);
    out.info(`${c.create} to create, ${c.update} to change, ${c.same} unchanged, ${c.invalid} invalid`);
};
const namesArg = (command: CliProcessCommand): string[] | undefined => {
    const raw = text(command, 'names');
    return raw ? raw.split(',').map((n) => n.trim()).filter(Boolean) : undefined;
};
/** The passphrase of an export or a restore: from a file of the secrets-input folder or a prompt, never an argument. */
async function passphraseOf(command: CliProcessCommand, out: ICliOutput, options: QdSecretsApiOptions): Promise<string | undefined> {
    const file = text(command, 'passphrase-file');
    if (file !== undefined) return readInputFile(options, file).toString('utf8').replace(/\r?\n$/, '');
    if (!out.interactive) {
        fail(out, 'this terminal cannot ask for the passphrase: pass --passphrase-file <name> (a file of the secrets-input folder); a passphrase is never taken from an argument');
        return undefined;
    }
    const value = await out.password('Passphrase');
    if (!value) {
        fail(out, 'no passphrase given');
        return undefined;
    }
    return value;
}
/** Takes a slot of a limit the router shares; false (after an error line) when there is none. */
const slotOf = (out: ICliOutput, limit: { reserve(key: string): unknown; retryAfterMs(key: string): number } | undefined, what: string): boolean => {
    if (!limit) return true;
    const key = getQdCaller()?.userName ?? 'anonymous';
    if (limit.reserve(key) !== undefined) return true;
    fail(out, `too many ${what}: try again in ${Math.max(1, Math.ceil(limit.retryAfterMs(key) / 60_000))} minute(s)`);
    return false;
};

class SecretsImportProcessor extends SecretsProcessor {
    command = 'import';
    destructive = true;
    description = 'Imports a .env or JSON file of the secrets-input folder: a preview of what would be created or changed, and with --apply the writing';
    requiredPermissions = [SECRETS_WRITE];
    acceptsValue = true;
    parameters = [
        new CliCommandParameterDescriptor('file', 'The file, a name inside the secrets-input folder of the data folder', true, 'string'),
        new CliCommandParameterDescriptor('format', 'env or json (default: json for a .json file, else env)', false, 'string'),
        new CliCommandParameterDescriptor('folder', 'Put the secrets in this folder', false, 'string'),
        envParam,
        new CliCommandParameterDescriptor('type', 'text (one secret per entry, default) or keyvalue (the whole file is one secret, named by --name)', false, 'string'),
        new CliCommandParameterDescriptor('name', 'The name of the secret for --type keyvalue', false, 'string'),
        new CliCommandParameterDescriptor('keep-names', 'Keep the keys as they are (default: lower case, _ becomes -)', false, 'boolean'),
        new CliCommandParameterDescriptor('names', 'Only these rows (names, comma separated); default every row that is new or changed', false, 'string'),
        new CliCommandParameterDescriptor('comment', 'Why (kept with the versions)', false, 'string'),
        new CliCommandParameterDescriptor('apply', 'Write the rows; without it only the preview is shown', false, 'boolean'),
        jsonParam,
    ];
    async run(command: CliProcessCommand, out: ICliOutput, options: QdSecretsApiOptions): Promise<number> {
        const file = text(command, 'file');
        if (!file) return fail(out, 'usage: secrets import --file <name> [--format env|json] [--folder <path>] [--env <name>] [--apply]');
        const env = envArg(command, out);
        if (env === null) return 1;
        try {
            const content = readInputFile(options, file).toString('utf8');
            const format = text(command, 'format') ?? (file.toLowerCase().endsWith('.json') ? 'json' : 'env');
            const comment = text(command, 'comment');
            const by = getQdCaller()?.userName ?? 'anonymous';
            const plan = await buildImport(
                view(options),
                { format, content, ...(text(command, 'folder') ? { folder: text(command, 'folder') } : {}), ...(env ? { env } : {}), ...(text(command, 'type') ? { type: text(command, 'type') } : {}), ...(text(command, 'name') ? { name: text(command, 'name') } : {}), keepNames: flag(command, 'keep-names') },
                by,
                comment,
            );
            if (!flag(command, 'apply')) {
                if (flag(command, 'json')) out.text(JSON.stringify({ items: plan.rows, counts: countRows(plan.rows) }));
                else rowsTable(out, plan.rows);
                return 0;
            }
            const result = await applyTransfer(view(options), plan, namesArg(command));
            audit(options, 'secrets.import', `${result.created} created, ${result.updated} updated, ${result.same} unchanged`);
            void auditTransferItems(async (e, d) => void audit(options, e, d), 'secrets.import.item', result.items.filter((i) => i.action === 'create' || i.action === 'update').map((i) => ({ ...i, what: i.action === 'create' ? 'created' : 'updated' })));
            if (flag(command, 'json')) out.text(JSON.stringify(result));
            else out.success(`Imported: ${result.created} created, ${result.updated} changed, ${result.same} unchanged.`);
            return 0;
        } catch (err) {
            if (err instanceof TransferRequestError) return fail(out, Object.entries(err.fields).map(([k, v]) => `${k}: ${v}`).join('; '));
            return vaultError(out, err);
        }
    }
}

class SecretsExportProcessor extends SecretsProcessor {
    command = 'export';
    description = 'Exports secrets as a file encrypted with a passphrase (written to the secrets-input folder); there is no plain export';
    requiredPermissions = [SECRETS_ADMIN];
    parameters = [
        new CliCommandParameterDescriptor('passphrase-file', 'A file of the secrets-input folder that holds the passphrase (at least 12 characters); without it you are asked', false, 'string'),
        new CliCommandParameterDescriptor('paths', 'Only these secrets and folders (comma separated); default all', false, 'string'),
        new CliCommandParameterDescriptor('history', 'Include the older versions', false, 'boolean'),
        jsonParam,
    ];
    async run(command: CliProcessCommand, out: ICliOutput, options: QdSecretsApiOptions): Promise<number> {
        const dir = options.inputDir;
        if (!dir) return fail(out, 'exporting to a file is not available on this server');
        try {
            const passphrase = await passphraseOf(command, out, options);
            if (passphrase === undefined) return 1;
            if (passphrase.length < SECRET_EXPORT_MIN_PASSPHRASE) return fail(out, `the passphrase needs at least ${SECRET_EXPORT_MIN_PASSPHRASE} characters`);
            const paths = text(command, 'paths')?.split(',').map((p) => p.trim()).filter(Boolean);
            if (paths?.some((p) => !isValidSecretName(p.replace(/^\/+|\/+$/g, '')))) return fail(out, 'paths are secret names or folders');
            if (!slotOf(out, options.transferLimits?.exports, 'exports')) return 1;
            const { items, skipped } = view(options).exportItems({ ...(paths?.length ? { paths } : {}), history: flag(command, 'history') });
            if (!items.length) return fail(out, 'there is nothing to export');
            const file = await sealExportFile(JSON.stringify({ format: 1, exportedAt: new Date().toISOString(), items }), passphrase);
            const details = `${items.length} secret(s)${skipped ? `, ${skipped} unreadable left out` : ''}${paths?.length ? `, paths ${paths.join(' ')}` : ''}${flag(command, 'history') ? ', with history' : ''}`;
            if (!(await auditNow(options, 'secrets.export', details))) return fail(out, 'the export could not be audited, so the file is not written');
            let itemsAudited = true;
            await auditTransferItems(async (e, d) => void (itemsAudited = (await auditNow(options, e, d)) && itemsAudited), 'secrets.export.item', items.map((i) => ({ name: String(i.name), ...(i.environment ? { environment: i.environment } : {}), what: 'exported' })));
            if (!itemsAudited) return fail(out, 'the export could not be audited, so the file is not written');
            fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
            const day = new Date().toISOString().slice(0, 10);
            let name = `secrets-${day}.qd`;
            for (let i = 2; fs.existsSync(path.join(dir, name)); i++) name = `secrets-${day}-${i}.qd`;
            fs.writeFileSync(path.join(dir, name), file, { mode: 0o600, flag: 'wx' });
            if (flag(command, 'json')) out.text(JSON.stringify({ count: items.length, skipped, file: name }));
            else out.success(`Exported ${items.length} secret(s) to ${name} in the secrets-input folder. Keep the passphrase: without it the file cannot be opened.`);
            return 0;
        } catch (err) {
            return vaultError(out, err);
        }
    }
}

class SecretsRestoreFileProcessor extends SecretsProcessor {
    command = 'restore-file';
    destructive = true;
    description = 'Restores secrets from an export file of the secrets-input folder: a preview (what would be created or overwritten), and with --apply the writing, all or nothing';
    requiredPermissions = [SECRETS_ADMIN];
    parameters = [
        new CliCommandParameterDescriptor('file', 'The export file, a name inside the secrets-input folder', true, 'string'),
        new CliCommandParameterDescriptor('passphrase-file', 'A file of the secrets-input folder that holds the passphrase; without it you are asked', false, 'string'),
        new CliCommandParameterDescriptor('names', 'Only these secrets (names, comma separated; their environments come along); default all', false, 'string'),
        new CliCommandParameterDescriptor('comment', 'Why (kept with the versions)', false, 'string'),
        new CliCommandParameterDescriptor('apply', 'Write the rows; without it only the preview is shown', false, 'boolean'),
        jsonParam,
    ];
    async run(command: CliProcessCommand, out: ICliOutput, options: QdSecretsApiOptions): Promise<number> {
        const file = text(command, 'file');
        if (!file) return fail(out, 'usage: secrets restore-file --file <name> [--passphrase-file <name>] [--apply]');
        try {
            const content = readInputFile(options, file).toString('utf8');
            const passphrase = await passphraseOf(command, out, options);
            if (passphrase === undefined) return 1;
            if (!slotOf(out, options.transferLimits?.openings, 'tries at opening a file')) return 1;
            let plain: string;
            try {
                plain = await openExportFile(content, passphrase);
            } catch (err) {
                if (err instanceof SecretExportFileError) return fail(out, err.message);
                throw err;
            }
            const plan: TransferPlan = await buildRestore(view(options), itemsOfExport(plain).items, getQdCaller()?.userName ?? 'anonymous', text(command, 'comment'));
            if (!flag(command, 'apply')) {
                const counts = countRows(plan.rows);
                if (flag(command, 'json')) out.text(JSON.stringify({ items: plan.rows, counts, overwrites: counts.update, total: plan.rows.length, historyRestored: false }));
                else {
                    rowsTable(out, plan.rows);
                    if (counts.update) out.info(`${counts.update} existing secret(s) would be overwritten.`);
                }
                return 0;
            }
            const result = await applyTransfer(view(options), plan, namesArg(command));
            audit(options, 'secrets.restore.file', `${result.created} created, ${result.updated} overwritten, ${result.same} unchanged`);
            void auditTransferItems(async (e, d) => void audit(options, e, d), 'secrets.restore.file.item', result.items.filter((i) => i.action === 'create' || i.action === 'update').map((i) => ({ ...i, what: i.action === 'create' ? 'created' : 'overwritten' })));
            if (flag(command, 'json')) out.text(JSON.stringify({ ...result, historyRestored: false }));
            else out.success(`Restored: ${result.created} created, ${result.updated} overwritten, ${result.same} unchanged. The older versions in the file are not restored.`);
            return 0;
        } catch (err) {
            if (err instanceof TransferRequestError) return fail(out, Object.entries(err.fields).map(([k, v]) => `${k}: ${v}`).join('; '));
            return vaultError(out, err);
        }
    }
}

// Mounts of external backends (spec 1b.8)

const mountsOf = (options: QdSecretsApiOptions, out: ICliOutput) => {
    if (options.mounts) return options.mounts;
    fail(out, 'this server has no mounts');
    return undefined;
};

class SecretsMountsProcessor extends SecretsProcessor {
    command = 'mounts';
    readOnly = true;
    description = 'Lists the mounts: folders of the vault that hold the secrets of an external backend, with their state';
    requiredPermissions = [SECRETS_READ];
    parameters = [jsonParam];
    async run(command: CliProcessCommand, out: ICliOutput, options: QdSecretsApiOptions): Promise<number> {
        const mounts = mountsOf(options, out);
        if (!mounts) return 1;
        // What the route tells: the mounts under folders this person may read, without their addresses and credentials
        const shown: QdSecretMountInfo[] = [];
        for (const info of mounts.list({}).items) {
            const mine = await view(options).mountSeen(info);
            if (mine) shown.push(mine);
        }
        const result = { items: shown, total: shown.length };
        if (flag(command, 'json')) {
            out.text(JSON.stringify(result));
            return 0;
        }
        out.table(
            result.items.map((m) => [printable(m.id), printable(m.path), printable(m.backend), m.state, m.count, m.readOnly || !m.writable ? 'read-only' : 'read-write', printable(m.lastRefreshAt ?? ''), printable(m.lastError ?? '')]),
            [col.code('Mount'), col.code('Path'), col.text('Backend'), col.text('State'), col.number('Secrets'), col.text('Access'), col.text('Last read'), col.text('Last error')],
        );
        return 0;
    }
}

class SecretsMountBackendsProcessor extends SecretsProcessor {
    command = 'mount-backends';
    readOnly = true;
    description = 'Lists the kinds of external vault this server can mount, with what each takes';
    requiredPermissions = [SECRETS_READ];
    parameters = [jsonParam];
    async run(command: CliProcessCommand, out: ICliOutput, options: QdSecretsApiOptions): Promise<number> {
        const mounts = mountsOf(options, out);
        if (!mounts) return 1;
        const items = mounts.backends().map((b) => ({ id: b.id, title: b.title, capabilities: b.capabilities, fields: b.settings.map((f) => ({ key: f.key, type: f.type, required: f.validation?.required === true })) }));
        if (flag(command, 'json')) {
            out.text(JSON.stringify(items));
            return 0;
        }
        if (!items.length) out.info('No backend is installed: add a plugin such as secrets-hashicorp, secrets-aws or secrets-azure.');
        else out.table(items.map((b) => [printable(b.id), printable(b.title), b.capabilities.write ? 'yes' : 'no', b.capabilities.versions ? 'yes' : 'no', printable(b.fields.map((f) => `${f.key}${f.required ? '*' : ''}`).join(', '))]), [col.code('Backend'), col.text('Title'), col.text('Write'), col.text('Versions'), col.text('Settings')]);
        return 0;
    }
}

const mountParams = [
    new CliCommandParameterDescriptor('backend', 'The kind of vault (see mount-backends)', true, 'string'),
    new CliCommandParameterDescriptor('id', 'The name of the mount (default: the path with - for /)', false, 'string'),
    new CliCommandParameterDescriptor('setting', 'A setting of the backend as key=value (several with commas): addresses, regions, names; never a credential', false, 'string'),
    new CliCommandParameterDescriptor('secret', 'A credential of the backend: its key (asked without echo), key=@file (a file of the secrets-input folder) or key=secret://name (a shared secret)', false, 'string'),
    new CliCommandParameterDescriptor('refresh-seconds', 'How often the secrets are read again (30 to 86400, default 300)', false, 'string'),
    new CliCommandParameterDescriptor('max-stale-seconds', 'How long the last values are served when the backend cannot be reached (default 86400)', false, 'string'),
    new CliCommandParameterDescriptor('read-only', 'Never write to the backend', false, 'boolean'),
    new CliCommandParameterDescriptor('description', 'What the mount is for', false, 'string'),
    jsonParam,
];

/** The settings of a mount from `--setting` and `--secret` (a credential is asked for without echo or read from a file, never taken from an argument). */
async function mountSettings(command: CliProcessCommand, out: ICliOutput, options: QdSecretsApiOptions): Promise<Record<string, unknown> | undefined> {
    const list = (name: string): string[] => {
        const raw = command.args?.[name];
        return (Array.isArray(raw) ? raw : typeof raw === 'string' ? [raw] : []).flatMap((v) => String(v).split(',')).map((v) => v.trim()).filter(Boolean);
    };
    const settings: Record<string, unknown> = {};
    for (const entry of list('setting')) {
        const at = entry.indexOf('=');
        if (at <= 0) {
            fail(out, `--setting is key=value (got ${printable(entry)})`);
            return undefined;
        }
        const value = entry.slice(at + 1);
        settings[entry.slice(0, at)] = value === 'true' ? true : value === 'false' ? false : /^-?\d+$/.test(value) ? Number(value) : value;
    }
    for (const entry of list('secret')) {
        const at = entry.indexOf('=');
        const key = at < 0 ? entry : entry.slice(0, at);
        const source = at < 0 ? undefined : entry.slice(at + 1);
        if (source?.startsWith('@')) settings[key] = readInputFile(options, source.slice(1)).toString('utf8').replace(/\r?\n$/, '');
        else if (source?.startsWith('secret://')) settings[key] = { secretRef: source.slice('secret://'.length) };
        else if (source === undefined) {
            if (!out.interactive) {
                fail(out, `this terminal cannot ask for ${printable(key)}: pass --secret ${printable(key)}=@<file> (a file of the secrets-input folder)`);
                return undefined;
            }
            const value = await out.password(`${printable(key)}`);
            if (!value) {
                fail(out, `no value given for ${printable(key)}`);
                return undefined;
            }
            settings[key] = value;
        } else {
            fail(out, '--secret is a key (asked without echo), key=@file or key=secret://name: a credential is never taken from an argument');
            return undefined;
        }
    }
    return settings;
}

const numberArg = (command: CliProcessCommand, name: string): number | undefined => {
    const raw = command.args?.[name];
    if (raw === undefined || raw === false) return undefined;
    const n = typeof raw === 'number' ? raw : typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : NaN;
    return Number.isInteger(n) ? n : -1;
};

class SecretsMountAddProcessor extends SecretsProcessor {
    command = 'mount-add';
    description = 'Mounts an external vault at a folder of the vault: its secrets appear there (read at start and on its interval, kept in memory only)';
    requiredPermissions = [SECRETS_ADMIN];
    acceptsValue = true;
    parameters = [new CliCommandParameterDescriptor('path', 'The folder to mount at (vault/prod)', true, 'string'), ...mountParams];
    async run(command: CliProcessCommand, out: ICliOutput, options: QdSecretsApiOptions): Promise<number> {
        const mounts = mountsOf(options, out);
        if (!mounts) return 1;
        const mountPath = (text(command, 'path') ?? getPositionals(command)[0] ?? '').replace(/^\/+|\/+$/g, '');
        const backend = text(command, 'backend');
        if (!mountPath || !backend) return fail(out, 'usage: secrets mount-add <path> --backend <id> [--setting key=value] [--secret key] [--read-only]');
        try {
            const settings = await mountSettings(command, out, options);
            if (!settings) return 1;
            const refresh = numberArg(command, 'refresh-seconds');
            const stale = numberArg(command, 'max-stale-seconds');
            const info = await mounts.create({
                path: mountPath,
                backend,
                settings: settings as never,
                ...(text(command, 'id') ? { id: text(command, 'id') } : {}),
                ...(text(command, 'description') ? { description: text(command, 'description') } : {}),
                ...(refresh !== undefined ? { refreshSeconds: refresh } : {}),
                ...(stale !== undefined ? { maxStaleSeconds: stale } : {}),
                ...(flag(command, 'read-only') ? { readOnly: true } : {}),
            });
            audit(options, 'secrets.mount.create', `${info.id} (${info.path})`);
            if (flag(command, 'json')) out.text(JSON.stringify(info));
            else out.success(`Mounted ${printable(info.backend)} at ${printable(info.path)} as ${printable(info.id)}: ${info.state}, ${info.count} secret(s)${info.lastError ? ` (${printable(info.lastError)})` : ''}.`);
            return 0;
        } catch (err) {
            if (err instanceof QdSecretMountError && err.fields) return fail(out, Object.entries(err.fields).map(([k, v]) => `${printable(k)} ${v}`).join('; '));
            return vaultError(out, err);
        }
    }
}

class SecretsMountTestProcessor extends SecretsProcessor {
    command = 'mount-test';
    description = 'Tries a saved mount (its id), or a backend with settings before saving it (--backend); a message never holds a credential';
    requiredPermissions = [SECRETS_ADMIN];
    acceptsValue = true;
    parameters = [new CliCommandParameterDescriptor('mount', 'The id of a saved mount', false, 'string'), ...mountParams.map((p) => (p.name === 'backend' ? new CliCommandParameterDescriptor('backend', 'Without a saved mount: the kind of vault to try', false, 'string') : p))];
    async run(command: CliProcessCommand, out: ICliOutput, options: QdSecretsApiOptions): Promise<number> {
        const mounts = mountsOf(options, out);
        if (!mounts) return 1;
        const id = text(command, 'mount') ?? getPositionals(command)[0];
        const backend = text(command, 'backend');
        if (!id && !backend) return fail(out, 'usage: secrets mount-test <id>  or  secrets mount-test --backend <id> [--setting key=value] [--secret key]');
        const limit = options.mountTests;
        const actor = getQdCaller()?.userName ?? 'anonymous';
        if (limit && limit.reserve(actor) === undefined) return fail(out, 'too many tests: try again in a minute');
        try {
            const settings = id ? undefined : await mountSettings(command, out, options);
            if (!id && !settings) return 1;
            const result = await mounts.test(id ?? { backend: backend!, settings: settings as never });
            audit(options, 'secrets.mount.test', id ?? `(unsaved ${backend})`);
            if (flag(command, 'json')) out.text(JSON.stringify(result));
            else if (result.ok) out.success(`OK${result.serverVersion ? `, ${printable(result.serverVersion)}` : ''}${result.secrets !== undefined ? `, ${result.secrets} secret(s)` : ''} (${result.latencyMs} ms).`);
            else out.error(`Failed: ${printable(result.message ?? 'no answer')}`);
            return result.ok ? 0 : 1;
        } catch (err) {
            if (err instanceof QdSecretMountError && err.fields) return fail(out, Object.entries(err.fields).map(([k, v]) => `${printable(k)} ${v}`).join('; '));
            return vaultError(out, err);
        }
    }
}

class SecretsMountRefreshProcessor extends SecretsProcessor {
    command = 'mount-refresh';
    description = 'Reads a mount\'s backend now instead of at the next interval';
    requiredPermissions = [SECRETS_ADMIN];
    acceptsValue = true;
    parameters = [new CliCommandParameterDescriptor('mount', 'The id of the mount', true, 'string'), jsonParam];
    async run(command: CliProcessCommand, out: ICliOutput, options: QdSecretsApiOptions): Promise<number> {
        const mounts = mountsOf(options, out);
        if (!mounts) return 1;
        const id = text(command, 'mount') ?? getPositionals(command)[0];
        if (!id) return fail(out, 'usage: secrets mount-refresh <id>');
        try {
            const info = await mounts.refresh(id);
            audit(options, 'secrets.mount.refresh', id);
            if (flag(command, 'json')) out.text(JSON.stringify(info));
            else if (info.state === 'ok') out.success(`Read ${info.count} secret(s) from ${printable(info.backend)}.`);
            else out.error(`${printable(info.id)} is ${info.state}: ${printable(info.lastError ?? 'the backend did not answer')}`);
            return info.state === 'ok' ? 0 : 1;
        } catch (err) {
            return vaultError(out, err);
        }
    }
}

class SecretsMountRmProcessor extends SecretsProcessor {
    command = 'mount-rm';
    destructive = true;
    description = 'Removes a mount: its secrets leave the vault (the backend is not touched); its credentials are deleted';
    requiredPermissions = [SECRETS_ADMIN];
    acceptsValue = true;
    parameters = [new CliCommandParameterDescriptor('mount', 'The id of the mount', true, 'string')];
    async run(command: CliProcessCommand, out: ICliOutput, options: QdSecretsApiOptions): Promise<number> {
        const mounts = mountsOf(options, out);
        if (!mounts) return 1;
        const id = text(command, 'mount') ?? getPositionals(command)[0];
        if (!id) return fail(out, 'usage: secrets mount-rm <id>');
        const was = mounts.get(id);
        try {
            if (!(await mounts.delete(id))) return fail(out, `there is no mount ${printable(id)}`);
        } catch (err) {
            return vaultError(out, err);
        }
        audit(options, 'secrets.mount.delete', `${id} (${was?.path ?? '?'})`);
        out.success(`Removed the mount ${printable(id)}.`);
        return 0;
    }
}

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
            new SecretsFoldersProcessor(options),
            new SecretsFolderProcessor(options),
            new SecretsFolderSetProcessor(options),
            new SecretsFolderRmProcessor(options),
            new SecretsFolderRenameProcessor(options),
            new SecretsRulesProcessor(options),
            new SecretsRulesSetProcessor(options),
            new SecretsAccessProcessor(options),
            new SecretsEnvsProcessor(options),
            new SecretsMountsProcessor(options),
            new SecretsMountBackendsProcessor(options),
            new SecretsMountAddProcessor(options),
            new SecretsMountTestProcessor(options),
            new SecretsMountRefreshProcessor(options),
            new SecretsMountRmProcessor(options),
            new SecretsImportProcessor(options),
            new SecretsExportProcessor(options),
            new SecretsRestoreFileProcessor(options),
            new SecretsMigrateProcessor(options),
            new SecretsRekeyProcessor(options),
        ];
    }

    /** Without a sub-command: the status (the root has no permission of its own, so it is checked here). */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return this.status.handleOutputAsync(command, out);
    }
}
