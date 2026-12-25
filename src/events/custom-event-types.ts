import type { CliConfigValue, CliEventAudienceSpec, CliEventDeclaration, ICliConfigStore } from '@qodalis/cli-server-abstractions';
import type { CliEventCatalog } from './cli-event-catalog';

/** Custom event types (contract 3A.2): declared at runtime by an administrator, stored in the config store (provider `events`, section `types`). */
export const CUSTOM_TYPE_PATTERN = /^app:[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)*$/;
export const MAX_CUSTOM_TYPES = 200;
const PROVIDER = 'events';
const SECTION = 'types';

export interface CustomEventTypeInput {
    type?: unknown;
    description?: unknown;
    audience?: unknown;
    schema?: unknown;
    sample?: unknown;
}

export interface CustomTypeIssue {
    field: string;
    message: string;
}

export class CustomTypeError extends Error {
    constructor(
        readonly status: 400 | 404 | 409,
        readonly code: 'invalid_type' | 'type_taken' | 'not_found',
        message: string,
        readonly issues: CustomTypeIssue[] = [],
    ) {
        super(message);
    }
}

/** Whether the catalog's entry is the stored declaration (the audience, description and fields decide). */
const same = (known: CliEventDeclaration, decl: CliEventDeclaration): boolean =>
    JSON.stringify([known.description, known.audience, known.schema, known.sample]) === JSON.stringify([decl.description, decl.audience, decl.schema, decl.sample]);

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** `internal`, `authenticated`, or any other string as a permission (`{ permission }`). */
function audienceOf(value: unknown): CliEventAudienceSpec | undefined {
    if (value === 'internal' || value === 'authenticated') return value;
    if (typeof value === 'string' && /^[a-z][a-z0-9_.*-]*:[a-z0-9_.*-]+$/i.test(value)) return { permission: value };
    if (isObject(value) && typeof value.permission === 'string' && value.permission && Object.keys(value).length === 1) return { permission: value.permission };
    return undefined;
}

export function customTypeDeclaration(input: unknown, issues: CustomTypeIssue[]): CliEventDeclaration | undefined {
    const body = isObject(input) ? (input as CustomEventTypeInput) : {};
    const before = issues.length;
    const type = body.type;
    if (typeof type !== 'string' || !CUSTOM_TYPE_PATTERN.test(type) || type.length > 100) issues.push({ field: 'type', message: 'type is app:name, lower-case letters, digits, "-" and dots (app:order.paid)' });
    const description = body.description;
    if (typeof description !== 'string' || !description.trim() || description.length > 300) issues.push({ field: 'description', message: 'description is 1 to 300 characters' });
    const audience = audienceOf(body.audience);
    if (!audience) issues.push({ field: 'audience', message: 'audience is internal, authenticated, or a permission such as orders:read' });
    let schema: Record<string, unknown> | undefined;
    if (body.schema !== undefined) {
        const s = body.schema;
        if (!isObject(s) || !isObject(s.properties) || Object.keys(s.properties).length > 50) issues.push({ field: 'schema', message: 'schema is { type: "object", properties: { name: { type, description } } } with at most 50 fields' });
        else schema = s;
    }
    let sample: Record<string, unknown> | undefined;
    if (body.sample !== undefined) {
        if (!isObject(body.sample)) issues.push({ field: 'sample', message: 'sample is an object' });
        else sample = body.sample;
    }
    if (issues.length > before) return undefined;
    return { type: type as string, description: (description as string).trim(), group: 'Custom', audience: audience!, publishable: true, ...(schema ? { schema } : {}), ...(sample ? { sample } : {}) };
}

export class CustomEventTypes {
    private loaded = false;

    constructor(
        private readonly catalog: CliEventCatalog,
        private readonly store: () => ICliConfigStore,
        private readonly audit?: (event: string, details: string) => void,
    ) {}

    /** Called after this copy created, changed or deleted a type: the server publishes `events:types-changed` so the other copies read the store again. */
    onChanged?: () => void;

    /**
     * Reads the stored declarations into the catalog (the store may not be ready at construction) and makes the catalog's custom types equal to
     * them: types added, changed or deleted by another copy take effect here (contract 21.1). Run at start, on `events:types-changed` and once a minute.
     */
    async load(): Promise<void> {
        const stored = await this.store().read(PROVIDER, SECTION);
        const wanted = new Map<string, CliEventDeclaration>();
        for (const value of Object.values(stored.values)) {
            const decl = this.declarationOf(value, []);
            if (decl) wanted.set(decl.type, decl);
        }
        for (const known of this.list()) if (!wanted.has(known.type)) this.catalog.remove(known.type);
        for (const decl of wanted.values()) {
            const known = this.catalog.find(decl.type);
            if (known && !known.custom) continue;
            if (known && same(known, decl)) continue;
            if (known) this.catalog.remove(decl.type);
            this.catalog.add('custom', [decl], { custom: true });
        }
        this.loaded = true;
    }

    list(): Array<CliEventDeclaration & { source: string }> {
        return this.catalog.all().filter((e) => e.custom) as never;
    }

    private declarationOf(input: unknown, issues: CustomTypeIssue[]): CliEventDeclaration | undefined {
        return customTypeDeclaration(input, issues);
    }

    async create(input: unknown, actor: string): Promise<CliEventDeclaration> {
        const issues: CustomTypeIssue[] = [];
        const decl = this.declarationOf(input, issues);
        if (!decl) throw new CustomTypeError(400, 'invalid_type', 'invalid event type', issues);
        if (this.catalog.find(decl.type)) throw new CustomTypeError(409, 'type_taken', `${decl.type} is already declared`);
        if (this.list().length >= MAX_CUSTOM_TYPES) throw new CustomTypeError(400, 'invalid_type', `at most ${MAX_CUSTOM_TYPES} custom types`, [{ field: 'type', message: `at most ${MAX_CUSTOM_TYPES} custom types` }]);
        await this.store().write(PROVIDER, SECTION, { [decl.type]: decl as unknown as CliConfigValue });
        this.catalog.add('custom', [decl], { custom: true });
        this.audit?.('events.type.created', `${actor}: ${decl.type}`);
        this.onChanged?.();
        return this.catalog.find(decl.type)!;
    }

    async update(type: string, input: unknown, actor: string): Promise<CliEventDeclaration> {
        const known = this.catalog.find(type);
        if (!known?.custom) throw new CustomTypeError(404, 'not_found', `${type} is not a custom type`);
        const issues: CustomTypeIssue[] = [];
        const decl = this.declarationOf({ ...(input as object), type }, issues);
        if (!decl) throw new CustomTypeError(400, 'invalid_type', 'invalid event type', issues);
        await this.store().write(PROVIDER, SECTION, { [type]: decl as unknown as CliConfigValue });
        this.catalog.remove(type);
        this.catalog.add('custom', [decl], { custom: true });
        this.audit?.('events.type.updated', `${actor}: ${type}`);
        this.onChanged?.();
        return this.catalog.find(type)!;
    }

    async remove(type: string, actor: string): Promise<void> {
        const known = this.catalog.find(type);
        if (!known?.custom) throw new CustomTypeError(404, 'not_found', `${type} is not a custom type`);
        await this.store().write(PROVIDER, SECTION, { [type]: null });
        this.catalog.remove(type);
        this.audit?.('events.type.deleted', `${actor}: ${type}`);
        this.onChanged?.();
    }

    get isLoaded(): boolean {
        return this.loaded;
    }
}
