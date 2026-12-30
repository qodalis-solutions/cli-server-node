/** The `identity` terminal command (contract section 8): `providers`, `links [--user <name>]`, `unlink <provider> [--user <name>]`. */
import {
    CliCommandParameterDescriptor,
    CliCommandProcessor,
    col,
    getQdCaller,
    getPositionals,
    hasQdPermission,
    type CliProcessCommand,
    type ICliCommandProcessor,
    type ICliOutput,
} from '@qodalis/server-abstractions';
import { UsersPermissions, type UsersPluginResult } from '@qodalis/server-plugin-users';
import type { IdentityService } from './service';

const userParam = new CliCommandParameterDescriptor('user', 'The user (default: you); another user needs the users:read permission (users:update to unlink)', false, 'string');

function fail(out: ICliOutput, message: string): number {
    out.error(`Error: ${message}`);
    return 1;
}

const when = (ms: number) => new Date(ms).toISOString().replace('T', ' ').slice(0, 16);

abstract class IdentityProcessor extends CliCommandProcessor {
    constructor(
        protected readonly service: IdentityService,
        protected readonly users: UsersPluginResult,
    ) {
        super();
    }

    /** The user the command is about: `--user`, else the signed-in caller; the permission is needed for someone else. */
    protected async subject(command: CliProcessCommand, permission: string): Promise<{ id: string; name: string; own: boolean } | string> {
        const caller = getQdCaller();
        const named = typeof command.args?.user === 'string' ? command.args.user.trim() : '';
        // The operator's rights apply only when the server is not protected (decided from its configuration, not from the caller's absence)
        const unprotected = !this.users.protectServer;
        if (!named || (caller && (named === caller.userName || named === caller.userId))) {
            if (!caller) return 'sign in first, or name a user with --user';
            return { id: caller.userId, name: caller.userName, own: true };
        }
        if (!caller && !unprotected) return 'sign in first';
        if (caller && !hasQdPermission(caller.permissions, permission)) return `forbidden: missing permission ${permission}`;
        const user = await this.users.userStore.getUser(named);
        return user ? { id: user.id, name: user.name, own: false } : `user not found: ${named}`;
    }
}

class ProvidersProcessor extends IdentityProcessor {
    command = 'providers';
    readOnly = true;
    description = 'Lists the sign-in providers: id, title, configured, enabled';
    parameters = [];

    async handleOutputAsync(_command: CliProcessCommand, out: ICliOutput): Promise<number> {
        const providers = this.service.registered();
        if (providers.length === 0) {
            out.info('No sign-in providers are registered.');
            return 0;
        }
        out.table(
            providers.map((p) => [p.id, p.title, p.configured() ? 'yes' : 'no', (p.enabled?.() ?? true) ? 'yes' : 'no']),
            [col.code('Id'), col.text('Title'), col.text('Configured'), col.text('Enabled')],
        );
        return 0;
    }
}

class LinksProcessor extends IdentityProcessor {
    command = 'links';
    readOnly = true;
    description = 'Lists the accounts linked to you (or to --user)';
    parameters = [userParam];
    examples = [{ command: 'identity links', description: 'Your linked sign-in accounts' }];

    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        const who = await this.subject(command, UsersPermissions.UsersRead);
        if (typeof who === 'string') return fail(out, who);
        const view = await this.service.linksView(who.id);
        out.keyValue([
            { key: 'User', value: who.name },
            { key: 'Password', value: view.hasPassword ? 'set' : 'not set' },
        ]);
        if (view.links.length === 0) {
            out.info('No linked accounts.');
            return 0;
        }
        out.table(
            view.links.map((l) => [l.provider, l.login ?? '', l.email ?? '', when(l.createdAt), when(l.lastUsedAt)]),
            [col.code('Provider'), col.text('Login'), col.text('Email'), col.text('Linked'), col.text('Last used')],
        );
        return 0;
    }
}

class UnlinkProcessor extends IdentityProcessor {
    command = 'unlink';
    destructive = true;
    description = 'Unlinks a provider from you (or from --user)';
    acceptsValue = true;
    parameters = [userParam];
    examples = [{ command: 'identity unlink github', description: 'Stop signing in with GitHub' }];

    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        const provider = getPositionals(command)[0];
        if (!provider) return fail(out, 'name the provider: identity unlink <provider>');
        const who = await this.subject(command, UsersPermissions.UsersUpdate);
        if (typeof who === 'string') return fail(out, who);
        const caller = getQdCaller();
        // Your own sign-in methods change with a session only, never with an API token
        if (who.own && caller?.tokenId) return fail(out, 'API tokens cannot change sign-in methods');
        try {
            await this.service.unlink(who.id, provider, { name: caller?.userName ?? 'terminal', ...(caller ? { id: caller.userId, permissions: caller.permissions, tokenId: caller.tokenId } : {}) }, who.own);
        } catch (e) {
            return fail(out, e instanceof Error ? e.message : String(e));
        }
        out.success(`Unlinked ${provider} from ${who.name}.`);
        return 0;
    }
}

/** `identity`: `providers`, `links`, `unlink`. */
export class CliIdentityCommandProcessor extends CliCommandProcessor {
    command = 'identity';
    readOnly = true;
    description = 'Sign-in providers and the accounts linked to a user';
    module = 'identity';
    icon = '🪪';
    processors: ICliCommandProcessor[];
    private readonly providers: ProvidersProcessor;

    constructor(service: IdentityService, users: UsersPluginResult) {
        super();
        this.providers = new ProvidersProcessor(service, users);
        this.processors = [this.providers, new LinksProcessor(service, users), new UnlinkProcessor(service, users)];
    }

    handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number | void> {
        return this.providers.handleOutputAsync(command, out);
    }
}
