import { hasCliPermission } from '@qodalis/cli-server-abstractions';
import { getCliCaller } from './cli-caller';

/**
 * Why the caller of a command may not use a permission, with the message of the routes (`forbidden: missing permission ...`),
 * or undefined. A signed-in caller needs the permission; an anonymous one (a server without sign-in) is refused the
 * administrator permissions unless `allowAnonymous` says the host allows it (`undefined`: no rule, as before).
 */
export function commandPermissionRefusal(permission: string | undefined, allowAnonymous?: (permission: string) => boolean): string | undefined {
    if (!permission) return undefined;
    const caller = getCliCaller();
    const allowed = caller ? hasCliPermission(caller.permissions, permission) : !allowAnonymous || allowAnonymous(permission);
    return allowed ? undefined : `forbidden: missing permission ${permission}`;
}
