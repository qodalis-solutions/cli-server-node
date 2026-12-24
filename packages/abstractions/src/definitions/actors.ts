/**
 * Actors: who may act (contract section 7c). `users` (ids or names), `groups` (the roles of the users plugin) and `permission`
 * (anyone who holds it), in any combination. Dependency-free; the permission matcher is the server's.
 */
import { hasCliPermission } from '../config/config-types';

export interface FlowActors {
    users?: string[];
    groups?: string[];
    permission?: string;
}

/** Who is asking: the account, the groups it is in (the users plugin knows them) and the permissions it holds. */
export interface FlowActorCandidate {
    userId?: string;
    userName?: string;
    groups?: string[];
    permissions?: string[];
}

export interface ActorIssue {
    code: string;
    field: string;
    message: string;
    severity: 'error';
}

const PERMISSION_PATTERN = /^[A-Za-z0-9_.:*-]{1,100}$/;
const lower = (text: string): string => text.trim().toLowerCase();

/** True when `actors` names nobody at all. */
export function actorsEmpty(actors: FlowActors | undefined): boolean {
    return !actors || (!(actors.users?.length) && !(actors.groups?.length) && !actors.permission);
}

/** Does the candidate match the actors? Users and groups compare without case; an empty actor list matches nobody. */
export function actorsMatch(actors: FlowActors | undefined, who: FlowActorCandidate): boolean {
    if (!actors) return false;
    const names = [who.userId, who.userName].filter((n): n is string => typeof n === 'string' && n !== '').map(lower);
    if (actors.users?.some((u) => names.includes(lower(u)))) return true;
    const groups = (who.groups ?? []).map(lower);
    if (actors.groups?.some((g) => groups.includes(lower(g)))) return true;
    return !!actors.permission && hasCliPermission(who.permissions, actors.permission);
}

/** The keys the actors are indexed by (`user`, `group`, `permission` and the lower-cased value). */
export function actorKeys(actors: FlowActors): Array<{ kind: 'user' | 'group' | 'permission'; value: string }> {
    const out: Array<{ kind: 'user' | 'group' | 'permission'; value: string }> = [];
    for (const u of actors.users ?? []) out.push({ kind: 'user', value: lower(u) });
    for (const g of actors.groups ?? []) out.push({ kind: 'group', value: lower(g) });
    if (actors.permission) out.push({ kind: 'permission', value: actors.permission.trim() });
    return [...new Map(out.map((k) => [`${k.kind}:${k.value}`, k])).values()];
}

/** The problems of an actors value (templates are texts here: they are checked once rendered). */
export function validateActors(actors: unknown, field = 'actors'): ActorIssue[] {
    const issue = (code: string, at: string, message: string): ActorIssue => ({ code, field: at, message, severity: 'error' });
    if (actors === undefined) return [];
    if (!actors || typeof actors !== 'object' || Array.isArray(actors)) return [issue('invalid_field', field, `${field} must be an object { users, groups, permission }`)];
    const a = actors as Record<string, unknown>;
    const out: ActorIssue[] = [];
    for (const key of Object.keys(a)) if (!['users', 'groups', 'permission'].includes(key)) out.push(issue('invalid_field', `${field}.${key}`, `${key} is not part of actors (users, groups, permission)`));
    for (const key of ['users', 'groups'] as const) {
        const list = a[key];
        if (list !== undefined && (!Array.isArray(list) || list.length > 100 || list.some((x) => typeof x !== 'string' || x.trim() === '' || x.length > 200))) out.push(issue('invalid_field', `${field}.${key}`, `${key} must be a list of at most 100 names`));
    }
    if (a.permission !== undefined && !(typeof a.permission === 'string' && (a.permission.includes('{{') || PERMISSION_PATTERN.test(a.permission)))) out.push(issue('invalid_field', `${field}.permission`, 'permission must be a permission name'));
    return out;
}
