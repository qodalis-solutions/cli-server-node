import {
    CliCommandParameterDescriptor,
    CliCommandProcessor,
    QdConfigPermissions,
    CliProcessCommand,
    qdConfigContext,
    col,
    describeQdConfigStoreLine,
    describeQdConfigStoreName,
    getQdCaller,
    getPositionals,
    isQdConfigError,
    parseQdConfigInput,
    type QdConfigEntryView,
    type QdConfigProviderView,
    type QdConfigSectionView,
    type QdConfigValue,
    type ICliCommandProcessor,
    type IQdConfigService,
    type ICliOutput,
} from '@qodalis/server-abstractions';

/**
 * `--expected-version`: the section version a change is based on. Not `--version`: the web CLI answers that global
 * flag itself (it prints the command's version), so it would never reach the server; raw API callers may still send it.
 */
const expectedVersionParam = new CliCommandParameterDescriptor('expected-version', 'The section version the change is based on (refused when stale)', false, 'string');

function expectedVersionOf(command: CliProcessCommand): string | undefined {
    const value = command.args?.['expected-version'] ?? command.args?.version;
    return value !== undefined && value !== null && value !== true ? String(value) : undefined;
}

/** The caller of the command (protected servers), as a config context. */
function contextOf() {
    const caller = getQdCaller();
    return qdConfigContext(caller ? { userId: caller.userId, userName: caller.userName, permissions: caller.permissions } : undefined, 'terminal');
}

/** A value as printed: strings as they are, anything else as JSON; secrets as set / not set. */
export function formatConfigValue(entry: Pick<QdConfigEntryView, 'value' | 'sensitive' | 'isSet'>): string {
    if (entry.sensitive) return entry.isSet ? '(set)' : '(not set)';
    if (entry.value === null || entry.value === undefined) return '(none)';
    return typeof entry.value === 'string' ? entry.value : JSON.stringify(entry.value);
}

function errorText(err: unknown): string {
    if (isQdConfigError(err)) {
        const lines = [`Error: ${err.message}${err.version !== undefined ? ` (current version ${err.version})` : ''}`];
        for (const [key, message] of Object.entries(err.errors ?? {})) lines.push(`  ${key}: ${message}`);
        return lines.join('\n');
    }
    return `Error: ${err instanceof Error ? err.message : String(err)}`;
}

interface ConfigPath {
    provider: QdConfigProviderView;
    section?: QdConfigSectionView;
    /** The rest after the section: the key (may contain dots). */
    key?: string;
}

/**
 * Resolves `provider[.section[.key]]`: the provider id has no dots; the section is the longest
 * section id the rest starts with (ids and keys may contain dots).
 */
async function resolvePath(service: IQdConfigService, path: string): Promise<ConfigPath> {
    const [providerId, ...restParts] = path.split('.');
    const provider = await service.get(providerId, contextOf());
    const rest = restParts.join('.');
    if (!rest) return { provider };
    const section = provider.sections
        .filter((s) => rest === s.id || rest.startsWith(`${s.id}.`))
        .sort((a, b) => b.id.length - a.id.length)[0];
    if (!section) throw new Error(`unknown config section: ${providerId}.${rest}`);
    const key = rest.length > section.id.length ? rest.slice(section.id.length + 1) : undefined;
    return { provider, section, ...(key ? { key } : {}) };
}

/** A section's title: `cors.cors  CORS  (version 3)`, `(read-only)` without a version. */
function sectionTitle(provider: string, section: QdConfigSectionView): string {
    return `${provider}.${section.id}${section.title !== section.id ? `  ${section.title}` : ''}${section.version !== null ? `  (version ${section.version})` : '  (read-only)'}`;
}

/** A section as a panel: a table Key, Value, Type, Source, Mutable (bool), Restart (bool); `(no settings)` when empty. */
function writeSection(out: ICliOutput, provider: string, section: QdConfigSectionView): void {
    out.panel(sectionTitle(provider, section), (inner) => {
        if (section.entries.length === 0) return inner.text('(no settings)');
        inner.table(
            section.entries.map((e) => [e.key, formatConfigValue(e), e.type, e.source, e.mutable, e.requiresRestart]),
            [col.code('Key'), col.text('Value'), col.text('Type'), col.text('Source'), col.bool('Mutable'), col.bool('Restart')],
            { rowCommand: section.entries.map((e) => `config get ${provider}.${section.id}.${e.key}`) },
        );
    });
}

/** One setting: a heading (its path), a typed key-value, the action Reset when it can change. */
function writeEntry(out: ICliOutput, provider: string, section: QdConfigSectionView, e: QdConfigEntryView): void {
    const path = `${provider}.${section.id}.${e.key}`;
    out.heading(path, { icon: e.sensitive ? 'key' : undefined });
    const v = e.validation;
    const rules = v
        ? [
              v.required ? 'required' : '',
              v.min !== undefined ? `min ${v.min}` : '',
              v.max !== undefined ? `max ${v.max}` : '',
              v.pattern !== undefined ? `pattern ${v.pattern}` : '',
              v.options?.length ? `one of ${v.options.join(', ')}` : '',
          ].filter(Boolean)
        : [];
    out.keyValue([
        { key: 'Label', value: e.label },
        ...(e.description ? [{ key: 'Description', value: e.description }] : []),
        { key: 'Type', value: e.type },
        { key: 'Value', value: formatConfigValue(e) },
        ...(e.sensitive ? [] : [{ key: 'Default', value: formatConfigValue({ value: e.default, sensitive: false }) }]),
        { key: 'Source', value: e.source },
        { key: 'Origin', value: e.origin ?? 'default' },
        { key: 'Mutable', value: e.mutable, type: 'bool' as const },
        { key: 'Restart required', value: !!e.requiresRestart, type: 'bool' as const },
        ...(rules.length ? [{ key: 'Validation', value: rules.join('; ') }] : []),
        ...(section.version !== null ? [{ key: 'Version', value: section.version }] : []),
    ]);
    if (e.mutable && section.version !== null) out.actions([{ label: 'Reset', command: `config reset ${path}` }]);
}

/** A config error as one error text (exit code 1). */
function writeError(out: ICliOutput, err: unknown): number {
    out.error(errorText(err));
    return 1;
}

class ConfigListProcessor extends CliCommandProcessor {
    command = 'list';
    readOnly = true;
    description = 'Lists the config providers, the store each saves changes to, and their sections';
    requiredPermissions = [QdConfigPermissions.Read];

    constructor(private readonly service: IQdConfigService) {
        super();
    }

    /**
     * Output v2: a key-value Default store, then a table Provider, Title, Section, Settings (number), Version, Writable
     * (bool), Store, From; one row per section (a provider without sections has one row), each opening `config get`.
     */
    async handleOutputAsync(_command: CliProcessCommand, out: ICliOutput): Promise<number> {
        try {
            const providers = await this.service.list(contextOf());
            out.keyValue([{ key: 'Default store', value: describeQdConfigStoreLine(this.service.describeDefaultStore()) }]);
            if (providers.length === 0) {
                out.info('No config providers.');
                return 0;
            }
            const rows: unknown[][] = [];
            const commands: string[] = [];
            for (const p of providers) {
                const store = p.store ? describeQdConfigStoreName(p.store) : '';
                const from = p.storage?.sources?.length ? p.storage.sources.join(', ') : '';
                const sections = p.sections.length ? p.sections : [undefined];
                for (const s of sections) {
                    rows.push([p.id, p.title, s?.id ?? '', s ? s.entries.length : null, s && s.version !== null ? String(s.version) : '', p.writable, store, from]);
                    commands.push(s ? `config get ${p.id}.${s.id}` : `config get ${p.id}`);
                }
            }
            out.table(
                rows,
                [col.text('Provider'), col.text('Title'), col.text('Section'), col.number('Settings'), col.text('Version'), col.bool('Writable'), col.text('Store'), col.text('From')],
                { rowCommand: commands },
            );
            return 0;
        } catch (err) {
            return writeError(out, err);
        }
    }
}

class ConfigGetProcessor extends CliCommandProcessor {
    command = 'get';
    readOnly = true;
    description = 'Shows a provider, a section or one setting: config get <provider>[.<section>[.<key>]]';
    acceptsValue = true;
    valueRequired = true;
    requiredPermissions = [QdConfigPermissions.Read];
    examples = [
        { command: 'config get cors', description: 'Every section of the cors provider' },
        { command: 'config get cors.cors.allowedOrigins', description: 'One setting with its default, source and rules' },
    ];

    constructor(private readonly service: IQdConfigService) {
        super();
    }

    /**
     * Output v2: a provider: a heading (id and title), its description, a panel per section; a section: its panel;
     * a setting: a heading, a typed key-value and the action Reset.
     */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        try {
            const [path] = getPositionals(command);
            if (!path) return writeError(out, new Error('usage: config get <provider>[.<section>[.<key>]]'));
            const { provider, section, key } = await resolvePath(this.service, path);
            if (!section) {
                out.heading(`${provider.id}  ${provider.title}`);
                if (provider.description) out.text(provider.description);
                for (const s of provider.sections) writeSection(out, provider.id, s);
                return 0;
            }
            if (!key) {
                writeSection(out, provider.id, section);
                return 0;
            }
            const entry = section.entries.find((e) => e.key === key);
            if (!entry) return writeError(out, new Error(`unknown setting: ${provider.id}.${section.id}.${key}`));
            writeEntry(out, provider.id, section, entry);
            return 0;
        } catch (err) {
            return writeError(out, err);
        }
    }
}

class ConfigSetProcessor extends CliCommandProcessor {
    command = 'set';
    description = 'Changes a setting: config set <provider>.<section>.<key> <value> [--expected-version v]';
    acceptsValue = true;
    valueRequired = true;
    requiredPermissions = [QdConfigPermissions.Write];
    parameters = [expectedVersionParam];
    examples = [
        { command: 'config set cors.cors.allowedOrigins https://app.example.com,http://localhost:*', description: 'A list: comma-separated or a JSON array' },
        { command: 'config set mcp.mcp.readOnly true --expected-version 3', description: 'Refused when the section changed since version 3' },
        { command: 'config set custom.custom.motd "Hello there"', description: 'A free key of the custom provider' },
    ];

    constructor(private readonly service: IQdConfigService) {
        super();
    }

    /** Output v2: a success text, and a callout warning when the change needs a restart. */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        try {
            const [path, ...words] = getPositionals(command);
            if (!path || words.length === 0) return writeError(out, new Error('usage: config set <provider>.<section>.<key> <value> [--expected-version v]'));
            const { provider, section, key } = await resolvePath(this.service, path);
            if (!section || !key) return writeError(out, new Error('name a setting: <provider>.<section>.<key>'));
            const text = words.join(' ');
            const entry = section.entries.find((e) => e.key === key);
            let value: QdConfigValue;
            try {
                if (entry) {
                    value = parseQdConfigInput(entry.type, text);
                } else {
                    // A new key of a free section: JSON when it parses (numbers, booleans, lists), else the text
                    try {
                        value = JSON.parse(text) as QdConfigValue;
                    } catch {
                        value = text;
                    }
                }
            } catch (err) {
                out.error(`Error: validation failed\n  ${key}: ${(err as Error).message}`);
                return 1;
            }
            const version = expectedVersionOf(command);
            const result = await this.service.update(provider.id, section.id, { changes: { [key]: value }, ...(version ? { version } : {}) }, contextOf());
            const updated = result.section.entries.find((e) => e.key === key);
            const shown = updated ? formatConfigValue(updated) : '';
            out.success(`Updated ${provider.id}.${section.id}.${key}${shown ? ` = ${shown}` : ''} (version ${result.version})`);
            if (result.requiresRestart) out.callout('warning', 'Restart the server for the change to take effect.');
            return 0;
        } catch (err) {
            return writeError(out, err);
        }
    }
}

class ConfigResetProcessor extends CliCommandProcessor {
    command = 'reset';
    destructive = true;
    description = 'Resets a setting to its default (clears a secret, removes a free key): config reset <provider>.<section>.<key>';
    acceptsValue = true;
    valueRequired = true;
    requiredPermissions = [QdConfigPermissions.Write];
    parameters = [expectedVersionParam];
    examples = [{ command: 'config reset cors.cors.allowedOrigins', description: 'Back to the origins the server was started with' }];

    constructor(private readonly service: IQdConfigService) {
        super();
    }

    /** Output v2: a success text, and a callout warning when the change needs a restart. */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        try {
            const [path] = getPositionals(command);
            if (!path) return writeError(out, new Error('usage: config reset <provider>.<section>.<key>'));
            const { provider, section, key } = await resolvePath(this.service, path);
            if (!section || !key) return writeError(out, new Error('name a setting: <provider>.<section>.<key>'));
            const version = expectedVersionOf(command);
            const result = await this.service.update(provider.id, section.id, { changes: { [key]: null }, ...(version ? { version } : {}) }, contextOf());
            const updated = result.section.entries.find((e) => e.key === key);
            out.success(`Reset ${provider.id}.${section.id}.${key}${updated ? ` = ${formatConfigValue(updated)}` : ''} (version ${result.version})`);
            if (result.requiresRestart) out.callout('warning', 'Restart the server for the change to take effect.');
            return 0;
        } catch (err) {
            return writeError(out, err);
        }
    }
}

/**
 * `config`: the server's configuration from the terminal. `list`, `get <provider>[.<section>[.<key>]]`,
 * `set <provider>.<section>.<key> <value> [--expected-version v]`, `reset <provider>.<section>.<key>`.
 * `config:read` for the command, `config:write` for set and reset; secrets are accepted, never printed.
 */
export class CliConfigCommandProcessor extends CliCommandProcessor {
    command = 'config';
    description = "The server's configuration: list providers, show, change and reset settings";
    module = 'config';
    icon = '⚙️';
    requiredPermissions = [QdConfigPermissions.Read];
    processors: ICliCommandProcessor[];
    private readonly list: ConfigListProcessor;

    constructor(service: IQdConfigService) {
        super();
        this.list = new ConfigListProcessor(service);
        this.processors = [this.list, new ConfigGetProcessor(service), new ConfigSetProcessor(service), new ConfigResetProcessor(service)];
    }

    handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return this.list.handleOutputAsync(command, out);
    }
}
