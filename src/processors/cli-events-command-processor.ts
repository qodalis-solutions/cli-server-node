import {
    CliCommandParameterDescriptor,
    CliCommandProcessor,
    CliProcessCommand,
    col,
    getPositionals,
    hasCliPermission,
    type ICliCommandProcessor,
    type ICliEventBus,
    type ICliOutput,
} from '@qodalis/cli-server-abstractions';
import type { CliEventCatalog } from '../events/cli-event-catalog';
import { getCliCaller } from '../auth/cli-caller';

const READ = 'events:read';
const PUBLISH = 'events:publish';
const TYPE_RE = /^[^\s:*]+:[^\s*]+$/;

const jsonParam = new CliCommandParameterDescriptor('json', 'Print the result as JSON', false, 'boolean');

/** A whole number from `min` to `max` in `--name`, else `fallback`. */
function intArg(command: CliProcessCommand, name: string, fallback: number, min: number, max: number): number {
    const raw = command.args?.[name];
    const n = typeof raw === 'number' ? raw : typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : NaN;
    return Number.isInteger(n) && n >= min && n <= max ? n : fallback;
}

class EventsCatalogProcessor extends CliCommandProcessor {
    command = 'catalog';
    description = 'Lists the event types the server and its plugins publish, sorted by type';
    requiredPermissions = [READ];
    parameters = [
        new CliCommandParameterDescriptor('q', 'Text in the type or the description', false, 'string'),
        new CliCommandParameterDescriptor('page', 'Page, from 1', false, 'number', undefined, 1),
        new CliCommandParameterDescriptor('size', 'Rows per page (1 to 100)', false, 'number', undefined, 20),
        jsonParam,
    ];

    constructor(private readonly catalog: CliEventCatalog) {
        super();
    }

    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        const q = typeof command.args?.q === 'string' ? command.args.q : undefined;
        const page = intArg(command, 'page', 1, 1, 1_000_000);
        const size = intArg(command, 'size', 20, 1, 100);
        const all = this.catalog.search(q);
        const items = all.slice((page - 1) * size, page * size);
        if (command.args?.json) {
            out.text(JSON.stringify({ items, total: all.length }, null, 2));
            return 0;
        }
        if (items.length === 0) {
            out.info('No events.');
            return 0;
        }
        out.table(
            items.map((e) => [e.type, e.group, e.source, typeof e.audience === 'string' ? e.audience : [e.audience.permission, e.audience.user ? 'user' : ''].filter(Boolean).join(' or '), e.description]),
            [col.code('Type'), col.text('Group'), col.text('Source'), col.code('Audience'), col.text('Description')],
            { page: { skip: (page - 1) * size, take: size }, total: all.length },
        );
        return 0;
    }
}

class EventsPublishProcessor extends CliCommandProcessor {
    command = 'publish';
    description = 'Publishes an event (events publish <type> [--data <json>]); the audience is the catalog entry\'s permission, else everyone';
    acceptsValue = true;
    valueRequired = true;
    requiredPermissions = [PUBLISH];
    parameters = [new CliCommandParameterDescriptor('data', 'The event data, a JSON object', false, 'string')];

    constructor(
        private readonly catalog: CliEventCatalog,
        private readonly bus: () => ICliEventBus | undefined,
    ) {
        super();
    }

    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        const fail = (text: string) => {
            out.error(`Error: ${text}`);
            return 1;
        };
        const [type] = getPositionals(command);
        if (!type) return fail('usage: events publish <type> [--data <json>]');
        if (!TYPE_RE.test(type)) return fail(`invalid event type: ${type} (namespace:name)`);
        let data: Record<string, unknown> = {};
        const raw = command.args?.data;
        if (raw !== undefined && raw !== true && raw !== '') {
            try {
                const parsed: unknown = typeof raw === 'string' ? JSON.parse(raw) : raw;
                if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return fail('--data must be a JSON object');
                data = parsed as Record<string, unknown>;
            } catch {
                return fail('--data is not valid JSON');
            }
        }
        const bus = this.bus();
        if (!bus) return fail('the event bus is not available');
        const declared = this.catalog.find(type);
        if (declared && declared.publishable !== true) return fail(`the event type ${type} is reserved: only the ${declared.source} plugin publishes it`);
        await bus.publish(type, data, undefined, { source: 'manual' });
        out.success(`Published ${type}.`);
        return 0;
    }
}

/**
 * `events`: the event catalog and publishing from the terminal. `events catalog [--q] [--page] [--size] [--json]`
 * needs `events:read`, `events publish <type> [--data <json>]` needs `events:publish`.
 */
export class CliEventsCommandProcessor extends CliCommandProcessor {
    command = 'events';
    description = 'Server events: the catalog of event types, and publishing one';
    module = 'events';
    icon = '📣';
    processors: ICliCommandProcessor[];
    private readonly list: EventsCatalogProcessor;

    constructor(catalog: CliEventCatalog, bus: () => ICliEventBus | undefined) {
        super();
        this.list = new EventsCatalogProcessor(catalog);
        this.processors = [this.list, new EventsPublishProcessor(catalog, bus)];
    }

    /** Without a sub-command: the catalog (the root has no permission of its own, so it is checked here). */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        const caller = getCliCaller();
        if (caller && !hasCliPermission(caller.permissions, READ)) {
            out.error(`Error: forbidden: missing permission ${READ}`);
            return 1;
        }
        return this.list.handleOutputAsync(command, out);
    }
}
