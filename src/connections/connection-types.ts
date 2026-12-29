import * as path from 'node:path';
import type { CliConfigSettingDefinition, CliConfigValue, CliConnectionTypeDescriptor } from '@qodalis/cli-server-abstractions';

const field = (key: string, label: string, type: CliConfigSettingDefinition['type'], extra: Partial<CliConfigSettingDefinition> = {}): CliConfigSettingDefinition => ({ key, label, type, ...extra });
const required = { required: true };
const port = (value: number): CliConfigSettingDefinition => field('port', 'Port', 'number', { default: value, endpoint: true, validation: { min: 1, max: 65535 } });
const override = (placeholder: string): CliConfigSettingDefinition =>
    field('connectionString', 'Connection string', 'secret', {
        description: 'Overrides the other fields: handed to the driver as written. For options the form does not cover.',
        placeholder,
        advanced: true,
    });

const text = (value: unknown): string => (typeof value === 'string' ? value : value === null || value === undefined ? '' : String(value));
const enc = encodeURIComponent;
/** An IPv6 host (it holds a colon) goes in brackets in URL forms. */
const urlHost = (host: string): string => (host.includes(':') && !host.startsWith('[') ? `[${host}]` : host);
const userInfo = (user: string, password: string): string => (!user && !password ? '' : `${enc(user)}${password ? `:${enc(password)}` : ''}@`);
/** A value in an ADO.NET style string: wrapped in `{}` (with `}` doubled) when it holds `;` or starts or ends with a space. */
const adoValue = (value: string): string => (value.includes(';') || value !== value.trim() ? `{${value.replace(/}/g, '}}')}}` : value);

/** A URL split into the user name and password of its `user:password@` and the URL without them (text is cut, nothing else of the URL is touched). */
export function splitUrlCredentials(url: string): { url: string; username?: string; password?: string } {
    const match = /^([A-Za-z][A-Za-z0-9+.-]*:\/\/)([^/?#]*)(.*)$/s.exec(url);
    if (!match) return { url };
    const at = match[2].lastIndexOf('@');
    if (at < 0) return { url };
    const info = match[2].slice(0, at);
    const decode = (v: string): string => {
        try {
            return decodeURIComponent(v);
        } catch {
            return v;
        }
    };
    const colon = info.indexOf(':');
    const username = decode(colon < 0 ? info : info.slice(0, colon));
    const password = colon < 0 ? '' : decode(info.slice(colon + 1));
    return { url: `${match[1]}${match[2].slice(at + 1)}${match[3]}`, ...(username ? { username } : {}), ...(password ? { password } : {}) };
}

const hostPort = (s: Record<string, CliConfigValue>): string => `${urlHost(text(s.host))}:${text(s.port)}`;

/** The built-in types: the form of each and how its connection string is composed for Node's drivers. */
export const BUILTIN_CONNECTION_TYPES: CliConnectionTypeDescriptor[] = [
    {
        id: 'postgres',
        title: 'PostgreSQL',
        kind: 'sql',
        dialect: 'postgres',
        defaultPort: 5432,
        fields: [
            field('host', 'Host', 'string', { endpoint: true, validation: required, placeholder: 'db.example.com' }),
            port(5432),
            field('database', 'Database', 'string', { validation: required }),
            field('username', 'User name', 'string'),
            field('password', 'Password', 'secret'),
            field('ssl', 'SSL', 'enum', { default: 'off', endpoint: true, validation: { options: ['off', 'require', 'verify-full'] } }),
            override('postgres://user:password@host:5432/database?application_name=qcli'),
        ],
        compose: (s) => `postgres://${userInfo(text(s.username), text(s.password))}${hostPort(s)}/${enc(text(s.database))}${s.ssl === 'require' || s.ssl === 'verify-full' ? `?sslmode=${s.ssl}` : ''}`,
    },
    {
        id: 'mysql',
        title: 'MySQL',
        kind: 'sql',
        dialect: 'mysql',
        defaultPort: 3306,
        fields: [
            field('host', 'Host', 'string', { endpoint: true, validation: required, placeholder: 'db.example.com' }),
            port(3306),
            field('database', 'Database', 'string', { validation: required }),
            field('username', 'User name', 'string'),
            field('password', 'Password', 'secret'),
            field('ssl', 'SSL', 'enum', { default: 'off', endpoint: true, validation: { options: ['off', 'require'] } }),
            override('mysql://user:password@host:3306/database'),
        ],
        compose: (s) => `mysql://${userInfo(text(s.username), text(s.password))}${hostPort(s)}/${enc(text(s.database))}${s.ssl === 'require' ? '?ssl=true' : ''}`,
    },
    {
        id: 'mssql',
        title: 'SQL Server',
        kind: 'sql',
        dialect: 'mssql',
        defaultPort: 1433,
        fields: [
            field('host', 'Host', 'string', { endpoint: true, validation: required, placeholder: 'sql.example.com' }),
            port(1433),
            field('database', 'Database', 'string', { validation: required }),
            field('username', 'User name', 'string'),
            field('password', 'Password', 'secret'),
            field('encrypt', 'Encrypt', 'boolean', { default: true, endpoint: true }),
            field('trustServerCertificate', 'Trust the server certificate', 'boolean', { default: false, endpoint: true }),
            override('Server=host,1433;Database=database;User Id=user;Password=password'),
        ],
        compose: (s) =>
            `Server=${text(s.host)},${text(s.port)};Database=${adoValue(text(s.database))};` +
            `${text(s.username) ? `User Id=${adoValue(text(s.username))};` : ''}${text(s.password) ? `Password=${adoValue(text(s.password))};` : ''}` +
            `Encrypt=${s.encrypt === false ? 'false' : 'true'};TrustServerCertificate=${s.trustServerCertificate === true ? 'true' : 'false'}`,
    },
    {
        id: 'sqlite',
        title: 'SQLite',
        kind: 'sql',
        dialect: 'sqlite',
        fields: [field('file', 'File', 'string', { validation: required, description: 'A relative file is kept under the connections folder of the data folder.', placeholder: 'app.db' })],
        compose: (s, context) => {
            const file = text(s.file);
            if (!file) return undefined;
            return path.isAbsolute(file) || !context?.dataDir ? file : path.join(context.dataDir, 'connections', file);
        },
    },
    {
        id: 'mongodb',
        title: 'MongoDB',
        kind: 'mongodb',
        defaultPort: 27017,
        fields: [
            field('connectionString', 'Connection string', 'secret', { validation: { required: true, pattern: '^mongodb(\\+srv)?://' }, placeholder: 'mongodb://user:password@host:27017' }),
            field('database', 'Database', 'string', { validation: required }),
        ],
    },
    {
        id: 'redis',
        title: 'Redis',
        kind: 'redis',
        defaultPort: 6379,
        fields: [
            field('host', 'Host', 'string', { endpoint: true, validation: required, placeholder: 'cache.example.com' }),
            port(6379),
            field('username', 'User name', 'string'),
            field('password', 'Password', 'secret'),
            field('database', 'Database', 'number', { default: 0, validation: { min: 0 } }),
            field('tls', 'TLS', 'boolean', { default: false, endpoint: true }),
            override('redis://user:password@host:6379/0'),
        ],
        compose: (s) => `${s.tls === true ? 'rediss' : 'redis'}://${userInfo(text(s.username), text(s.password))}${hostPort(s)}/${text(s.database)}`,
    },
    {
        id: 'elasticsearch',
        title: 'Elasticsearch',
        kind: 'elasticsearch',
        defaultPort: 9200,
        fields: [
            field('node', 'Node', 'url', { endpoint: true, validation: required, placeholder: 'https://es.example.com:9200' }),
            field('username', 'User name', 'string'),
            field('password', 'Password', 'secret'),
            field('apiKey', 'API key', 'secret'),
        ],
        compose: (s) => text(s.node) || undefined,
        // `https://user:password@host` in the node: the credentials go to the fields (the password is kept in the vault), the node keeps no secret
        normalize: (patch) => {
            const node = patch.node;
            if (typeof node !== 'string') return patch;
            const split = splitUrlCredentials(node);
            if (split.url === node) return patch;
            const out: Record<string, CliConfigValue | { secretRef: string }> = { ...patch, node: split.url };
            if (split.username !== undefined && (patch.username === undefined || patch.username === '' || patch.username === null)) out.username = split.username;
            if (split.password !== undefined && (patch.password === undefined || patch.password === '' || patch.password === null)) out.password = split.password;
            return out;
        },
    },
    {
        id: 'rabbitmq',
        title: 'RabbitMQ',
        kind: 'rabbitmq',
        defaultPort: 5672,
        fields: [
            field('host', 'Host', 'string', { endpoint: true, validation: required, placeholder: 'mq.example.com' }),
            port(5672),
            field('vhost', 'Virtual host', 'string', { default: '/' }),
            field('username', 'User name', 'string'),
            field('password', 'Password', 'secret'),
            field('tls', 'TLS', 'boolean', { default: false, endpoint: true }),
            override('amqp://user:password@host:5672/%2F'),
        ],
        compose: (s) => `${s.tls === true ? 'amqps' : 'amqp'}://${userInfo(text(s.username), text(s.password))}${hostPort(s)}/${enc(text(s.vhost) || '/')}`,
    },
];

const isUnset = (value: unknown): boolean => value === undefined || value === null;

/** The settings with the type's defaults filled in for the fields left out (or null). */
export function withFieldDefaults(descriptor: CliConnectionTypeDescriptor, settings: Record<string, CliConfigValue>): Record<string, CliConfigValue> {
    const out: Record<string, CliConfigValue> = {};
    for (const f of descriptor.fields) if (!isUnset(f.default)) out[f.key] = f.default as CliConfigValue;
    for (const [key, value] of Object.entries(settings)) if (!isUnset(value)) out[key] = value;
    return out;
}

/**
 * The connection string for the server's own drivers: the `connectionString` field when the type has one and it is set (it is
 * handed over as written), else the type's composition from the settings (defaults and secrets resolved). Undefined when none can be built.
 */
export function composeConnectionString(descriptor: CliConnectionTypeDescriptor, settings: Record<string, CliConfigValue>, context: { dataDir?: string } = {}): string | undefined {
    const given = text(settings.connectionString);
    if (given && descriptor.fields.some((f) => f.key === 'connectionString')) return given;
    return descriptor.compose?.(settings, context);
}
