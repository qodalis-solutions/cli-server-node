import type { CliSecretAction, CliSecretRule } from '@qodalis/cli-server-abstractions';

/** What a rule that lists an action also gives (spec 1b.4; the `implies` table of the fixture). */
export const SECRET_ACTION_IMPLIES: Readonly<Record<CliSecretAction, readonly CliSecretAction[]>> = {
    use: ['use'],
    read: ['read'],
    reveal: ['read', 'reveal'],
    write: ['use', 'read', 'write'],
    admin: ['use', 'read', 'reveal', 'write', 'admin'],
};

/** A person: a signed-in user, an API token's owner, or an anonymous caller (no ids). `admin`: holds the global `secrets:admin`. */
export interface SecretPerson {
    kind: 'person';
    userId?: string;
    userName?: string;
    groups?: readonly string[];
    tokenId?: string;
    admin: boolean;
}

/** Code that is not a person: a plugin (a setting counts as its provider's plugin, a connection as `connection:<name>`) or a flow. */
export interface SecretMachine {
    kind: 'plugin' | 'flow';
    id: string;
}

export type SecretSubject = SecretPerson | SecretMachine;

/** One level of the chain a secret's rules come from: the secret itself, then each folder above it. */
export interface SecretLevel {
    path: string;
    rules: readonly CliSecretRule[];
    inherit: boolean;
}

export type SecretAccessReason = 'admin' | 'no_person_rules' | 'rule' | 'baseline' | 'owner' | 'managed' | 'cut' | 'denied';

export interface SecretAccessDecision {
    allowed: boolean;
    reason: SecretAccessReason;
    /** The paths of the levels that counted (up to and including the first one with `inherit: false`). */
    effective: string[];
}

/** The levels that count: from the secret up, ending at the first level that does not inherit. */
export function effectiveLevels(levels: readonly SecretLevel[]): SecretLevel[] {
    const out: SecretLevel[] = [];
    for (const level of levels) {
        out.push(level);
        if (level.inherit === false) break;
    }
    return out;
}

const grants = (rule: CliSecretRule, action: CliSecretAction): boolean => rule.actions.some((a) => SECRET_ACTION_IMPLIES[a]?.includes(action));
const isPersonRule = (rule: CliSecretRule): boolean => rule.subject.kind === 'user' || rule.subject.kind === 'group' || rule.subject.kind === 'token';

function matchesPerson(rule: CliSecretRule, person: SecretPerson): boolean {
    const { kind, id } = rule.subject;
    if (kind === 'user') return (person.userId !== undefined && person.userId === id) || (person.userName !== undefined && person.userName === id);
    if (kind === 'group') return !!person.groups?.includes(id);
    if (kind === 'token') return person.tokenId !== undefined && person.tokenId === id;
    return false;
}

/**
 * The one decision of the vault's access rules (spec 1b.4): may this subject do this action on a secret whose rules come from `levels`
 * (ordered from the secret up). Every path (routes, commands, scoped views, settings, connections, flows, choices, lists and counts, export)
 * asks this function; nothing else decides.
 */
export function evaluateSecretAccess(input: { levels: readonly SecretLevel[]; subject: SecretSubject; action: CliSecretAction; owner?: string | null; managed?: boolean }): SecretAccessDecision {
    const levels = effectiveLevels(input.levels);
    const effective = levels.map((l) => l.path);
    const { subject, action } = input;
    const rules = levels.flatMap((l) => l.rules);
    if (subject.kind === 'person') {
        if (subject.admin) return { allowed: true, reason: 'admin', effective };
        const personRules = rules.filter(isPersonRule);
        if (personRules.length === 0 || input.managed) return { allowed: true, reason: 'no_person_rules', effective };
        const ok = personRules.some((r) => matchesPerson(r, subject) && grants(r, action));
        return { allowed: ok, reason: ok ? 'rule' : 'denied', effective };
    }
    if (input.managed) return { allowed: true, reason: 'managed', effective };
    if (subject.kind === 'plugin' && input.owner !== undefined && input.owner !== null && input.owner === subject.id) return { allowed: true, reason: 'owner', effective };
    if (rules.some((r) => r.subject.kind === subject.kind && r.subject.id === subject.id && grants(r, action))) return { allowed: true, reason: 'rule', effective };
    if (levels.some((l) => l.inherit === false)) return { allowed: false, reason: 'cut', effective };
    return { allowed: true, reason: 'baseline', effective };
}

/** The subject a consumer string stands for (`plugin:<id>`, `flow:<id>`, `setting:<provider>/<section>/<key>`, `connection:<name>`). */
export function subjectOfConsumer(consumer: string): SecretMachine {
    const colon = consumer.indexOf(':');
    const kind = colon < 0 ? consumer : consumer.slice(0, colon);
    const rest = colon < 0 ? '' : consumer.slice(colon + 1);
    if (kind === 'flow') return { kind: 'flow', id: rest };
    if (kind === 'plugin') return { kind: 'plugin', id: rest };
    if (kind === 'setting') return { kind: 'plugin', id: rest.split('/')[0] ?? '' };
    if (kind === 'connection') return { kind: 'plugin', id: `connection:${rest}` };
    return { kind: 'plugin', id: consumer };
}

const RULE_KINDS = ['user', 'group', 'plugin', 'flow', 'token'];
const RULE_ACTIONS = ['use', 'read', 'reveal', 'write', 'admin'];

/** Checks the rules of a write: an array of at most 100 rules, each with a known kind, an id of 1 to 200 characters and known actions. Returns the problem, or the clean rules. */
export function checkSecretRules(value: unknown): { problem: string } | { rules: CliSecretRule[] } {
    if (!Array.isArray(value)) return { problem: 'rules is a list' };
    if (value.length > 100) return { problem: 'at most 100 rules' };
    const out: CliSecretRule[] = [];
    for (const [i, raw] of value.entries()) {
        const rule = raw as { subject?: { kind?: unknown; id?: unknown }; actions?: unknown };
        const kind = rule?.subject?.kind;
        const id = rule?.subject?.id;
        if (typeof kind !== 'string' || !RULE_KINDS.includes(kind)) return { problem: `rules.${i}.subject.kind is one of ${RULE_KINDS.join(', ')}` };
        if (typeof id !== 'string' || id.length < 1 || id.length > 200 || /[\u0000-\u001f]/.test(id)) return { problem: `rules.${i}.subject.id is a name of 1 to 200 characters` };
        if (!Array.isArray(rule.actions) || rule.actions.length === 0 || rule.actions.some((a) => typeof a !== 'string' || !RULE_ACTIONS.includes(a))) return { problem: `rules.${i}.actions lists some of ${RULE_ACTIONS.join(', ')}` };
        const actions = RULE_ACTIONS.filter((a) => (rule.actions as string[]).includes(a)) as CliSecretAction[];
        out.push({ subject: { kind: kind as CliSecretRule['subject']['kind'], id }, actions });
    }
    return { rules: out };
}
