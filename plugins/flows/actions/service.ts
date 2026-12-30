import { randomUUID } from 'crypto';
import { FlowStepError, PagingError, hasQdPermission, pagingOf, qdEventBusWithSource, type AuditEntry, type QdPluginLogger, type FlowStepContext, type IQdEventBus, type PageRequest } from '@qodalis/server-abstractions';
import { FlowsError } from '../errors';
import type { FlowIssue } from '../model';
import { SecretMasker, type FlowSecretResolver } from '../secrets';
import type { FlowActionRecord, FlowsStore } from '../store';
import { FlowNameTakenError } from '../store';
import { checkRenderedConfig } from '../steps/check-config';
import type { FlowStepRegistry } from '../steps/registry';
import { ACTION_PREFIX, DEFAULT_ACTION_GROUP, canonicalizeAction, requiredPermissionsOf, typeOfAction, validateAction, type ActionDefinition } from './model';
import { ACTION_TEST_RUN_PREFIX, createActionStep, type ActionStepDeps } from './step';

/** Who is calling (the flows service's caller). */
export interface ActionsCaller {
    userId?: string;
    userName?: string;
    can(permission: string): boolean;
    permissions?: string[];
}

export const REFRESH_MS = 30_000;
const TEST_TIMEOUT_MS = 60_000;

export interface FlowActionView {
    id: string;
    name: string;
    type: string;
    title: string;
    group: string;
    origin: 'ui' | 'code';
    revision: number;
    definition: ActionDefinition;
    createdAt?: string;
    updatedAt?: string;
    updatedBy?: string | null;
    issues: FlowIssue[];
}

export interface FlowActionsServiceOptions {
    store: FlowsStore;
    registry: FlowStepRegistry;
    eventBus: IQdEventBus;
    steps: ActionStepDeps;
    audit?: (entry: Omit<AuditEntry, 'timestamp'> & { timestamp?: number }) => Promise<void> | void;
    secrets?: FlowSecretResolver;
    logger?: QdPluginLogger;
    clock?: () => Date;
    /** Whether the saver may start a flow by hand (the flows service's `mayRun`); a custom action that starts a flow is checked when it is saved. */
    mayRun?(caller: ActionsCaller, flow: string): Promise<boolean | undefined>;
}

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

/**
 * Custom actions (contract section 7a): stored definitions that become the step types `custom.<name>`. The registry holds them;
 * a change registers or removes the type at once, another instance's change is found by a cheap stamp every 30 seconds.
 */
export class FlowActionsService {
    private readonly store: FlowsStore;
    private readonly registry: FlowStepRegistry;
    private readonly bus: IQdEventBus;
    private readonly code = new Map<string, ActionDefinition>();
    /** The actions of the store as the registry holds them, by name, with their revision. */
    private readonly loaded = new Map<string, number>();
    private stamp: { count: number; latest: string | null } | undefined;
    private timer?: ReturnType<typeof setInterval>;

    constructor(private readonly options: FlowActionsServiceOptions) {
        this.store = options.store;
        this.registry = options.registry;
        this.bus = qdEventBusWithSource(options.eventBus, 'flows');
    }

    // ------------------------------------------------------------------ lifecycle

    /** Actions written in code (`addAction`): validated now (a bad one throws), registered by `start`. */
    addCode(definition: unknown): void {
        const issues = validateAction(definition);
        if (issues.length) throw new Error(`flows: the action ${isObject(definition) ? String(definition.name) : '?'} is not valid: ${issues[0].field ? `${issues[0].field}: ` : ''}${issues[0].message}`);
        const def = canonicalizeAction(definition as ActionDefinition);
        if (this.code.has(def.name)) throw new Error(`flows: the action ${def.name} is added twice`);
        this.code.set(def.name, def);
    }

    /** Registers the code actions and those of the store, and starts the 30-second refresh. */
    async start(refreshMs: number = REFRESH_MS): Promise<void> {
        for (const def of this.code.values()) this.registry.register(createActionStep(def, this.options.steps), 'custom');
        await this.reload();
        if (refreshMs > 0) {
            this.timer = setInterval(() => void this.refresh().catch((err) => this.options.logger?.warn(`flows: refreshing actions: ${String(err)}`)), refreshMs);
            this.timer.unref?.();
        }
    }

    dispose(): void {
        if (this.timer) clearInterval(this.timer);
        this.timer = undefined;
    }

    /** Looks at the stamp (one statement) and reloads the actions only when it moved. */
    async refresh(): Promise<boolean> {
        const stamp = await this.store.actionStamp();
        if (this.stamp && stamp.count === this.stamp.count && stamp.latest === this.stamp.latest) return false;
        await this.reload();
        return true;
    }

    private async reload(): Promise<void> {
        const stamp = await this.store.actionStamp();
        const all = await this.store.allActions();
        const present = new Set<string>();
        for (const record of all) {
            present.add(record.name);
            if (this.code.has(record.name)) continue;
            if (this.loaded.get(record.name) === record.revision && this.registry.get(typeOfAction(record.name))) continue;
            this.registerRecord(record);
        }
        for (const name of [...this.loaded.keys()]) {
            if (present.has(name)) continue;
            this.loaded.delete(name);
            this.registry.unregister(typeOfAction(name));
        }
        this.stamp = stamp;
    }

    private registerRecord(record: FlowActionRecord): void {
        const issues = validateAction(record.definition);
        if (issues.length) {
            this.options.logger?.warn(`flows: the stored action ${record.name} is not valid and is left out: ${issues[0].message}`);
            this.registry.unregister(typeOfAction(record.name));
            this.loaded.set(record.name, record.revision);
            return;
        }
        this.registry.register(createActionStep(record.definition, this.options.steps), 'custom');
        this.loaded.set(record.name, record.revision);
    }

    // ------------------------------------------------------------------ helpers

    private now(): string {
        return (this.options.clock ?? (() => new Date()))().toISOString();
    }

    /** An action of kind flow starts its flow as the flow's caller: the saver must be allowed to start it themselves. */
    private async checkRunner(caller: ActionsCaller, def: ActionDefinition): Promise<void> {
        const flow = def.run.type === 'flow' ? def.run.flow : undefined;
        if (typeof flow !== 'string' || !flow || flow.includes('{{')) return;
        if ((await this.options.mayRun?.(caller, flow)) === false) throw FlowsError.runnerEscalation(flow);
    }

    /** Whoever saves an action holds every permission it lists: editing an action never does more than its editor may. */
    private checkPermissions(caller: ActionsCaller, def: ActionDefinition): void {
        const lacking = (def.permissions ?? []).filter((p) => !caller.can(p));
        if (lacking.length) throw FlowsError.permissionEscalation(lacking, `the action ${def.name}`);
    }

    /** What every save of an action asks of the saver: the permissions the action lists and, for a flow action, the right to start that flow. */
    private async checkDefinition(caller: ActionsCaller, def: ActionDefinition): Promise<void> {
        this.checkPermissions(caller, def);
        await this.checkRunner(caller, def);
    }

    private require(caller: ActionsCaller, permission: string): void {
        if (!caller.can(permission)) throw FlowsError.forbidden(permission);
    }

    private actor(caller: ActionsCaller): string {
        return caller.userName ?? caller.userId ?? 'system';
    }

    private async audit(event: string, caller: ActionsCaller, target: string, details: string, properties?: Record<string, unknown>): Promise<void> {
        if (!this.options.audit) return;
        try {
            const username = this.actor(caller);
            await this.options.audit({ event, username, actor: username, target, details, ...(properties ? { properties } : {}) });
        } catch (err) {
            this.options.logger?.warn(`flows: audit failed: ${err instanceof Error ? err.message : String(err)}`);
        }
    }

    private async emit(type: string, data: Record<string, unknown>): Promise<void> {
        await this.bus.publish(type, data);
        // Every copy reads the actions again at once (contract 35.7); a failed publish leaves it to the 30 second check
        if (type.startsWith('flow:action-')) await this.bus.publish('flows:actions-changed', { name: data.name }).catch(() => undefined);
    }

    private paging(query: Record<string, unknown>): PageRequest {
        try {
            return pagingOf(query);
        } catch (err) {
            if (err instanceof PagingError) throw FlowsError.invalidField(err.field, err.message);
            throw err;
        }
    }

    private static codeView(def: ActionDefinition): FlowActionView {
        return { id: `code:${def.name}`, name: def.name, type: typeOfAction(def.name), title: def.title || def.name, group: def.group || DEFAULT_ACTION_GROUP, origin: 'code', revision: 1, definition: clone(def), issues: [] };
    }

    private static view(record: FlowActionRecord): FlowActionView {
        return { id: record.id, name: record.name, type: typeOfAction(record.name), title: record.title, group: record.group, origin: 'ui', revision: record.revision, definition: clone(record.definition), createdAt: record.createdAt, updatedAt: record.updatedAt, updatedBy: record.updatedBy, issues: [] };
    }

    private async find(idOrName: string): Promise<FlowActionView & { record?: FlowActionRecord }> {
        const bare = idOrName.startsWith('code:') ? idOrName.slice(5) : idOrName;
        const code = this.code.get(bare);
        if (code) return FlowActionsService.codeView(code);
        const record = await this.store.getAction(idOrName);
        if (!record) throw FlowsError.notFound('action');
        return { ...FlowActionsService.view(record), record };
    }

    private definitionOf(body: unknown): ActionDefinition {
        const raw = isObject(body) ? body.definition : undefined;
        if (!isObject(raw)) throw FlowsError.invalidField('definition', 'definition must be an object');
        const issues = validateAction(raw);
        if (issues.length) throw FlowsError.invalidDefinition(issues);
        return canonicalizeAction(raw as unknown as ActionDefinition);
    }

    // ------------------------------------------------------------------ API

    async list(caller: ActionsCaller, query: Record<string, unknown> = {}): Promise<{ items: FlowActionView[]; total: number }> {
        this.require(caller, 'flows:read');
        const paging = this.paging(query);
        const q = typeof query.q === 'string' ? query.q.trim().toLowerCase() : '';
        const fromCode = [...this.code.values()].filter((d) => !q || d.name.includes(q) || (d.title ?? '').toLowerCase().includes(q)).map(FlowActionsService.codeView);
        // Code actions first (they are few), then the stored ones, paged as one list ordered by name
        const stored = await this.store.listActions({ q, paging: { page: 1, size: Number.MAX_SAFE_INTEGER, skip: 0 } });
        const all = [...fromCode, ...stored.items.filter((r) => !this.code.has(r.name)).map(FlowActionsService.view)].sort((a, b) => a.name.localeCompare(b.name));
        return { items: all.slice(paging.skip, paging.skip + paging.size), total: all.length };
    }

    async get(caller: ActionsCaller, idOrName: string): Promise<FlowActionView> {
        this.require(caller, 'flows:read');
        const { record: _record, ...view } = await this.find(idOrName);
        return view;
    }

    async validate(caller: ActionsCaller, body: unknown): Promise<{ issues: FlowIssue[] }> {
        this.require(caller, 'flows:read');
        return { issues: validateAction(isObject(body) ? body.definition : undefined) };
    }

    /**
     * What a save checks before it writes, whether it creates the action or replaces it: the permission, the definition, the permissions the saver must hold,
     * the flow an action of kind flow starts, a name a code action holds, the replaced action being one of the UI. The action as saved now, when there is one.
     * Writes nothing.
     */
    async checkSave(caller: ActionsCaller, body: unknown): Promise<{ definition: ActionDefinition; current?: FlowActionView }> {
        this.require(caller, 'flows:edit');
        const def = this.definitionOf(body);
        await this.checkDefinition(caller, def);
        if (this.code.has(def.name)) throw FlowsError.codeAction();
        const current = await this.find(def.name).then(({ record: _record, ...view }) => view, (err) => (err instanceof FlowsError && err.code === 'not_found' ? undefined : Promise.reject(err)));
        return { definition: def, current };
    }

    async create(caller: ActionsCaller, body: unknown): Promise<FlowActionView> {
        this.require(caller, 'flows:edit');
        const def = this.definitionOf(body);
        await this.checkDefinition(caller, def);
        if (this.code.has(def.name)) throw FlowsError.actionNameTaken(def.name);
        const now = this.now();
        const record: FlowActionRecord = {
            id: randomUUID(),
            name: def.name,
            title: def.title || def.name,
            group: def.group || DEFAULT_ACTION_GROUP,
            definition: def,
            revision: 1,
            createdAt: now,
            createdBy: this.actor(caller),
            updatedAt: now,
            updatedBy: this.actor(caller),
        };
        try {
            await this.store.insertAction(record);
        } catch (err) {
            if (err instanceof FlowNameTakenError) throw FlowsError.actionNameTaken(def.name);
            throw err;
        }
        this.registerRecord(record);
        this.stamp = await this.store.actionStamp();
        await this.audit('flows.action.create', caller, `action:${def.name}`, `Created the custom action ${def.name}`, { name: def.name });
        await this.emit('flow:action-created', { name: def.name, type: typeOfAction(def.name) });
        return FlowActionsService.view(record);
    }

    async update(caller: ActionsCaller, idOrName: string, body: unknown): Promise<FlowActionView> {
        this.require(caller, 'flows:edit');
        const current = await this.find(idOrName);
        if (current.origin === 'code') throw FlowsError.codeAction();
        const expected = isObject(body) ? body.expectedRevision : undefined;
        if (typeof expected !== 'number' || !Number.isInteger(expected) || expected < 1) throw FlowsError.invalidField('expectedRevision', 'expectedRevision must be the revision you loaded');
        const def = this.definitionOf(body);
        if (def.name !== current.name) throw FlowsError.invalidField('name', 'the name of an action cannot change');
        await this.checkDefinition(caller, def);
        const record: FlowActionRecord = { ...current.record!, title: def.title || def.name, group: def.group || DEFAULT_ACTION_GROUP, definition: def, updatedAt: this.now(), updatedBy: this.actor(caller) };
        if (!(await this.store.updateAction(record, expected))) {
            const latest = await this.store.getAction(current.id);
            if (!latest) throw FlowsError.notFound('action');
            throw FlowsError.actionConflict(latest.revision);
        }
        const saved = { ...record, revision: expected + 1 };
        this.registerRecord(saved);
        this.stamp = await this.store.actionStamp();
        await this.audit('flows.action.update', caller, `action:${def.name}`, `Updated the custom action ${def.name}`, { name: def.name, revision: saved.revision });
        await this.emit('flow:action-updated', { name: def.name, type: typeOfAction(def.name), revision: saved.revision });
        return FlowActionsService.view(saved);
    }

    async remove(caller: ActionsCaller, idOrName: string, options: { force?: boolean } = {}): Promise<void> {
        this.require(caller, 'flows:edit');
        const current = await this.find(idOrName);
        if (current.origin === 'code') throw FlowsError.codeAction();
        const users = await this.usedBy(typeOfAction(current.name));
        if (users.length && !options.force) throw FlowsError.inUse(users);
        await this.store.deleteAction(current.id);
        this.loaded.delete(current.name);
        this.registry.unregister(typeOfAction(current.name));
        this.stamp = await this.store.actionStamp();
        await this.audit('flows.action.delete', caller, `action:${current.name}`, `Deleted the custom action ${current.name}${users.length ? ` (used by ${users.join(', ')})` : ''}`, { name: current.name, force: !!options.force, usedBy: users });
        await this.emit('flow:action-deleted', { name: current.name, type: typeOfAction(current.name) });
    }

    /** The names of the flows whose draft or a published version uses the step type. */
    async usedBy(type: string): Promise<string[]> {
        const names = new Set<string>();
        for (let page = 1; ; page++) {
            const flows = await this.store.listFlows({ paging: { page, size: 100, skip: (page - 1) * 100 } });
            for (const row of flows.items) {
                const flow = await this.store.getFlow(row.id);
                if (!flow) continue;
                if (flow.draft.nodes.some((n) => n.type === type)) names.add(flow.name);
                const versions = await this.store.listVersions(flow.id, { page: 1, size: 1000, skip: 0 });
                for (const v of versions.items) {
                    const full = await this.store.getVersion(flow.id, v.version);
                    if (full?.definition.nodes.some((n) => n.type === type)) names.add(flow.name);
                }
            }
            if (page * 100 >= flows.total) break;
        }
        return [...names].sort();
    }

    /**
     * Runs the action once as the caller (not stored): needs `flows:run` and the permissions of the action's kind.
     * `{ status, output?, error?, durationMs }`.
     */
    async test(caller: ActionsCaller, idOrName: string, body: unknown): Promise<{ status: 'completed' | 'failed'; output?: unknown; error?: { code: string; message: string; output?: unknown }; durationMs: number }> {
        this.require(caller, 'flows:run');
        const found = await this.find(idOrName);
        for (const permission of requiredPermissionsOf(found.definition)) this.require(caller, permission);
        // A flow kind starts its flow as a person would: the tester must be one of its runners (a templated name is checked when it starts)
        const target = found.definition.run.type === 'flow' ? found.definition.run.flow : undefined;
        if (typeof target === 'string' && target && !target.includes('{{') && (await this.options.mayRun?.(caller, target)) === false) throw FlowsError.notRunner();
        const input = isObject(body) && isObject(body.input) ? body.input : {};
        const step = this.registry.get(typeOfAction(found.name));
        if (!step?.execute) throw FlowsError.notFound('action');
        const started = Date.now();
        const masker = new SecretMasker();
        const problems = checkRenderedConfig(step.configSchema, input);
        if (problems.length) return { status: 'failed', error: { code: 'config_error', message: problems[0].message }, durationMs: Date.now() - started };
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), TEST_TIMEOUT_MS);
        timer.unref?.();
        const name = this.actor(caller);
        const permissions = caller.permissions ?? ['*'];
        const ctx: FlowStepContext = {
            config: input,
            context: { trigger: null, steps: {}, vars: {}, run: { id: `test:${found.name}`, correlationId: randomUUID() }, flow: { id: 'test', name: `test:${found.name}`, version: 0 } },
            idempotencyKey: `test:${found.name}:${randomUUID()}`,
            signal: ctrl.signal,
            timeoutMs: TEST_TIMEOUT_MS,
            caller: { userId: caller.userId ?? name, userName: name, permissions: [...permissions] },
            logger: { debug() {}, info() {}, warn() {}, error() {} },
            now: () => new Date(),
            flow: { id: 'test', name: `test:${found.name}`, version: 0 },
            runId: `${ACTION_TEST_RUN_PREFIX}${found.name}`,
            nodeId: 'test',
            secrets: masker.reader(this.options.secrets),
        };
        let result: { status: 'completed' | 'failed'; output?: unknown; error?: { code: string; message: string; output?: unknown } };
        try {
            const out = await step.execute(ctx);
            result = { status: 'completed', output: masker.value('output' in out ? out.output : undefined) };
        } catch (err) {
            if (err instanceof FlowStepError) result = { status: 'failed', error: { code: err.code, message: masker.text(err.message), ...(err.output !== undefined ? { output: masker.value(err.output) } : {}) } };
            else result = { status: 'failed', error: { code: 'step_error', message: masker.text(err instanceof Error ? err.message : String(err)) } };
        } finally {
            clearTimeout(timer);
        }
        const durationMs = Date.now() - started;
        await this.audit('flows.action.test', caller, `action:${found.name}`, `Tested the custom action ${found.name}: ${result.status}`, { name: found.name, status: result.status });
        return { ...result, durationMs };
    }
}

export { ACTION_PREFIX };
export const actionPermissionsOk = (caller: { permissions?: string[] }, def: ActionDefinition): boolean => requiredPermissionsOf(def).every((p) => hasQdPermission(caller.permissions, p));
