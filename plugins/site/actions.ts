import { randomBytes } from 'crypto';
import { validateSiteActions, type SiteAction } from '@qodalis/site-engine';
import { LIMITS, SiteError, SitePermissions, newId, type ActionStats, type FormRecord, type PageRecord, type PartRecord, type SiteRecord, SITE_PUBLIC_PREFIX } from './model';
import type { SiteCaller } from './service';
import type { SiteStore } from './store';
import { buildRecipeFlow, checkParams, eventLabel, eventRecipe, humanSchedule, isEventRecipe, plainText, recipeCatalogue, recipeIds, recipeSentence, unmetNeeds, type RecipeTarget } from './action-recipes';

type Json = Record<string, unknown>;

/** The event a press publishes; flows start from it with an ordinary event trigger. */
export const SITE_ACTION_PRESSED_EVENT = 'site:action-pressed';

const DAY = 86_400_000;
const HOUR = 3_600_000;
const DEFAULT_PER_VISITOR = 10;
const DEFAULT_PER_SITE = 1000;
/** A press sooner than this after the page opened is a script, not a person (`_t` is sent by the forms script; without it the time is not checked). */
const MIN_PRESS_MS = 600;
/** What a person may raise an action's limits to (per hour): beyond it a button is a relay. */
const MAX_PER_VISITOR = 100;
const MAX_PER_SITE = 10_000;
const DEFAULT_SUCCESS = 'Done.';
const DEFAULT_FAILURE = 'That did not work. Please try again later.';
/** How long the counters of a press are kept. */
export const PRESS_KEEP_DAYS = 90;

/** What the actions need of the flows plugin (the service answers more; this is what is used). */
export interface FlowsPort {
    list(caller: FlowsCaller, query?: Json): Promise<{ items: any[]; total: number }>;
    runs?(caller: FlowsCaller, query?: Json): Promise<{ items: any[]; total: number }>;
    get(caller: FlowsCaller, idOrName: string): Promise<any>;
    create(caller: FlowsCaller, body: Json, options?: { audit?: boolean }): Promise<any>;
    saveDraft(caller: FlowsCaller, idOrName: string, body: Json): Promise<any>;
    publish(caller: FlowsCaller, idOrName: string, body?: Json): Promise<any>;
    setEnabled(caller: FlowsCaller, idOrName: string, enabled: boolean): Promise<any>;
    remove(caller: FlowsCaller, idOrName: string, options?: { force?: boolean }): Promise<void>;
    startRun(idOrName: string, body: Json, caller: FlowsCaller): Promise<{ runId: string }>;
    run(caller: FlowsCaller, id: string): Promise<any>;
    scopeOf(idOrName: string): Promise<{ plugin: string; id: string } | null>;
    stepKind?(type: string): { available: boolean } | undefined;
    checkHttpTarget?(url: string): string | undefined;
}

/** What the actions use of the tasks plugin: a recipe that makes tasks adds its flow to the project's members. */
export interface TasksPort {
    getMembers(caller: any, ref: string): Promise<{ items: Array<{ kind: string; subjectId: string; role: string }> }>;
    setMembers(caller: any, ref: string, input: unknown): Promise<unknown>;
}

export interface FlowsCaller {
    userId?: string;
    userName?: string;
    can(permission: string): boolean;
}

const SYSTEM_FLOWS: FlowsCaller = { userId: 'system', userName: 'system', can: () => true };
const flowsCaller = (c: SiteCaller): FlowsCaller => ({ userId: c.userId, userName: c.name, can: (p) => c.can(p) });

export interface ActionsHost {
    store: SiteStore;
    flows: () => FlowsPort | undefined;
    tasks?: () => TasksPort | undefined;
    now: () => Date;
    require(caller: SiteCaller, permission: string): void;
    lockSite<T>(siteId: string, fn: () => Promise<T>): Promise<T>;
    locked<T>(key: string, fn: () => Promise<T>): Promise<T>;
    audit(event: string, caller: SiteCaller, target: string, details: string, properties?: Json): Promise<void>;
    emit(type: string, site: { id: string; name: string }, data: Json): Promise<void>;
    hashIp(ip: string | undefined): string;
    requireSite(id: string): Promise<SiteRecord>;
    /** `perVisitor` and `perSite` defaults can be changed by the server's settings. */
    limits?: () => { perVisitor?: number; perSite?: number };
    warn?: (message: string) => void;
}

export interface PressRequest {
    ip?: string;
    origin?: string;
    referer?: string;
    host?: string;
    /** The scheme of the request (`http`/`https`, as Express knows it: it follows `X-Forwarded-Proto` only with `trust proxy`). */
    scheme?: string;
    userAgent?: string;
    language?: string;
    /** The request has `X-Forwarded-For` but the server does not trust a proxy: every visitor looks like the proxy. */
    forwardedUntrusted?: boolean;
}

export interface PressOutcome {
    ok: boolean;
    status: number;
    code: string;
    message: string;
    /** A path of the site (prefix included) to go to, or null. */
    redirect: string | null;
    site: SiteRecord;
    pagePath: string;
}

const iso = (ms: number) => new Date(ms).toISOString();
const ACTION_ID = /^[A-Za-z0-9_-]{1,32}$/;
const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);

/** The address a limit counts: an IPv6 address by its /56 (one person holds billions of /64s), an IPv4-mapped one as IPv4. */
export function ipKey(ip: string | undefined): string | undefined {
    return v6Prefix(ip, 56);
}

/** The wider bucket of an IPv6 address (its /48, what a home or an office is given); undefined for IPv4 (no second bucket). */
export function ipWideKey(ip: string | undefined): string | undefined {
    return ip && ip.includes(':') && !/^::ffff:\d+\.\d+\.\d+\.\d+$/i.test(ip) ? v6Prefix(ip, 48) : undefined;
}

function v6Prefix(ip: string | undefined, bits: 48 | 56): string | undefined {
    if (!ip) return ip;
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
    if (mapped) return mapped[1];
    if (!ip.includes(':')) return ip;
    const [head] = ip.split('%');
    const [left, right = ''] = head.split('::');
    const groups = left ? left.split(':') : [];
    const tail = right ? right.split(':') : [];
    const full = (head.includes('::') ? [...groups, ...Array(Math.max(0, 8 - groups.length - tail.length)).fill('0'), ...tail] : groups).map((g) => parseInt(g || '0', 16) || 0);
    const keep = full.slice(0, bits === 48 ? 3 : 4).map((g, i) => (bits === 56 && i === 3 ? g & 0xff00 : g));
    return keep.map((g) => g.toString(16)).join(':') + `::/${bits}`;
}

/** A value as one line of text: control characters (CR, LF, NUL, ...) are removed, so it can be put in a subject or a header. */
const oneLine = (value: string): string => value.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ').trim();

/** The most visitor keys kept per action and hour; past it new visitors share one overflow bucket (fail closed). */
export const MAX_VISITOR_KEYS = 10_000;
/** The most actions the limiter keeps an entry for (one per action that was pressed in the last hours; entries of an older hour are dropped past it). */
const MAX_LIMITED_ACTIONS = 20_000;
/** The wider (IPv6 /48) bucket allows this many times the per-visitor limit. */
const WIDE_FACTOR = 10;

interface ActionWindow {
    start: number;
    site: number;
    visitors: Map<string, number>;
    wide: Map<string, number>;
    overflow: number;
}

/**
 * The hour limits of the public press, in memory. One entry per action holds that action's site total (never evicted by what visitors do) and its own bounded map of visitor
 * keys: when the map is full, a new visitor counts in one shared overflow bucket against the per-visitor limit, so a flood of addresses ends in refusals, never in a reset budget.
 * An IPv6 address counts by its /56 and, in a second and wider bucket, by its /48.
 */
export class PressLimiter {
    private readonly entries = new Map<string, ActionWindow>();

    /** Counts one press; the outcome says which limit refused it (nothing is counted past a refusal). */
    hit(siteId: string, actionId: string, visitor: string | undefined, wide: string | undefined, limits: { perVisitor: number; perSite: number }, now: number): 'ok' | 'limit_visitor' | 'limit_site' {
        const start = Math.floor(now / HOUR) * HOUR;
        const key = `${siteId}:${actionId}`;
        let w = this.entries.get(key);
        if (!w || w.start !== start) {
            w = { start, site: 0, visitors: new Map(), wide: new Map(), overflow: 0 };
            this.entries.set(key, w);
            if (this.entries.size > MAX_LIMITED_ACTIONS) for (const [k, e] of this.entries) if (e.start !== start) this.entries.delete(k);
        }
        if (visitor !== undefined) {
            if (limits.perVisitor < 1) return 'limit_visitor';
            const known = w.visitors.has(visitor);
            if (known || w.visitors.size < MAX_VISITOR_KEYS) {
                if ((w.visitors.get(visitor) ?? 0) >= limits.perVisitor) return 'limit_visitor';
            } else if (w.overflow >= limits.perVisitor) return 'limit_visitor';
            if (wide !== undefined && (w.wide.get(wide) ?? 0) >= limits.perVisitor * WIDE_FACTOR) return 'limit_visitor';
        }
        if (w.site >= limits.perSite) return 'limit_site';
        w.site++;
        if (visitor !== undefined) {
            if (w.visitors.has(visitor) || w.visitors.size < MAX_VISITOR_KEYS) w.visitors.set(visitor, (w.visitors.get(visitor) ?? 0) + 1);
            else w.overflow++;
            if (wide !== undefined && (w.wide.has(wide) || w.wide.size < MAX_VISITOR_KEYS)) w.wide.set(wide, (w.wide.get(wide) ?? 0) + 1);
        }
        return 'ok';
    }
}

/** Every block of a document, depth first. */
function* blocksOf(blocks: unknown): Generator<{ id: string; settings: unknown }> {
    if (!Array.isArray(blocks)) return;
    for (const b of blocks as Array<{ id: string; settings?: unknown; children?: unknown }>) {
        yield { id: b.id, settings: b.settings };
        yield* blocksOf(b.children);
    }
}

/** The actions of a site: the things its buttons start, their flows made from recipes, the public press, the counters. */
export class SiteActions {
    private readonly limiter = new PressLimiter();
    private warnedForwarded = false;
    /** Refusals not yet written to the counter rows: per action, flushed at most once a second. */
    private readonly refusals = new Map<string, { siteId: string; actionId: string; count: number; reason: string; at: number; flushedAt: number }>();

    constructor(private readonly host: ActionsHost) {}

    private async noteRefusal(siteId: string, actionId: string, reason: string, at: number): Promise<void> {
        const key = `${siteId}\n${actionId}`;
        const r = this.refusals.get(key) ?? { siteId, actionId, count: 0, reason, at, flushedAt: 0 };
        r.count++;
        r.reason = reason;
        r.at = at;
        this.refusals.set(key, r);
        if (at - r.flushedAt >= 1000) await this.flushRefusals(key);
    }

    /** Writes the pending refusals of an action (or of all) to its counter row. */
    async flushRefusals(only?: string): Promise<void> {
        for (const [key, r] of [...this.refusals]) {
            if (only && key !== only) continue;
            if (!r.count) continue;
            const count = r.count;
            r.count = 0;
            r.flushedAt = r.at;
            try {
                await this.host.store.addRefusals(r.siteId, r.actionId, count, iso(r.at), r.reason);
            } catch (err) {
                r.count += count;
                throw err;
            }
        }
    }

    private port(): FlowsPort | undefined {
        return this.host.flows();
    }

    private flowsOrThrow(): FlowsPort {
        const flows = this.port();
        if (!flows) throw new SiteError('the flows plugin is not installed', 409, undefined, 'flows_missing');
        return flows;
    }

    /** `site.flows` of the bundle: whether the host can start a flow (without it the engine leaves the buttons out). */
    get available(): boolean {
        return !!this.port();
    }

    // ------------------------------------------------------------------ recipes

    private environment(caller: SiteCaller) {
        const flows = this.port();
        return { flows: !!flows, step: (type: string) => !!flows?.stepKind?.(type)?.available, can: (p: string) => caller.can(p) };
    }

    /** `GET /action-recipes`. */
    recipes(caller: SiteCaller) {
        return { items: recipeCatalogue(this.environment(caller)) };
    }

    /** `POST /sites/{id}/actions/from-recipe`. */
    async fromRecipe(siteId: string, body: unknown, caller: SiteCaller) {
        this.host.require(caller, SitePermissions.Edit);
        if (!isObject(body)) throw new SiteError('the body must be a JSON object');
        const recipeId = typeof body.recipe === 'string' ? body.recipe : '';
        const recipe = recipeCatalogue(this.environment(caller)).find((r) => r.id === recipeId);
        if (!recipe || !recipeIds().includes(recipeId)) throw new SiteError(`there is no recipe "${recipeId}"`, 400, 'recipe', 'recipe_unknown');
        const site = await this.host.requireSite(siteId);
        const target = isObject(body.target) ? body.target : undefined;
        if (!target || (target.kind !== 'button' && target.kind !== 'form' && target.kind !== 'event')) throw new SiteError('target must be { kind: "button", pageId, blockId, field }, { kind: "form", formId } or { kind: "event", event, formId? }', 400, 'target', 'invalid_target');
        if (!recipe.for.includes(target.kind)) throw new SiteError(`the recipe "${recipeId}" is not for a ${target.kind}`, 400, 'target', 'invalid_target');
        const catalogue = recipeCatalogue(this.environment(caller));
        // an event recipe does what its `do` says: that effect's needs count too
        const wanted = isObject(body.params) ? body.params.do : undefined;
        const effect = isEventRecipe(recipeId) && typeof wanted === 'string' ? catalogue.find((r) => r.id === wanted) : undefined;
        const unmet = [...unmetNeeds(recipe), ...(effect ? unmetNeeds(effect).filter((n) => n.plugin !== 'flows') : [])];
        if (unmet.length) throw new SiteError(`the recipe "${recipeId}" needs: ${unmet.map((n) => n.hint).join(' ')}`, 409, undefined, 'recipe_needs', { needs: unmet });
        const checked = checkParams(recipeId, body.params);
        if (checked.problems.length) throw new SiteError(checked.problems[0].message, 400, checked.problems[0].field, 'invalid_params', { errors: checked.problems });
        const flows = this.flowsOrThrow();
        checked.values = await this.resolveParams(recipeId, checked.values, caller);
        const success = this.readSuccess(body.success);
        const failure = this.readText(body.failure, 'failure', 300);
        const confirm = this.readText(body.confirm, 'confirm', 200);

        let recipeTarget: RecipeTarget;
        let page: PageRecord | undefined;
        let form: FormRecord | undefined;
        if (target.kind === 'button') {
            page = typeof target.pageId === 'string' ? await this.host.store.getPage(target.pageId) : undefined;
            if (!page || page.siteId !== site.id) throw new SiteError('the page is not a page of this site', 400, 'target', 'unknown_page');
            const name = this.readText(body.name, 'name', 100) ?? `Button on ${page.title}`;
            recipeTarget = { kind: 'action', siteId: site.id, actionId: this.newActionId(), actionName: name };
        } else if (target.kind === 'event') {
            const spec = eventRecipe(recipeId)!;
            if (target.event !== undefined && target.event !== spec.event) throw new SiteError(`the recipe "${recipeId}" is for the event ${spec.event}`, 400, 'target', 'invalid_target');
            if (target.formId !== undefined && target.formId !== null && target.formId !== '') {
                if (!spec.forms) throw new SiteError(`the recipe "${recipeId}" is not about a form`, 400, 'target', 'invalid_target');
                form = typeof target.formId === 'string' ? await this.host.store.getForm(target.formId) : undefined;
                if (!form || form.siteId !== site.id) throw new SiteError('the form is not a form of this site', 400, 'target', 'unknown_form');
            }
            recipeTarget = { kind: 'event', siteId: site.id, recipe: recipeId, event: spec.event, ...(form ? { formId: form.id, formName: form.name } : {}) };
        } else {
            form = typeof target.formId === 'string' ? await this.host.store.getForm(target.formId) : undefined;
            if (!form || form.siteId !== site.id) throw new SiteError('the form is not a form of this site', 400, 'target', 'unknown_form');
            recipeTarget = { kind: 'form', siteId: site.id, formId: form.id, formName: form.name };
        }

        const made = buildRecipeFlow(recipeId, checked.values, recipeTarget);
        const fc = flowsCaller(caller);
        const flow = await this.makeFlow(flows, fc, made, recipeId, checked.values, recipeTarget);
        try {
            await this.grantProject(flow.id, this.projectOf(recipeId, checked.values), caller);
        } catch (err) {
            await flows.remove(SYSTEM_FLOWS, flow.id, { force: true }).catch(() => undefined);
            throw err;
        }
        if (recipeTarget.kind !== 'action') return { flow: { id: flow.id, name: flow.name } };
        try {
            const action: SiteAction = { id: recipeTarget.actionId, name: recipeTarget.actionName, enabled: true, flowId: flow.id, ...(confirm ? { confirm } : {}), ...(success ? { success } : {}), ...(failure ? { failure } : {}) };
            const saved = await this.save(site.id, caller, action, 'create');
            return { action: saved, flow: { id: flow.id, name: flow.name }, link: { type: 'action', actionId: action.id } };
        } catch (err) {
            await flows.remove(SYSTEM_FLOWS, flow.id, { force: true }).catch(() => undefined);
            throw err;
        }
    }

    /**
     * The values of a recipe as they are kept: `url` must be one the HTTP step may call now (the step checks again when it runs), `flow` is a flow the person may read and is
     * kept as its id. Throws `invalid_params` per field.
     */
    private async resolveParams(recipeId: string, values: Record<string, string>, caller: SiteCaller): Promise<Record<string, string>> {
        const out = { ...values };
        const flows = this.port();
        const bad = (field: string, message: string): never => {
            throw new SiteError(message, 400, field, 'invalid_params', { errors: [{ field, message }] });
        };
        if (out.url && flows?.checkHttpTarget) {
            const why = flows.checkHttpTarget(out.url);
            if (why) bad('url', why);
        }
        if (recipeId === 'run-flow' && out.flow && flows) {
            if (!caller.can('flows:read')) bad('flow', 'naming a flow needs flows:read');
            try {
                out.flow = (await flows.get(flowsCaller(caller), out.flow)).id as string;
            } catch {
                bad('flow', 'there is no such flow, or you may not see it');
            }
        }
        return out;
    }

    /** The tasks project a recipe's flow writes to, if it makes tasks. */
    private projectOf(recipeId: string, values: Record<string, string>): string | undefined {
        return recipeId === 'create-task' || (isEventRecipe(recipeId) && values.do === 'create-task') ? values.project : undefined;
    }

    /**
     * A flow that makes tasks must be a member of the project: the recipe adds it, as the person (so only someone who may manage that project's members can),
     * and says so in `recipe_needs` when they may not. Nothing to do without the tasks plugin or without a project.
     */
    private async grantProject(flowId: string, project: string | undefined, caller: SiteCaller): Promise<void> {
        const tasks = this.host.tasks?.();
        if (!tasks || !project) return;
        const tc = { userId: caller.userId, userName: caller.name, can: (p: string) => caller.can(p) };
        try {
            const current = (await tasks.getMembers(tc, project)).items;
            if (current.some((m) => m.kind === 'flow' && m.subjectId === flowId)) return;
            await tasks.setMembers(tc, project, { members: [...current.map((m) => ({ kind: m.kind, subjectId: m.subjectId, role: m.role })), { kind: 'flow', subjectId: flowId, role: 'member' }] });
        } catch (err) {
            const e = err as { status?: number; message?: string };
            if (e.status === 404) throw new SiteError(`there is no project "${project}" you can use`, 400, 'project', 'invalid_params', { errors: [{ field: 'project', message: `There is no project "${project}"` }] });
            const need = { plugin: 'tasks', installed: true, permission: `admin of the project ${project}`, allowed: false, hint: e.status === 403 ? `Only an admin of the project ${project} can let a flow add tasks to it: ask one to make this, or to make you an admin.` : `The flow could not be added to the project ${project}: ${e.message ?? 'the project refused it'}.` };
            throw new SiteError(need.hint, 409, undefined, 'recipe_needs', { needs: [need] });
        }
    }

    /** The recipe moved to another project (or to none): the flow is a member of the new one and no longer of the old one. */
    private async moveProject(flowId: string, before: string | undefined, after: string | undefined, caller: SiteCaller): Promise<void> {
        await this.grantProject(flowId, after, caller);
        const tasks = this.host.tasks?.();
        if (!tasks || !before || before === after) return;
        try {
            const current = (await tasks.getMembers({ userId: caller.userId, userName: caller.name, can: () => true }, before)).items;
            if (current.some((m) => m.kind === 'flow' && m.subjectId === flowId)) await tasks.setMembers({ userId: caller.userId, userName: caller.name, can: () => true }, before, { members: current.filter((m) => !(m.kind === 'flow' && m.subjectId === flowId)).map((m) => ({ kind: m.kind, subjectId: m.subjectId, role: m.role })) });
        } catch {
            // the old project is gone or has no admin left: nothing to take the flow out of
        }
    }

    /** A flow made by a recipe: created with its marker, published and switched on; taken back when a step fails. */
    private async makeFlow(flows: FlowsPort, fc: FlowsCaller, made: ReturnType<typeof buildRecipeFlow>, recipeId: string, values: Record<string, string>, target: RecipeTarget) {
        const base = `site-${target.kind === 'action' ? target.actionId : target.kind === 'event' ? target.recipe + (target.formId ? '-' + target.formId.slice(-6).toLowerCase() : '') : target.formId.slice(-8).toLowerCase()}`.toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/^[^a-z]+/, 's').slice(0, 52);
        let flow: any;
        for (let i = 0; i < 20 && !flow; i++) {
            const name = i === 0 ? base : `${base}-${i + 1}`;
            try {
                flow = await flows.create(fc, { name, title: made.title, description: `Made by the site for ${recipeSentence(recipeId, values)}`, definition: made.definition, recipe: { recipe: recipeId, params: values } });
            } catch (err) {
                if ((err as { code?: string }).code !== 'name_taken') throw this.flowError(err);
            }
        }
        if (!flow) throw new SiteError('a name for the flow could not be found', 409, undefined, 'flow_name_taken');
        try {
            await flows.publish(fc, flow.id, {});
            await flows.setEnabled(fc, flow.id, true);
        } catch (err) {
            await flows.remove(SYSTEM_FLOWS, flow.id, { force: true }).catch(() => undefined);
            throw this.flowError(err);
        }
        return flow;
    }

    /** A flows error as a site error (its status and code are kept). */
    private flowError(err: unknown): unknown {
        const e = err as { status?: number; code?: string; message?: string; issues?: unknown };
        if (e && typeof e.status === 'number' && typeof e.code === 'string') return new SiteError(e.message ?? 'the flow could not be made', e.status, undefined, e.code, e.issues ? { issues: e.issues } : undefined);
        return err;
    }

    // ------------------------------------------------------------------ the actions

    /** An action id nobody had and nobody will have: random, never taken from the name (a deleted action's id is never given again). The name is only the label. */
    private newActionId(): string {
        return `act-${randomBytes(6).toString('hex')}`;
    }

    private readText(value: unknown, field: string, max: number): string | undefined {
        if (value === undefined || value === null || value === '') return undefined;
        if (typeof value !== 'string' || value.length > max) throw new SiteError(`${field} must be text of at most ${max} characters`, 400, field);
        return value;
    }

    private readSuccess(value: unknown): SiteAction['success'] | undefined {
        if (value === undefined || value === null) return undefined;
        if (!isObject(value)) throw new SiteError('success must be { type: "message", text } or { type: "page", pageId }', 400, 'success', 'invalid_success');
        if (value.type === 'message' && typeof value.text === 'string') return { message: value.text };
        if (value.type === 'page' && typeof value.pageId === 'string') return { pageId: value.pageId };
        if (typeof value.message === 'string') return { message: value.message };
        if (typeof value.pageId === 'string') return { pageId: value.pageId };
        throw new SiteError('success must be { type: "message", text } or { type: "page", pageId }', 400, 'success', 'invalid_success');
    }

    /** A flow as the site reads it: its recipe marker counts only while the draft is what was published (a draft changed since is not what the recipe made). */
    private async flowOf(flows: FlowsPort, id: string): Promise<any> {
        const f = await flows.get(SYSTEM_FLOWS, id);
        return f && f.hasDraftChanges === true ? { ...f, recipe: undefined } : f;
    }

    private async flowState(flows: FlowsPort | undefined, flowId: string | null | undefined, canReadFlows = false) {
        if (!flowId) return { id: null, name: null, title: null, state: 'unbound' as const, recipe: null as null | { id: string; params: Json } };
        if (!flows) return { id: flowId, name: null, title: null, state: 'no_flows' as const, recipe: null };
        try {
            const f = await this.flowOf(flows, flowId);
            const state = f.publishedVersion === null ? 'unpublished' : f.enabled ? 'on' : 'off';
            // what a recipe was given (addresses, project keys, URLs) is for someone who may read flows; the others see which recipe, with no values
            return { id: f.id as string, name: f.name as string, title: f.recipe && !canReadFlows ? recipeSentence(f.recipe.recipe as string, {}, true) : (f.title as string), state, recipe: f.recipe ? { id: f.recipe.recipe as string, params: canReadFlows ? (f.recipe.params as Json) : {}, ...(canReadFlows ? {} : { masked: true }) } : null };
        } catch {
            return { id: flowId, name: null, title: null, state: 'missing' as const, recipe: null };
        }
    }

    private async view(site: SiteRecord, a: SiteAction, flows: FlowsPort | undefined, canReadFlows = false) {
        const [flow, stats] = await Promise.all([this.flowState(flows, a.flowId, canReadFlows), this.statsOf(site.id, a.id, iso(this.host.now().getTime() - 7 * DAY))]);
        return { ...a, flowId: a.flowId ?? null, flow, stats };
    }

    /** `GET /sites/{id}/actions`: paged, with the state of each flow and the counters. Needs `site:read`. */
    async list(siteId: string, query: Json, caller: SiteCaller) {
        this.host.require(caller, SitePermissions.Read);
        const site = await this.host.requireSite(siteId);
        const size = Math.min(100, Math.max(1, Number(query.size) || 20));
        const page = Math.max(1, Number(query.page) || 1);
        const all = site.actions ?? [];
        const flows = this.port();
        return { items: await Promise.all(all.slice((page - 1) * size, page * size).map((a) => this.view(site, a, flows, caller.can('flows:read')))), total: all.length };
    }

    async get(siteId: string, actionId: string, caller: SiteCaller) {
        this.host.require(caller, SitePermissions.Read);
        const site = await this.host.requireSite(siteId);
        const found = (site.actions ?? []).find((a) => a.id === actionId);
        if (!found) throw new SiteError('action not found', 404);
        return this.view(site, found, this.port(), caller.can('flows:read'));
    }

    /** `PUT /sites/{id}/actions/{actionId}`: makes the action or replaces it. Needs `site:edit`, and `flows:read` for the flow it names. */
    /** `POST /sites/{id}/actions`: makes an action (not from a recipe) with a new id; `name` and optionally `flowId` and the other fields. Needs `site:edit` (and `flows:read` for the flow). */
    async create(siteId: string, body: unknown, caller: SiteCaller) {
        this.host.require(caller, SitePermissions.Edit);
        if (!isObject(body)) throw new SiteError('the body must be a JSON object');
        await this.host.requireSite(siteId);
        const { id: _id, flow: _view, stats: _stats, ...own } = body as Json & { id?: unknown; flow?: unknown; stats?: unknown };
        const action = { ...own, id: this.newActionId(), enabled: own.enabled === undefined ? true : own.enabled, flowId: own.flowId ?? null } as unknown as SiteAction;
        const saved = await this.save(siteId, caller, action, 'create');
        return this.view(await this.host.requireSite(siteId), saved, this.port(), caller.can('flows:read'));
    }

    /** `PUT /sites/{id}/actions/{actionId}`: replaces an action that exists (404 for another id: ids are never chosen, see `create`). Needs `site:edit`, and `flows:read` for the flow it names. */
    async put(siteId: string, actionId: string, body: unknown, caller: SiteCaller) {
        this.host.require(caller, SitePermissions.Edit);
        if (!isObject(body)) throw new SiteError('the body must be a JSON object');
        if (body.id !== undefined && body.id !== actionId) throw new SiteError('id must be the one in the address', 400, 'id', 'invalid_action_id');
        const site = await this.host.requireSite(siteId);
        const existing = (site.actions ?? []).find((a) => a.id === actionId);
        if (!existing) throw new SiteError('action not found (make one with POST /sites/{id}/actions: its id is given by the server)', 404, undefined, 'not_found');
        const { flow: _view, stats: _stats, ...own } = body as Json & { flow?: unknown; stats?: unknown };
        const action = { ...own, id: actionId, enabled: own.enabled === undefined ? existing.enabled : own.enabled, flowId: own.flowId === undefined ? existing.flowId ?? null : own.flowId } as unknown as SiteAction;
        const saved = await this.save(siteId, caller, action, 'change');
        return this.view(await this.host.requireSite(siteId), saved, this.port(), caller.can('flows:read'));
    }

    /** Checks and saves one action in the site's list; builds the live site again when a published page shows its button. */
    private async save(siteId: string, caller: SiteCaller, wanted: SiteAction, how: 'create' | 'change' | 'enabled'): Promise<SiteAction> {
        let action = wanted;
        await this.host.lockSite(siteId, async () => {
            const site = await this.host.requireSite(siteId);
            const pageIds = (await this.host.store.listPages(siteId)).map((p) => p.id);
            const errors = validateSiteActions([action], { pageIds });
            if (errors.length) throw new SiteError(errors[0].message, 400, errors[0].path, 'invalid_action', { errors });
            const list = site.actions ?? [];
            const present = list.some((a) => a.id === action.id);
            const limit = (action as SiteAction).limit;
            if ((limit?.perVisitor ?? 0) > MAX_PER_VISITOR || (limit?.perSite ?? 0) > MAX_PER_SITE) throw new SiteError(`the limits of an action are at most ${MAX_PER_VISITOR} per visitor and ${MAX_PER_SITE} per site an hour`, 400, 'limit', 'invalid_action');
            if (!present && list.length >= 50) throw new SiteError('a site has at most 50 actions', 400, 'actions', 'too_many_actions');
            // a flow may be named by its name: the action keeps its id
            if (action.flowId && how !== 'enabled') action = { ...action, flowId: await this.checkFlow(action.flowId, caller) };
            const next = present ? list.map((a) => (a.id === action.id ? action : a)) : [...list, action];
            await this.host.store.saveSite({ ...site, actions: next, revision: site.revision + 1, updatedAt: this.host.now().toISOString() }, { create: false, expectedRevision: site.revision });
            await this.host.audit('site.action.' + how, caller, `site:${siteId}`, `Action "${action.name}" ${how === 'create' ? 'made' : how === 'enabled' ? (action.enabled ? 'turned on' : 'turned off') : 'changed'}`, { siteId, actionId: action.id, flowId: action.flowId ?? null, enabled: action.enabled });
            return site;
        });
        return action;
    }

    /** The flow an action names must exist, belong to this plugin's reach (anything the caller may read) and be readable by the caller. */
    private async checkFlow(flowId: string, caller: SiteCaller): Promise<string> {
        const flows = this.flowsOrThrow();
        if (!caller.can('flows:read')) throw new SiteError('naming a flow needs flows:read', 403, 'flowId', 'forbidden');
        try {
            return (await flows.get(flowsCaller(caller), flowId)).id as string;
        } catch {
            throw new SiteError('there is no such flow, or you may not see it', 400, 'flowId', 'unknown_flow');
        }
    }

    async setEnabled(siteId: string, actionId: string, body: unknown, caller: SiteCaller) {
        this.host.require(caller, SitePermissions.Edit);
        if (!isObject(body) || typeof body.enabled !== 'boolean') throw new SiteError('enabled must be true or false', 400, 'enabled');
        const site = await this.host.requireSite(siteId);
        const found = (site.actions ?? []).find((a) => a.id === actionId);
        if (!found) throw new SiteError('action not found', 404);
        if (found.enabled === body.enabled) return this.view(site, found, this.port(), caller.can('flows:read'));
        const saved = await this.save(siteId, caller, { ...found, enabled: body.enabled }, 'enabled');
        return this.view(await this.host.requireSite(siteId), saved, this.port(), caller.can('flows:read'));
    }

    /** `GET /sites/{id}/actions/{id}/usage`: the buttons that use the action, in pages and in parts. */
    async usage(siteId: string, actionId: string, caller: SiteCaller) {
        this.host.require(caller, SitePermissions.Read);
        const site = await this.host.requireSite(siteId);
        if (!(site.actions ?? []).some((a) => a.id === actionId)) throw new SiteError('action not found', 404);
        return { items: await this.usedBy(site, actionId) };
    }

    private async usedBy(site: SiteRecord, actionId: string) {
        const needle = `"actionId":${JSON.stringify(actionId)}`;
        const out: Array<{ pageId: string | null; pageTitle: string | null; partId?: string; partName?: string; blockId: string }> = [];
        for (const p of await this.host.store.listPages(site.id)) {
            for (const b of blocksOf(p.document.blocks)) if (JSON.stringify(b.settings ?? {}).includes(needle)) out.push({ pageId: p.id, pageTitle: p.title, blockId: b.id });
        }
        for (const part of await this.host.store.listParts(site.id) as PartRecord[]) {
            for (const b of blocksOf(part.document.blocks)) if (JSON.stringify(b.settings ?? {}).includes(needle)) out.push({ pageId: null, pageTitle: null, partId: part.id, partName: part.name, blockId: b.id });
        }
        return out;
    }

    /** `DELETE /sites/{id}/actions/{id}`: refused while a button uses it (409 `in_use`); `?flow=1` also removes the flow when a recipe made it. */
    async remove(siteId: string, actionId: string, _query: Json, caller: SiteCaller): Promise<void> {
        this.host.require(caller, SitePermissions.Edit);
        const flows = this.port();
        // Everything that must be refused is refused before anything changes: what is still used, and what the person may not take away with it
        const first = await this.host.requireSite(siteId);
        const found = (first.actions ?? []).find((a) => a.id === actionId);
        if (!found) throw new SiteError('action not found', 404);
        const used = await this.usedBy(first, actionId);
        if (used.length) throw new SiteError(`${used.length} button(s) still use this action`, 409, undefined, 'in_use', { usedBy: used });
        // the flows that start from this action, whatever their scope: a flow the site's recipe made goes with it, every other one is switched off (an action that is gone starts
        // nothing, and no flow stays on pointing at it). Nothing changes before everything the person may not do is refused.
        const listening: Array<{ id: string; name: string; recipe: boolean; enabled: boolean }> = [];
        if (flows) {
            const everyFlow: any[] = [];
            for (let page = 1; ; page++) {
                const part = await flows.list(SYSTEM_FLOWS, { size: 100, page });
                everyFlow.push(...part.items);
                if (page * 100 >= part.total || !part.items.length) break;
            }
            for (const row of everyFlow) {
                const filter: string = row.trigger?.filter ?? '';
                if (row.trigger?.event !== 'site:action-pressed' || !filter.includes(`'${actionId}'`)) continue;
                const scope = await flows.scopeOf(row.id);
                const own = scope?.plugin === 'site' && scope.id === siteId;
                listening.push({ id: row.id, name: row.name, recipe: own && !!row.recipe && row.hasDraftChanges !== true, enabled: row.enabled === true });
            }
            if (found.flowId && !listening.some((l) => l.id === found.flowId)) {
                const own = await this.flowOf(flows, found.flowId).catch(() => undefined);
                const scope = own ? await flows.scopeOf(own.id) : undefined;
                if (own?.recipe && scope?.plugin === 'site' && scope.id === siteId) listening.push({ id: own.id, name: own.name, recipe: true, enabled: own.enabled === true });
            }
            if (listening.some((l) => l.recipe) && !caller.can('flows:edit')) throw new SiteError('removing this action removes its flow, which needs flows:edit', 403, undefined, 'forbidden');
            if (listening.some((l) => l.enabled) && !caller.can('flows:publish')) throw new SiteError('this action starts flows that must be switched off, which needs flows:publish', 403, undefined, 'forbidden');
        }
        // 1. every flow that is on is switched off, and switched on again if one of them cannot be: the action and its flows stay as they were
        const switchedOff: string[] = [];
        const switchBack = async () => {
            for (const id of switchedOff.reverse()) await flows!.setEnabled(flowsCaller(caller), id, true).catch((e) => this.host.warn?.(`site: switching a flow back on failed: ${String(e)}`));
        };
        if (flows) {
            try {
                for (const l of listening.filter((x) => x.enabled)) {
                    await flows.setEnabled(flowsCaller(caller), l.id, false);
                    switchedOff.push(l.id);
                }
            } catch (err) {
                await switchBack();
                throw err;
            }
        }
        // 2. the action goes (and if that fails the flows are switched on again)
        try {
            await this.host.lockSite(siteId, async () => {
                const site = await this.host.requireSite(siteId);
                await this.host.store.saveSite({ ...site, actions: (site.actions ?? []).filter((a) => a.id !== actionId), revision: site.revision + 1, updatedAt: this.host.now().toISOString() }, { create: false, expectedRevision: site.revision });
                await this.host.audit('site.action.remove', caller, `site:${siteId}`, `Action "${found.name}" removed`, { siteId, actionId, flows: listening.map((l) => l.name), switchedOff: switchedOff.length });
            });
        } catch (err) {
            await switchBack();
            throw err;
        }
        // 3. what cannot be undone any more is only cleaning up: the counters, and the flows the recipe made (a flow that cannot be removed stays, switched off)
        await this.host.store.deletePresses(siteId, actionId).catch((e) => this.host.warn?.(`site: removing the counters of an action failed: ${String(e)}`));
        if (flows) {
            for (const l of listening.filter((x) => x.recipe)) {
                await flows.remove(flowsCaller(caller), l.id, { force: true }).catch((e) => this.host.warn?.(`site: the flow "${l.name}" of a removed action could not be removed and stays switched off: ${String(e)}`));
            }
        }
    }

    // ------------------------------------------------------------------ recipes on an action

    /** `PUT /sites/{id}/actions/{id}/recipe { params }`: changes a recipe-made flow through the recipe's form; 409 `recipe_detached` once it was changed another way. */
    async editRecipe(siteId: string, actionId: string, body: unknown, caller: SiteCaller) {
        this.host.require(caller, SitePermissions.Edit);
        if (!isObject(body)) throw new SiteError('the body must be a JSON object');
        const flows = this.flowsOrThrow();
        const site = await this.host.requireSite(siteId);
        const action = (site.actions ?? []).find((a) => a.id === actionId);
        if (!action) throw new SiteError('action not found', 404);
        const flow = action.flowId ? await this.flowOf(flows, action.flowId).catch(() => undefined) : undefined;
        const flowScope = flow ? await flows.scopeOf(flow.id) : undefined;
        if (!flow?.recipe || flowScope?.plugin !== 'site' || flowScope.id !== siteId) throw new SiteError('the flow was changed in the flow editor: edit it there', 409, undefined, 'recipe_detached');
        const checked = checkParams(flow.recipe.recipe, body.params);
        if (checked.problems.length) throw new SiteError(checked.problems[0].message, 400, checked.problems[0].field, 'invalid_params', { errors: checked.problems });
        checked.values = await this.resolveParams(flow.recipe.recipe, checked.values, caller);
        const made = buildRecipeFlow(flow.recipe.recipe, checked.values, { kind: 'action', siteId, actionId, actionName: action.name });
        const fc = flowsCaller(caller);
        try {
            const full = await flows.get(fc, flow.id);
            await flows.saveDraft(fc, flow.id, { title: made.title, definition: made.definition, expectedRevision: full.draftRevision, recipe: { recipe: flow.recipe.recipe, params: checked.values } });
            await flows.publish(fc, flow.id, {});
        } catch (err) {
            throw this.flowError(err);
        }
        await this.moveProject(flow.id, this.projectOf(flow.recipe.recipe, flow.recipe.params as Record<string, string>), this.projectOf(flow.recipe.recipe, checked.values), caller);
        await this.host.audit('site.action.recipe', caller, `site:${siteId}`, `Recipe of action "${action.name}" changed`, { siteId, actionId, flowId: flow.id });
        return this.view(site, action, flows, caller.can('flows:read'));
    }

    /**
     * `PUT /sites/{id}/automations/{flow:<id>|action:<id>}/recipe { params }`: the recipe form of anything a recipe made: a button's flow, a form's, an event's.
     * 409 `recipe_detached` once the flow was changed another way. The flow must be scoped to this site.
     */
    async editAutomationRecipe(siteId: string, automationId: string, body: unknown, caller: SiteCaller) {
        this.host.require(caller, SitePermissions.Edit);
        const colon = automationId.indexOf(':');
        const kind = colon > 0 ? automationId.slice(0, colon) : '';
        const ref = colon > 0 ? automationId.slice(colon + 1) : automationId;
        if (kind === 'action') return this.editRecipe(siteId, ref, body, caller);
        if (kind !== 'flow') throw new SiteError('automation not found', 404);
        if (!isObject(body)) throw new SiteError('the body must be a JSON object');
        const flows = this.flowsOrThrow();
        const site = await this.host.requireSite(siteId);
        const flow = await this.flowOf(flows, ref).catch(() => undefined);
        const scope = flow ? await flows.scopeOf(flow.id) : undefined;
        if (!flow || scope?.plugin !== 'site' || scope.id !== siteId) throw new SiteError('automation not found', 404);
        if (!flow.recipe) throw new SiteError('the flow was changed in the flow editor: edit it there', 409, undefined, 'recipe_detached');
        const recipeId: string = flow.recipe.recipe;
        const checked = checkParams(recipeId, body.params);
        if (checked.problems.length) throw new SiteError(checked.problems[0].message, 400, checked.problems[0].field, 'invalid_params', { errors: checked.problems });
        checked.values = await this.resolveParams(recipeId, checked.values, caller);
        const event: string = flow.trigger?.event ?? '';
        const filter: string = flow.trigger?.filter ?? '';
        const form = (await this.host.store.listForms(siteId)).find((f) => filter.includes(`'${f.id}'`));
        const target: RecipeTarget = isEventRecipe(recipeId)
            ? { kind: 'event', siteId, recipe: recipeId, event, ...(form ? { formId: form.id, formName: form.name } : {}) }
            : form
              ? { kind: 'form', siteId, formId: form.id, formName: form.name }
              : (() => { throw new SiteError('this flow is not one a recipe can edit here', 409, undefined, 'recipe_detached'); })();
        const made = buildRecipeFlow(recipeId, checked.values, target);
        const fc = flowsCaller(caller);
        try {
            const full = await flows.get(fc, flow.id);
            await flows.saveDraft(fc, flow.id, { title: made.title, definition: made.definition, expectedRevision: full.draftRevision, recipe: { recipe: recipeId, params: checked.values } });
            await flows.publish(fc, flow.id, {});
        } catch (err) {
            throw this.flowError(err);
        }
        await this.moveProject(flow.id, this.projectOf(recipeId, flow.recipe.params as Record<string, string>), this.projectOf(recipeId, checked.values), caller);
        await this.host.audit('site.automation.recipe', caller, `site:${siteId}`, `Recipe of flow "${flow.name}" changed`, { siteId, flowId: flow.id });
        void site;
        return { flow: { id: flow.id, name: flow.name }, recipe: { id: recipeId, params: checked.values } };
    }

    // ------------------------------------------------------------------ test runs

    /** `POST /sites/{id}/actions/{id}/test`: a test run of the action's flow (payload `test: true`, not counted, limits not applied). Needs `site:edit` and `flows:run`. */
    async test(siteId: string, actionId: string, caller: SiteCaller) {
        this.host.require(caller, SitePermissions.Edit);
        const flows = this.flowsOrThrow();
        const site = await this.host.requireSite(siteId);
        const action = (site.actions ?? []).find((a) => a.id === actionId);
        if (!action) throw new SiteError('action not found', 404);
        if (!action.flowId) throw new SiteError('the action has no flow yet', 409, undefined, 'unbound');
        const payload = { siteId, siteName: site.name, actionId, actionName: action.name, pageId: null, pagePath: '', input: action.input ?? {}, fields: Object.fromEntries((action.fields ?? []).map((f) => [f.name, f.type === 'number' ? 0 : 'test'])), visitor: { addressHash: 'test', userAgent: 'test', language: 'en' } };
        return this.startTest(flows, caller, action.flowId, payload);
    }

    /** `POST /sites/{id}/forms/{formId}/flows/{flowId}/test { values? }`: a test run of a flow of this site that a form starts, with sample values. */
    async testFormFlow(siteId: string, formId: string, flowId: string, body: unknown, caller: SiteCaller) {
        this.host.require(caller, SitePermissions.Edit);
        const flows = this.flowsOrThrow();
        const site = await this.host.requireSite(siteId);
        const form = await this.host.store.getForm(formId);
        if (!form || form.siteId !== siteId) throw new SiteError('form not found', 404);
        const scope = await flows.scopeOf(flowId);
        if (scope?.plugin !== 'site' || scope.id !== siteId) throw new SiteError('the flow does not belong to this site', 404, undefined, 'not_found');
        const given = isObject(body) && isObject(body.values) ? body.values : {};
        const data: Json = {};
        for (const f of form.fields) data[f.name] = typeof given[f.name] === 'string' || typeof given[f.name] === 'boolean' ? given[f.name] : f.type === 'checkbox' ? true : f.type === 'email' ? 'test@example.com' : f.type === 'number' ? '1' : f.type === 'select' && f.options?.length ? f.options[0] : 'test';
        return this.startTest(flows, caller, flowId, { siteId, siteName: site.name, formId, formName: form.name, submissionId: 'test', data, pagePath: '' });
    }

    private async startTest(flows: FlowsPort, caller: SiteCaller, flowId: string, payload: Json) {
        try {
            const { runId } = await flows.startRun(flowId, { input: payload, test: true }, flowsCaller(caller));
            return { runId, status: 'queued' };
        } catch (err) {
            throw this.flowError(err);
        }
    }

    // ------------------------------------------------------------------ everything the site does

    /** `GET /sites/{id}/automations`: what the site does, as the rows of the Flows tab (see the spec "The routes behind it"). Needs `site:read`. */
    async automations(siteId: string, query: Json, caller: SiteCaller) {
        this.host.require(caller, SitePermissions.Read);
        const site = await this.host.requireSite(siteId);
        const flows = this.port();
        const pages = await this.host.store.listPages(siteId);
        const forms = await this.host.store.listForms(siteId);
        const size = Math.min(100, Math.max(1, Number(query.size) || 20));
        const pageNo = Math.max(1, Number(query.page) || 1);
        const rows: Json[] = [];
        const week = iso(this.host.now().getTime() - 7 * DAY);
        const lastRun = async (flow: any) => {
            if (!flow?.lastRun?.id) return null;
            let error: unknown = null;
            // the text of an error can hold addresses and provider answers: only someone who may read flows sees it
            if (flow.lastRun.status === 'failed' && flows && caller.can('flows:read')) error = (await flows.run(SYSTEM_FLOWS, flow.lastRun.id).catch(() => undefined))?.error ?? null;
            return { id: flow.lastRun.id, status: flow.lastRun.status, error };
        };
        const usedFlows = new Set<string>();
        // what a recipe was given is for someone who may read flows; the others get the sentence without the values
        const mayRead = caller.can('flows:read');
        const shown = (recipe: { id: string; params: Json } | null) => (recipe && !mayRead ? { id: recipe.id, params: {}, masked: true } : recipe);
        const sentence = (recipe: { id: string; params: Json } | null, fallback: string) => (recipe ? recipeSentence(recipe.id, recipe.params, !mayRead) : plainText(fallback));
        for (const a of site.actions ?? []) {
            const flow = a.flowId && flows ? await this.flowOf(flows, a.flowId).catch(() => undefined) : undefined;
            if (a.flowId) usedFlows.add(a.flowId);
            const stats = await this.statsOf(siteId, a.id, week);
            const recipe = flow?.recipe ? { id: flow.recipe.recipe, params: flow.recipe.params } : null;
            const used = await this.usedBy(site, a.id);
            rows.push({
                id: `action:${a.id}`, kind: 'action', enabled: a.enabled && flow?.enabled === true,
                flow: flow ? { id: flow.id, name: flow.name, title: recipe && !mayRead ? sentence(recipe, '') : flow.title } : { id: a.flowId ?? null, name: null, title: null },
                recipe: shown(recipe),
                when: { kind: 'action', label: a.name, actionId: a.id, ...(used[0]?.pageId ? { pageId: used[0].pageId, pageTitle: used[0].pageTitle } : {}) },
                then: { text: sentence(recipe, flow?.title ?? 'a flow that is not there any more') },
                usedBy: used.map((u) => ({ pageId: u.pageId, pageTitle: u.pageTitle, blockId: u.blockId, ...(u.partId ? { partId: u.partId, partName: u.partName } : {}) })),
                stats: { last7Days: stats.last7Days, lastAt: stats.lastAt, lastRun: await lastRun(flow) },
                editable: recipe ? 'recipe' : 'flow',
            });
        }
        if (flows) {
            const scopedItems: any[] = [];
            for (let page = 1; ; page++) {
                const part = await flows.list(SYSTEM_FLOWS, { scope: `site:${siteId}`, size: 100, page });
                scopedItems.push(...part.items);
                if (page * 100 >= part.total || !part.items.length) break;
            }
            for (const raw of scopedItems) {
                const row = raw.hasDraftChanges === true ? { ...raw, recipe: undefined } : raw;
                if (usedFlows.has(row.id)) continue;
                const event: string | undefined = row.trigger?.event;
                const filter: string = row.trigger?.filter ?? '';
                const formId = event === 'site:form-submitted' || event === 'site:submission-status-changed' ? forms.find((f) => filter.includes(`'${f.id}'`))?.id : undefined;
                const form = forms.find((f) => f.id === formId);
                const kind = formId && event === 'site:form-submitted' ? 'form' : String(row.trigger?.type ?? '').endsWith('schedule') ? 'schedule' : 'event';
                const recipe = row.recipe ? { id: row.recipe.recipe as string, params: row.recipe.params as Json } : null;
                const pressed = event === 'site:action-pressed' ? (site.actions ?? []).find((x) => filter.includes(`'${x.id}'`)) : undefined;
                const label = recipe && eventRecipe(recipe.id) ? eventRecipe(recipe.id)!.label : event ? eventLabel(event) + (pressed ? `: ${pressed.name}` : '') : 'An event';
                const runs = flows.runs ? await flows.runs(SYSTEM_FLOWS, { flow: row.id, from: week, size: 1 }).catch(() => undefined) : undefined;
                rows.push({
                    id: `flow:${row.id}`, kind, enabled: row.enabled === true,
                    flow: { id: row.id, name: row.name, title: recipe && !mayRead ? sentence(recipe, '') : row.title },
                    recipe: shown(recipe),
                    when: kind === 'form' ? { kind, label: `${form?.name ?? 'A form'} is submitted`, formId, formName: form?.name } : kind === 'schedule' ? { kind, label: humanSchedule(String(row.trigger?.cron ?? '')), schedule: row.trigger?.cron } : { kind, label, event, ...(formId ? { formId, formName: form?.name } : {}), ...(pressed ? { actionId: pressed.id } : {}) },
                    then: { text: sentence(recipe, row.title) },
                    usedBy: [],
                    stats: { last7Days: runs?.total ?? 0, lastAt: row.lastRun?.startedAt ?? null, lastRun: await lastRun(row) },
                    editable: recipe ? 'recipe' : 'flow',
                });
            }
        }
        const filtered = rows.filter((r) => {
            const when = r.when as Json;
            return (!query.formId || when.formId === query.formId) && (!query.actionId || when.actionId === query.actionId) && (!query.kind || r.kind === query.kind);
        });
        return { items: filtered.slice((pageNo - 1) * size, pageNo * size), total: filtered.length };
    }

    /** `DELETE /sites/{id}/automations/{id}` (`flow:<flowId>` or `action:<actionId>`): removes what the site does. A flow needs a site `site:edit` only when it is a flow of this site that a recipe made. */
    async removeAutomation(siteId: string, id: string, caller: SiteCaller): Promise<void> {
        this.host.require(caller, SitePermissions.Edit);
        const colon = id.indexOf(':');
        const kind = colon > 0 ? id.slice(0, colon) : '';
        const ref = colon > 0 ? id.slice(colon + 1) : id;
        if (kind === 'action') return this.remove(siteId, ref, { flow: '1' }, caller);
        if (kind !== 'flow') throw new SiteError('automation not found', 404);
        const flows = this.flowsOrThrow();
        await this.host.requireSite(siteId);
        const flow = await this.flowOf(flows, ref).catch(() => undefined);
        const scope = flow ? await flows.scopeOf(flow.id) : undefined;
        if (!flow || scope?.plugin !== 'site' || scope.id !== siteId) throw new SiteError('automation not found', 404);
        if (!flow.recipe) throw new SiteError('only a flow a recipe made can be removed here: remove it in Flows', 409, undefined, 'not_recipe_made');
        if (((await this.host.store.getSite(siteId))?.actions ?? []).some((a) => a.flowId === flow.id)) throw new SiteError('a button starts this flow: remove its action instead', 409, undefined, 'in_use');
        await flows.remove(SYSTEM_FLOWS, flow.id, { force: true });
        await this.host.audit('site.automation.remove', caller, `site:${siteId}`, `Flow "${flow.name}" removed`, { siteId, flowId: flow.id });
    }

    // ------------------------------------------------------------------ the press (public)

    /** What the visitor of a press is told: the action's message, else the default. */
    private messages(a: SiteAction) {
        return { ok: a.success && 'message' in a.success ? a.success.message : DEFAULT_SUCCESS, failure: a.failure ?? DEFAULT_FAILURE };
    }

    /**
     * `POST /api/qd/site/public/sites/{siteId}/actions/{actionId}`: checks that the action is on, the origin, the honeypot and the time, the fields and the limits, then
     * publishes `site:action-pressed`. It never waits for the flow and never returns what it makes. Unknown or switched-off actions are 404; every other refusal is an outcome.
     */
    async press(siteId: string, actionId: string, body: Json, req: PressRequest): Promise<PressOutcome> {
        const site = await this.host.store.getSite(siteId);
        const action = site?.actions?.find((a) => a.id === actionId);
        if (!site || !action || !action.enabled || !action.flowId) throw new SiteError('not found', 404);
        if (site.maintenance) throw new SiteError('the site is in maintenance; try again later', 503, undefined, 'maintenance');
        const text = this.messages(action);
        const ipHash = this.host.hashIp(ipKey(req.ip));
        if (req.forwardedUntrusted && !this.warnedForwarded) {
            this.warnedForwarded = true;
            this.host.warn?.('site: presses arrive with X-Forwarded-For but the server does not trust a proxy (trustProxy): every visitor shares one address and the per-visitor limit applies to all of them');
        }
        const one = (name: string) => (typeof body[name] === 'string' ? (body[name] as string) : undefined);
        let page = one('_page') ?? '';
        // the engine's action form has no hidden `_page`: the page is the one the request came from (Referer, then Origin has no path), taken from the site's own addresses only
        if (!page && req.referer) {
            try {
                const url = new URL(req.referer);
                const prefix = site.pathPrefix;
                const path = decodeURIComponent(url.pathname).replace(/\/+$/, '') || '/';
                if (!prefix) page = path;
                else if (path === prefix) page = '/';
                else if (path.startsWith(`${prefix}/`)) page = path.slice(prefix.length);
            } catch {
                page = '';
            }
        }
        let pagePath = page.startsWith('/') && !page.startsWith('//') && page.length <= LIMITS.maxPathLength && /^\/[A-Za-z0-9._~\-/%]*$/.test(page) ? page : '';
        const now = this.host.now().getTime();
        // A refusal costs nothing lasting: it moves a counter in memory (written to the action's counter row at most once a second) and answers one generic body
        const refuse = async (code: string, status: number, message: string): Promise<PressOutcome> => {
            await this.noteRefusal(siteId, actionId, code, now);
            return { ok: false, status, code: 'refused', message, redirect: null, site, pagePath };
        };
        // a site in maintenance, or never published, takes no presses
        if (site.maintenance || !site.activeVersionId) return refuse('unavailable', 503, text.failure);
        // the page the visitor is sent back to (and the event's page) is a page of this site that is live, else the site's root: never a path the visitor made up
        if (pagePath) {
            const live = await this.host.store.getVersion(site.activeVersionId);
            if (!live?.routes.some((r) => r.path === pagePath)) pagePath = '';
        }
        // the origin: a browser sends it on a post; it must be one of the site's own origins (scheme, host and port, not the host alone). The site's hosts count with the port the
        // request came to; `https` is always taken for a site's host (a proxy that does not say so is common), `http` only when the request itself was `http`. The origin of the
        // `baseUrl` counts as it is. A site that names no address takes the origin of the host the request came to.
        const asked = (() => {
            try {
                return new URL(`http://${req.host ?? ''}`);
            } catch {
                return undefined;
            }
        })();
        const requestPort = asked?.port ?? '';
        const schemes = new Set(['https', ...(req.scheme === 'http' ? ['http'] : [])]);
        const allowedOrigins = new Set<string>();
        const hostsOf = site.hosts.map((h) => h.toLowerCase());
        if (site.baseUrl) {
            try {
                allowedOrigins.add(new URL(site.baseUrl).origin);
            } catch {
                /* a base address that is not one names no origin */
            }
        }
        for (const host of hostsOf.length ? hostsOf : asked && !site.baseUrl ? [asked.hostname.toLowerCase()] : []) for (const scheme of schemes) allowedOrigins.add(new URL(`${scheme}://${host}${requestPort ? `:${requestPort}` : ''}`).origin);
        const from = req.origin && req.origin !== 'null' ? req.origin : req.referer;
        let fromOrigin = '';
        try {
            fromOrigin = from ? new URL(from).origin : '';
        } catch {
            fromOrigin = '';
        }
        if (!fromOrigin || fromOrigin === 'null' || !allowedOrigins.has(fromOrigin.toLowerCase())) return refuse('origin', 403, text.failure);
        if (typeof body.website === 'string' && body.website.trim() !== '') {
            // a robot filled the hidden field: it is told it worked
            await this.noteRefusal(siteId, actionId, 'spam', now);
            return { ok: true, status: 200, code: 'ok', message: text.ok, redirect: await this.redirectOf(site, action, pagePath), site, pagePath };
        }
        const t = body._t === undefined ? undefined : Number(body._t);
        if (t !== undefined && Number.isFinite(t) && t < MIN_PRESS_MS) return refuse('too_fast', 429, text.failure);
        // the fields the action allows, with their type and length; control characters are removed (a value may end up in a subject line)
        const fields: Json = {};
        for (const f of action.fields ?? []) {
            const raw = body[f.name];
            if (raw === undefined || raw === '') continue;
            if (typeof raw !== 'string' && typeof raw !== 'number') return refuse('invalid_field', 400, text.failure);
            const value = String(raw);
            if (f.type === 'number') {
                if (!/^-?\d{1,15}(\.\d{1,6})?$/.test(value.trim())) return refuse('invalid_field', 400, text.failure);
                fields[f.name] = Number(value);
            } else {
                const clean = oneLine(value);
                if (clean.length > f.maxLength) return refuse('invalid_field', 400, text.failure);
                fields[f.name] = clean;
            }
        }
        // the limits, in memory (bounded): a visitor address and the site, per hour
        const limits = { perVisitor: action.limit?.perVisitor ?? this.host.limits?.().perVisitor ?? DEFAULT_PER_VISITOR, perSite: action.limit?.perSite ?? this.host.limits?.().perSite ?? DEFAULT_PER_SITE };
        const wideHash = ipWideKey(req.ip) ? this.host.hashIp(ipWideKey(req.ip)) : undefined;
        // the flow must be there, published and on: asked before the visitor's budget is used, so that a refusal that is the server's fault does not cost the visitor a press
        const flows = this.port();
        const flow = flows ? await this.flowOf(flows, action.flowId).catch(() => undefined) : undefined;
        if (!flow || !flow.enabled || flow.publishedVersion === null) return refuse('flow_unavailable', 503, text.failure);
        const counted = this.limiter.hit(siteId, actionId, ipHash || undefined, wideHash || undefined, limits, now);
        if (counted !== 'ok') return refuse(counted, 429, text.failure);
        await this.host.store.addPress({ id: newId(), siteId, actionId, at: iso(now), ipHash: ipHash || null });
        const route = pagePath && site.activeVersionId ? (await this.host.store.getVersion(site.activeVersionId))?.routes.find((r) => r.path === pagePath) : undefined;
        const pageId = route?.pageId ?? null;
        const pageTitle = pageId ? (await this.host.store.getPage(pageId))?.title ?? '' : '';
        await this.host.emit(SITE_ACTION_PRESSED_EVENT, site, {
            actionId, actionName: action.name, pageId, pagePath: route ? pagePath : '', pageTitle, input: action.input ?? {}, fields,
            visitor: { addressHash: ipHash, userAgent: oneLine(req.userAgent ?? '').slice(0, 200), language: oneLine((req.language ?? '').split(',')[0]).slice(0, 35) },
        });
        return { ok: true, status: 200, code: 'ok', message: text.ok, redirect: await this.redirectOf(site, action, pagePath), site, pagePath };
    }

    /** Where a visitor goes after: the page the action names, else nowhere (a browser form goes back to the page it was on). */
    private async redirectOf(site: SiteRecord, action: SiteAction, _pagePath: string): Promise<string | null> {
        if (!action.success || !('pageId' in action.success) || !site.activeVersionId) return null;
        const version = await this.host.store.getVersion(site.activeVersionId);
        const route = version?.routes.find((r) => r.pageId === (action.success as { pageId: string }).pageId);
        if (!route) return null;
        const path = (site.pathPrefix + (route.path === '/' && site.pathPrefix ? '' : route.path)) || '/';
        return /^\/(?![/\\])/.test(path) ? path : null;
    }

    /** The path a browser is sent back to after a press (the page it was on, else the site's front page). */
    backTo(outcome: PressOutcome): string {
        const base = outcome.site.pathPrefix + (outcome.pagePath === '/' && outcome.site.pathPrefix ? '' : outcome.pagePath);
        return base || '/';
    }

    async stats(siteId: string, actionId: string): Promise<ActionStats> {
        return this.statsOf(siteId, actionId, iso(this.host.now().getTime() - 7 * DAY));
    }

    /** The counters of an action: its row plus the refusals that were not written yet. */
    private async statsOf(siteId: string, actionId: string, since: string): Promise<ActionStats> {
        const base = await this.host.store.pressStats(siteId, actionId, since);
        const pending = this.refusals.get(`${siteId}\n${actionId}`);
        if (!pending?.count) return base;
        return { ...base, refused: base.refused + pending.count, lastRefused: !base.lastRefused || iso(pending.at) >= base.lastRefused.at ? { at: iso(pending.at), reason: pending.reason } : base.lastRefused };
    }

    /** The prefix of the press route: where the engine's forms post to. */
    static route(siteId: string, actionId: string): string {
        return `${SITE_PUBLIC_PREFIX}/sites/${siteId}/actions/${actionId}`;
    }
}
