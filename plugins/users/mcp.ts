import { matchesText, pageOf } from '@qodalis/server-abstractions';
import type { AuthService } from './services/auth-service';
import type { DirectoryService } from './services/directory-service';
import { UsersPermissions as P } from './permissions';
import type { User } from './models';

// The server's MCP tool shapes, repeated here so the plugin does not depend on the server package
type PropertySchema = { type: 'string' | 'integer'; description?: string; default?: unknown; minimum?: number; maximum?: number; maxLength?: number };
type ToolResult = { text: string; structured?: Record<string, unknown>; isError: boolean };

export interface UsersMcpTool {
    name: string;
    description: string;
    inputSchema: { type: 'object'; properties: Record<string, PropertySchema>; required: string[]; additionalProperties: false };
    requiredPermissions: string[];
    annotations: { readOnlyHint: true };
    call(args: Record<string, unknown>): Promise<ToolResult>;
}

const schema = (properties: Record<string, PropertySchema>, required: string[] = []): UsersMcpTool['inputSchema'] => ({ type: 'object', properties, required, additionalProperties: false });
const ok = (value: Record<string, unknown>): ToolResult => ({ text: JSON.stringify(value, null, 2), structured: value, isError: false });
const error = (message: string): ToolResult => ({ text: message, isError: true });
const byName = <T extends { name: string }>(a: T, b: T): number => (a.name.toLowerCase() < b.name.toLowerCase() ? -1 : a.name.toLowerCase() > b.name.toLowerCase() ? 1 : 0);
const iso = (ms: number | undefined): string | undefined => (typeof ms === 'number' ? new Date(ms).toISOString() : undefined);

/** An account as the tools show it: an explicit list of fields (never the credentials, the sessions, the tokens or the free `data` of the account). */
function accountOf(u: User): Record<string, unknown> {
    const lastSignIn = iso(u.lastLoginAt);
    return { id: u.id, name: u.name, email: u.email, groups: [...(u.groups ?? [])], disabled: !!u.disabled, ...(lastSignIn ? { lastSignIn } : {}) };
}

/**
 * The accounts as three read-only tools: the same directory as the routes `GET /users`, `GET /users/:id(/permissions)` and `GET /groups`, with the
 * permission those routes need for reading (`users:read`; the member counts of the groups need it too).
 */
export class UsersMcpToolProvider {
    readonly name = 'users';

    constructor(
        private readonly directory: () => DirectoryService,
        private readonly authService: () => AuthService,
    ) {}

    getTools(): UsersMcpTool[] {
        return [
            {
                name: 'users_list',
                description: 'Lists the accounts of this server (name, email, groups, disabled, last sign-in), filtered by text',
                inputSchema: schema({
                    q: { type: 'string', description: 'Text to look for in the name, email and groups', maxLength: 200 },
                    page: { type: 'integer', description: 'Page, from 1', default: 1, minimum: 1 },
                    size: { type: 'integer', description: 'Rows per page (1-100)', default: 20, minimum: 1, maximum: 100 },
                }),
                requiredPermissions: [P.UsersRead],
                annotations: { readOnlyHint: true },
                call: async (args) => {
                    const page = Number.isInteger(args.page) && (args.page as number) >= 1 ? (args.page as number) : 1;
                    const size = Number.isInteger(args.size) && (args.size as number) >= 1 ? Math.min(100, args.size as number) : 20;
                    const all = (await this.directory().listUsers()).filter((u) => matchesText(args.q, u.name, u.email, ...u.groups)).sort(byName);
                    const found = pageOf(all, { skip: (page - 1) * size, size } as never);
                    return ok({ items: found.items.map(accountOf), total: found.total });
                },
            },
            {
                name: 'users_get',
                description: 'One account by its name or id: groups and the permissions they give',
                inputSchema: schema({ user: { type: 'string', description: 'The name or the id of the account', maxLength: 200 } }, ['user']),
                requiredPermissions: [P.UsersRead],
                annotations: { readOnlyHint: true },
                call: async (args) => {
                    const key = typeof args.user === 'string' ? args.user.trim() : '';
                    if (!key) return error("Invalid arguments for tool users_get: argument 'user' must be a non-empty string");
                    const user = await this.directory().getUserOr404(key).catch(() => undefined);
                    if (!user) return error('user not found');
                    return ok({ ...accountOf(user), permissions: await this.authService().getEffectivePermissions(user) });
                },
            },
            {
                name: 'users_groups',
                description: 'Lists the groups with their description, permissions and number of members',
                inputSchema: schema({}),
                requiredPermissions: [P.UsersRead],
                annotations: { readOnlyHint: true },
                call: async () => {
                    const groups = (await this.directory().listGroupsWithCounts()).sort(byName);
                    return ok({
                        items: groups.map((g) => ({ name: g.name, ...(g.description ? { description: g.description } : {}), permissions: [...g.permissions], memberCount: g.memberCount })),
                        total: groups.length,
                    });
                },
            },
        ];
    }
}
