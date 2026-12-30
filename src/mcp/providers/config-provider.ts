import {
    QD_CONFIG_SECRET_MASK,
    QdConfigPermissions,
    type CliOutputBlock,
    type QdConfigEntryView,
    qdConfigContext,
    isQdConfigError,
    type QdConfigContext,
    type QdConfigValue,
    type IQdConfigService,
} from '@qodalis/server-abstractions';
import { authHasPermission, type QdServerAuthContext, type IQdServerAuth } from '../../auth/qd-server-auth';
import { McpTool, McpToolProvider, mcpError, mcpJson, mcpObjectSchema } from '../mcp-types';

/**
 * `config_list`, `config_get` (read-only, `config:read`) and `config_set` (`config:write`, not
 * read-only: hidden by the endpoint's `readOnly` option and the MCP client's `QD_READ_ONLY`).
 * Secrets are never returned.
 */
export class ConfigMcpToolProvider implements McpToolProvider {
    readonly name = 'config';

    constructor(
        private readonly service: IQdConfigService,
        private readonly getAuth: () => IQdServerAuth | undefined,
        /**
         * Why the current caller may not use these permissions (an anonymous caller on a server without
         * sign-in is refused `config:write` unless `allowAnonymousAdmin`), or undefined.
         */
        private readonly refuse?: (permissions: string[]) => string | undefined,
    ) {}

    private context(auth: QdServerAuthContext | undefined): QdConfigContext {
        const server = this.getAuth();
        if (!server?.protectServer || !auth) {
            // No caller: everything but what anonymous callers are refused (writes show as not writable)
            const anonymous = qdConfigContext(undefined, 'mcp');
            return { ...anonymous, hasPermission: (p) => !this.refuse?.([p]) };
        }
        return {
            caller: { userId: auth.userId, userName: auth.userName, permissions: auth.permissions },
            hasPermission: (p) => authHasPermission(server, auth, p),
            via: 'mcp',
        };
    }

    private async run(fn: () => Promise<McpToolResultLike>): Promise<McpToolResultLike> {
        try {
            return await fn();
        } catch (err) {
            if (isQdConfigError(err)) {
                const body = err.toJSON();
                return { text: JSON.stringify(body, null, 2), structured: body as Record<string, unknown>, isError: true };
            }
            throw err;
        }
    }

    /**
     * The dry run of `config_set`: for each key the value now and the one it would get, a secret (or any sensitive setting) as the mask on both sides
     * (never a value, not even the old one), and whether a restart is needed. It runs the same refusals as the call (permission, anonymous callers, an
     * unknown or fixed setting, a stale version) as an error callout. Nothing is saved.
     */
    private async previewSet(args: Record<string, unknown>, auth: QdServerAuthContext | undefined): Promise<CliOutputBlock[]> {
        const danger = (value: string): CliOutputBlock[] => [{ type: 'callout', tone: 'danger', value } as CliOutputBlock];
        try {
            const refusal = this.getAuth()?.protectServer && auth ? undefined : this.refuse?.([QdConfigPermissions.Write]);
            if (refusal) return danger(refusal);
            const provider = await this.service.get(String(args.provider), this.context(auth));
            const section = provider.sections.find((s) => s.id === args.section);
            if (!section) return danger(`unknown config section: ${provider.id}.${String(args.section)}`);
            if (section.mutable === false) return danger(`the section ${provider.id}.${section.id} cannot be changed`);
            if (typeof args.version === 'string' && section.version !== null && section.version !== args.version) return danger(`the section was changed since version ${args.version}; read it again with config_get`);
            const changes = (args.changes ?? {}) as Record<string, QdConfigValue>;
            const rows: unknown[][] = [];
            const problems: string[] = [];
            let restart = false;
            const text = (value: unknown): string => (value === null || value === undefined ? '(not set)' : typeof value === 'string' ? value : JSON.stringify(value));
            for (const [key, next] of Object.entries(changes)) {
                const entry: QdConfigEntryView | undefined = section.entries.find((e) => e.key === key);
                if (!entry) {
                    if (!section.allowCustomKeys) problems.push(`unknown setting: ${provider.id}.${section.id}.${key}`);
                    else rows.push([key, '(not set)', text(next)]);
                    continue;
                }
                if (entry.mutable === false) {
                    problems.push(`${key} cannot be changed`);
                    continue;
                }
                restart ||= entry.requiresRestart === true;
                if (entry.type === 'secret' || entry.sensitive) rows.push([key, entry.isSet ? QD_CONFIG_SECRET_MASK : '(not set)', next === null || next === undefined || next === '' ? '(cleared)' : QD_CONFIG_SECRET_MASK]);
                else rows.push([key, text(entry.value), next === null ? `${text(entry.default)} (default)` : text(next)]);
            }
            if (problems.length) return danger(problems.join('\n'));
            const blocks: CliOutputBlock[] = [{ type: 'table', headers: ['Setting', 'Now', 'New'], rows } as CliOutputBlock];
            if (restart) blocks.push({ type: 'callout', tone: 'warning', title: 'Restart required', value: 'At least one of these settings takes effect after the server restarts.' } as CliOutputBlock);
            return blocks;
        } catch (err) {
            // A preview never throws: whatever refused is shown as the reason
            return danger(err instanceof Error ? err.message : String(err));
        }
    }

    getTools(): McpTool[] {
        return [
            {
                name: 'config_list',
                description: "The server's config providers (where each reads its settings from, and the store a stored one saves changes to), the default store, and their sections (ids, titles, whether writable, versions); read a section with config_get",
                inputSchema: mcpObjectSchema(),
                requiredPermissions: [QdConfigPermissions.Read],
                annotations: { readOnlyHint: true },
                call: (_args, ctx) =>
                    this.run(async () => {
                        const providers = await this.service.list(this.context(ctx.auth));
                        return mcpJson({
                            defaultStore: this.service.describeDefaultStore(),
                            providers: providers.map((p) => ({
                                id: p.id,
                                title: p.title,
                                description: p.description,
                                writable: p.writable,
                                storage: p.storage,
                                ...(p.store ? { store: p.store } : {}),
                                sections: p.sections.map((s) => ({ id: s.id, title: s.title, mutable: s.mutable, version: s.version, keys: s.entries.length })),
                            })),
                        });
                    }),
            },
            {
                name: 'config_get',
                description: 'A config provider, one of its sections, or one setting (provider, section, key): values, defaults, sources and validation rules; secrets show only isSet',
                inputSchema: mcpObjectSchema(
                    {
                        provider: { type: 'string', description: 'Provider id (config_list)' },
                        section: { type: 'string', description: 'Section id (optional)' },
                        key: { type: 'string', description: 'Setting key (optional, with section)' },
                    },
                    ['provider'],
                ),
                requiredPermissions: [QdConfigPermissions.Read],
                annotations: { readOnlyHint: true },
                call: (args, ctx) =>
                    this.run(async () => {
                        const provider = await this.service.get(String(args.provider), this.context(ctx.auth));
                        if (args.section === undefined || args.section === null) return mcpJson({ provider });
                        const section = provider.sections.find((s) => s.id === args.section);
                        if (!section) return mcpError(`unknown config section: ${provider.id}.${String(args.section)}`);
                        if (args.key === undefined || args.key === null) return mcpJson({ provider: provider.id, section });
                        const entry = section.entries.find((e) => e.key === args.key);
                        if (!entry) return mcpError(`unknown setting: ${provider.id}.${section.id}.${String(args.key)}`);
                        return mcpJson({ provider: provider.id, section: section.id, version: section.version, entry });
                    }),
            },
            {
                name: 'config_set',
                description:
                    'Changes settings of a config section: changes maps keys to new values (null resets to the default, clears a secret); pass the version from config_get to refuse a stale change. Answers per-key errors when invalid',
                inputSchema: mcpObjectSchema(
                    {
                        provider: { type: 'string', description: 'Provider id' },
                        section: { type: 'string', description: 'Section id' },
                        changes: { type: 'object', description: 'Key to new value (null resets)' },
                        version: { type: 'string', description: 'The section version the change is based on (optional)' },
                    },
                    ['provider', 'section', 'changes'],
                ),
                requiredPermissions: [QdConfigPermissions.Write],
                annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
                preview: async (args, ctx) => ({ blocks: await this.previewSet(args, ctx.auth) }),
                call: (args, ctx) =>
                    this.run(async () => {
                        const refusal = this.getAuth()?.protectServer && ctx.auth ? undefined : this.refuse?.([QdConfigPermissions.Write]);
                        if (refusal) return mcpError(refusal);
                        const result = await this.service.update(
                            String(args.provider),
                            String(args.section),
                            {
                                changes: args.changes as Record<string, QdConfigValue>,
                                ...(typeof args.version === 'string' ? { version: args.version } : {}),
                            },
                            this.context(ctx.auth),
                        );
                        return mcpJson({ ...result });
                    }),
            },
        ];
    }
}

type McpToolResultLike = Awaited<ReturnType<McpTool['call']>>;
