import { addConfigHints, type CliConfigSettingDefinition, type CliConfigValue, type CliConfigVisibleWhen } from '@qodalis/cli-server-abstractions';
import type { DockerHostConfig } from './engine';
import type { DockerSettings } from './service';

/** The settings of the plugin (config provider `docker`, section `settings`; also `qodalis.config` of its package.json). */
export const dockerSettings: CliConfigSettingDefinition[] = [
    {
        key: 'endpoint',
        label: 'Endpoint',
        description: 'The default host: unix:///var/run/docker.sock, tcp://host:2375, tcp://host:2376 (TLS) or https://host:2376. The socket is root-equivalent, so there is no default.',
        type: 'string',
        required: true,
        validation: { max: 500 },
    },
    { key: 'tlsCa', label: 'TLS CA file', description: 'Path of the PEM file of the CA of the default host', type: 'string', validation: { max: 500 } },
    { key: 'tlsCert', label: 'TLS certificate file', description: 'Path of the PEM client certificate of the default host', type: 'string', validation: { max: 500 } },
    { key: 'tlsKey', label: 'TLS key file', description: 'Path of the PEM client key of the default host', type: 'string', validation: { max: 500 } },
    { key: 'tlsVerify', label: 'Verify the certificate', description: 'Verify the certificate of the engine', type: 'boolean', default: true },
    {
        key: 'hosts',
        label: 'More hosts',
        description: 'Other hosts as JSON: { "<name>": { "endpoint": "...", "tlsCa": "...", "tlsCert": "...", "tlsKey": "...", "tlsVerify": true } }; names are a-z, 0-9 and -, up to 32 characters, and local is the default host',
        type: 'json',
        default: {},
    },
    { key: 'readOnly', label: 'Read only', description: 'Refuse every change (actions, pulls, exec, removals)', type: 'boolean', default: false },
    {
        key: 'hide',
        label: 'Hidden containers',
        description: 'Containers nobody sees: names with * wildcards (postgres*) or label:<key>[=<value>]',
        type: 'string[]',
        default: [],
    },
    {
        key: 'protect',
        label: 'Protected containers',
        description: 'Containers that can be read but not changed: names with * wildcards or label:<key>[=<value>]',
        type: 'string[]',
        default: [],
    },
    {
        key: 'composeRoots',
        label: 'Compose folders',
        description: 'Folders whose compose files may be shown on a stack (absolute paths); empty: no compose file is ever read',
        type: 'string[]',
        default: [],
    },
    {
        key: 'allowUnprotected',
        label: 'Allow unprotected callers',
        description: 'Serve callers that are not signed in (a server without the users plugin). The Docker socket is root-equivalent: leave it off unless the server is not reachable by anyone else',
        type: 'boolean',
        default: false,
    },
    {
        key: 'bindMounts',
        label: 'Bind-mountable folders',
        description: 'Host folders a created or edited container may bind-mount (absolute paths); a bind source must be one of them or lie under one. The folders are on the engine\'s machine, so list only folders whose content the admins control. Empty: bind mounts are refused',
        type: 'string[]',
        default: [],
    },
    {
        key: 'allowPrivileged',
        label: 'Allow privileged containers',
        description: 'Allow a created or edited container to ask for power over the host: privileged, capAdd, devices, securityOpt and the host network, pid, ipc, userns and cgroupns modes. An edit keeps what the container already has',
        type: 'boolean',
        default: false,
    },
    {
        key: 'composeCommand',
        label: 'Compose command',
        description: 'The compose CLI, words split like a shell line and run without a shell: docker compose (default) or docker-compose. It must be installed on the machine the server runs on',
        type: 'string',
        default: 'docker compose',
        validation: { max: 500 },
    },
    {
        key: 'composeHosts',
        label: 'Compose hosts',
        description: 'The hosts compose may change (default: local only). Compose reads env_file, build contexts, file secrets and includes from the server\'s disk and sends them to the engine, so other hosts are off unless listed',
        type: 'string[]',
        default: ['local'],
    },
    {
        key: 'composeEnv',
        label: 'Compose environment',
        description: 'Names of the server\'s environment variables the compose CLI may see (for ${VAR} in compose files); nothing else of the server\'s environment is passed, and names starting with DOCKER_ or COMPOSE_ are ignored',
        type: 'string[]',
        default: [],
    },
    {
        key: 'composeTimeoutSeconds',
        label: 'Compose time limit (seconds)',
        description: 'Time limit of one compose up (down has 120 s)',
        type: 'number',
        default: 900,
        validation: { min: 10, max: 3600 },
    },
    {
        key: 'statsIntervalSeconds',
        label: 'Stats sampling interval (seconds)',
        description: 'Seconds between two samples of the running containers (the Overview charts); 0 turns the sampler off, 1-4 are used as 5',
        type: 'number',
        default: 30,
        validation: { min: 0, max: 3600 },
    },
    {
        key: 'statsHistoryHours',
        label: 'Stats history (hours)',
        description: 'How long samples and event counts are kept in memory',
        type: 'number',
        default: 24,
        validation: { min: 1, max: 168 },
    },
    { key: 'timeoutSeconds', label: 'Timeout (seconds)', description: 'Timeout of one Engine API call (not of streams, pulls or exec)', type: 'number', default: 15, validation: { min: 1, max: 120 } },
];

/** The TLS files and the verification matter only to a `tcp://` or `https://` endpoint (older Consoles show them whenever the endpoint is set). */
const TLS_ENDPOINT: CliConfigVisibleWhen = { key: 'endpoint', notEmpty: true, startsWith: ['tcp://', 'https://'] };

/** Form of the settings: four groups, the TLS files only for a TCP endpoint, the other hosts as rows, the lists as choices (keys and stored values unchanged). */
addConfigHints(dockerSettings, {
    endpoint: { group: 'Engine', placeholder: 'unix:///var/run/docker.sock' },
    timeoutSeconds: { group: 'Engine', unit: 'seconds' },
    hosts: {
        group: 'Engine',
        items: {
            keyField: 'name',
            fields: [
                { key: 'name', label: 'Name', type: 'string', required: true, validation: { pattern: '^[a-z0-9][a-z0-9-]{0,31}$' }, placeholder: 'staging' },
                { key: 'endpoint', label: 'Endpoint', type: 'string', required: true, validation: { max: 500 }, placeholder: 'tcp://10.0.0.5:2376' },
                { key: 'tlsCa', label: 'TLS CA file', type: 'string', validation: { max: 500 }, placeholder: '/etc/docker/certs/ca.pem' },
                { key: 'tlsCert', label: 'TLS certificate file', type: 'string', validation: { max: 500 }, placeholder: '/etc/docker/certs/cert.pem' },
                { key: 'tlsKey', label: 'TLS key file', type: 'string', validation: { max: 500 }, placeholder: '/etc/docker/certs/key.pem' },
                { key: 'tlsVerify', label: 'Verify the certificate', type: 'boolean', default: true },
            ],
        },
    },
    tlsCa: { group: 'TLS', visibleWhen: TLS_ENDPOINT, placeholder: '/etc/docker/certs/ca.pem' },
    tlsCert: { group: 'TLS', visibleWhen: TLS_ENDPOINT, placeholder: '/etc/docker/certs/cert.pem' },
    tlsKey: { group: 'TLS', visibleWhen: TLS_ENDPOINT, placeholder: '/etc/docker/certs/key.pem' },
    tlsVerify: { group: 'TLS', visibleWhen: TLS_ENDPOINT },
    composeRoots: { group: 'Compose', placeholder: '/srv/stacks' },
    composeCommand: { group: 'Compose', placeholder: 'docker compose' },
    composeHosts: { group: 'Compose', choices: { provider: 'docker.hosts' } },
    composeEnv: { group: 'Compose', placeholder: 'TZ' },
    composeTimeoutSeconds: { group: 'Compose', unit: 'seconds' },
    readOnly: { group: 'Safety' },
    hide: { group: 'Safety', choices: { provider: 'docker.containers', allowCustom: true }, placeholder: 'postgres*' },
    protect: { group: 'Safety', choices: { provider: 'docker.containers', allowCustom: true }, placeholder: 'label:protected' },
    allowUnprotected: { group: 'Safety' },
    bindMounts: { group: 'Safety', placeholder: '/srv/data' },
    allowPrivileged: { group: 'Safety' },
    statsIntervalSeconds: { group: 'Stats', advanced: true, unit: 'seconds' },
    statsHistoryHours: { group: 'Stats', advanced: true, unit: 'hours' },
});

const text = (value: CliConfigValue | undefined): string => (typeof value === 'string' ? value.trim() : '');
const list = (value: CliConfigValue | undefined): string[] => (Array.isArray(value) ? value.map(String).map((s) => s.trim()).filter(Boolean) : []);

/** The plugin's settings from a provider's `value(section, key)`, read on every call. */
export function readDockerSettings(value: (key: string) => CliConfigValue | undefined): DockerSettings {
    const hosts = value('hosts');
    let parsed: unknown = hosts;
    if (typeof hosts === 'string') {
        try {
            parsed = JSON.parse(hosts);
        } catch {
            parsed = {};
        }
    }
    const timeout = Number(value('timeoutSeconds'));
    const composeTimeout = Number(value('composeTimeoutSeconds'));
    const number = (key: string, fallback: number, min: number, max: number): number => {
        const raw = value(key);
        const n = raw === undefined || raw === null || raw === '' ? NaN : Number(raw);
        return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.floor(n))) : fallback;
    };
    return {
        endpoint: text(value('endpoint')),
        tlsCa: text(value('tlsCa')) || undefined,
        tlsCert: text(value('tlsCert')) || undefined,
        tlsKey: text(value('tlsKey')) || undefined,
        tlsVerify: value('tlsVerify') !== false,
        hosts: parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, DockerHostConfig>) : {},
        readOnly: value('readOnly') === true,
        hide: list(value('hide')),
        protect: list(value('protect')),
        composeRoots: list(value('composeRoots')),
        allowUnprotected: value('allowUnprotected') === true,
        composeCommand: text(value('composeCommand')) || 'docker compose',
        composeHosts: value('composeHosts') === undefined ? ['local'] : list(value('composeHosts')),
        composeEnv: list(value('composeEnv')),
        bindMounts: list(value('bindMounts')),
        allowPrivileged: value('allowPrivileged') === true,
        composeTimeoutSeconds: Number.isFinite(composeTimeout) && composeTimeout >= 10 ? Math.min(3600, composeTimeout) : 900,
        statsIntervalSeconds: number('statsIntervalSeconds', 30, 0, 3600),
        statsHistoryHours: number('statsHistoryHours', 24, 1, 168),
        timeoutSeconds: Number.isFinite(timeout) && timeout >= 1 ? Math.min(120, timeout) : 15,
    };
}
