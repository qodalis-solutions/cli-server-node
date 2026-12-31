import {
    CliCommandParameterDescriptor,
    CliCommandProcessor,
    QdConfigPermissions,
    getPositionals,
    getQdCaller,
    hasQdPermission,
    isQdConfigError,
    qdConfigContext,
    type CliProcessCommand,
    type ICliCommandProcessor,
    type ICliOutput,
    type IQdConfigService,
} from '@qodalis/server-abstractions';
import { col } from '@qodalis/server-abstractions';

type PageStatus = 403 | 404 | 500 | 503;
const SETTINGS: Record<PageStatus, string> = { 404: 'notFound', 403: 'noAccess', 500: 'serverError', 503: 'maintenancePage' };
const NAMES: Record<string, PageStatus> = { notfound: 404, noaccess: 403, servererror: 500, maintenance: 503, maintenancepage: 503 };

/** What the error-page commands use: the config service (the settings live in `console` / `errorPages`), the server's pages and, for `--file`, the file service. */
export interface ErrorPagesCommandDeps {
    config: () => IQdConfigService | undefined;
    errorPages: () => { custom?: (status: PageStatus) => string | undefined; maintenance?: () => boolean; defaultPage(status: PageStatus, language?: string): string } | undefined;
    files?: () => { stat(path: string): Promise<{ type: string; size: number }>; readBytes(path: string, max: number): Promise<Buffer> } | undefined;
}

const jsonParam = new CliCommandParameterDescriptor('json', 'Print the result as JSON', false, 'boolean');

function contextOf() {
    const caller = getQdCaller();
    return qdConfigContext(caller ? { userId: caller.userId, userName: caller.userName, permissions: caller.permissions } : undefined, 'terminal');
}

const parseStatus = (word: string | undefined): PageStatus => {
    const status = word && /^\d+$/.test(word) ? (Number(word) as PageStatus) : word ? NAMES[word.toLowerCase()] : undefined;
    if (!status || !(status in SETTINGS)) throw new Error(`name the page: 404, 403, 500 or 503 (or ${Object.values(SETTINGS).join(', ')})`);
    return status;
};

abstract class Base extends CliCommandProcessor {
    acceptsValue = true;
    constructor(protected readonly deps: ErrorPagesCommandDeps) {
        super();
    }
    protected service(): IQdConfigService {
        const service = this.deps.config();
        if (!service) throw new Error('the server has no configuration service');
        return service;
    }
    protected async change(changes: Record<string, string | boolean | null>): Promise<void> {
        await this.service().update('console', 'errorPages', { changes }, contextOf());
    }
    protected abstract body(command: CliProcessCommand, out: ICliOutput): Promise<number | void>;
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        try {
            return ((await this.body(command, out)) as number | undefined) ?? 0;
        } catch (err) {
            out.error(`Error: ${isQdConfigError(err) ? `${err.message}${(err as { errors?: Record<string, string> }).errors ? `: ${JSON.stringify((err as { errors?: unknown }).errors)}` : ''}` : err instanceof Error ? err.message : String(err)}`);
            return 1;
        }
    }
}

class MaintenanceStatus extends Base {
    command = 'status';
    readOnly = true;
    description = 'Whether maintenance is on (every site and unmatched address answers 503 while it is)';
    parameters = [jsonParam];
    examples = [{ command: 'admin maintenance status' }];
    protected async body(command: CliProcessCommand, out: ICliOutput) {
        const on = this.deps.errorPages()?.maintenance?.() === true;
        if (command.args?.json) return void out.text(JSON.stringify({ maintenance: on }));
        out.text(on ? 'Maintenance is ON: sites and unmatched addresses answer 503; /qd, /api and /ws keep working.' : 'Maintenance is off.');
    }
}

class MaintenanceSwitch extends Base {
    requiredPermissions = [QdConfigPermissions.Write];
    constructor(deps: ErrorPagesCommandDeps, readonly command: 'on' | 'off', readonly description: string) {
        super(deps);
        this.examples = [{ command: `admin maintenance ${command}` }];
    }
    protected async body(_command: CliProcessCommand, out: ICliOutput) {
        await this.change({ maintenance: this.command === 'on' });
        out.success(this.command === 'on' ? 'Maintenance is on: every site and unmatched address answers 503.' : 'Maintenance is off.');
    }
}

class ErrorPagesShow extends Base {
    command = 'show';
    readOnly = true;
    description = 'Shows the pages the server answers itself: which are custom; with a page (404, 403, 500, 503) its HTML (admin error-pages show 404 [--default])';
    parameters = [new CliCommandParameterDescriptor('default', 'The built-in page, not the custom one', false, 'boolean'), jsonParam];
    examples = [{ command: 'admin error-pages show 404' }];
    protected async body(command: CliProcessCommand, out: ICliOutput) {
        const pages = this.deps.errorPages();
        if (!pages) throw new Error('the server has no error pages service');
        const word = getPositionals(command)[0];
        if (!word) {
            const rows = (Object.keys(SETTINGS) as unknown as PageStatus[]).map((s) => [Number(s), SETTINGS[Number(s) as PageStatus], pages.custom?.(Number(s) as PageStatus) ? 'custom' : 'built-in']);
            if (command.args?.json) return void out.text(JSON.stringify(rows.map(([status, setting, kind]) => ({ status, setting, kind }))));
            return void out.table(rows, [col.number('Status'), col.code('Setting'), col.text('Page')]);
        }
        const status = parseStatus(word);
        const html = command.args?.default ? pages.defaultPage(status) : (pages.custom?.(status) ?? pages.defaultPage(status));
        out.text(html);
    }
}

class ErrorPagesSet extends Base {
    command = 'set';
    description = 'Sets a page (needs config:write): admin error-pages set 404 --html <text> | --file <path in Files>; one HTML document, the tokens {{path}}, {{status}}, {{serverName}} and {{homeUrl}} are filled in';
    requiredPermissions = [QdConfigPermissions.Write];
    parameters = [new CliCommandParameterDescriptor('html', 'The page as text', false, 'string'), new CliCommandParameterDescriptor('file', 'A file of Files with the page (needs files:read)', false, 'string')];
    examples = [{ command: 'admin error-pages set 404 --file /data/404.html' }];
    protected async body(command: CliProcessCommand, out: ICliOutput) {
        const status = parseStatus(getPositionals(command)[0]);
        const text = command.args?.html;
        const file = command.args?.file;
        if (typeof text === 'string' && typeof file === 'string') throw new Error('give --html or --file, not both');
        let html: string;
        if (typeof file === 'string') {
            const files = this.deps.files?.();
            if (!files) throw new Error('the filesystem plugin is not loaded: --file reads a file of Files; use --html');
            const caller = getQdCaller();
            if (caller && !hasQdPermission(caller.permissions, 'files:read')) throw new Error('forbidden: missing permission files:read');
            const stat = await files.stat(file);
            if (stat.type !== 'file') throw new Error(`${file} is a folder`);
            html = (await files.readBytes(file, Math.min(stat.size, 512 * 1024))).toString('utf8');
        } else if (typeof text === 'string') html = text;
        else throw new Error('usage: admin error-pages set <404|403|500|503> --html <text> | --file <path>');
        await this.change({ [SETTINGS[status]]: html });
        out.success(`The ${status} page is set.`);
    }
}

class ErrorPagesReset extends Base {
    command = 'reset';
    description = 'Puts the built-in page back (needs config:write): admin error-pages reset 404';
    requiredPermissions = [QdConfigPermissions.Write];
    examples = [{ command: 'admin error-pages reset 404' }];
    protected async body(command: CliProcessCommand, out: ICliOutput) {
        const status = parseStatus(getPositionals(command)[0]);
        await this.change({ [SETTINGS[status]]: null });
        out.success(`The ${status} page is the built-in one again.`);
    }
}

class Group extends CliCommandProcessor {
    acceptsValue = true;
    processors: ICliCommandProcessor[];
    constructor(readonly command: string, readonly description: string, subs: ICliCommandProcessor[], private readonly fallback: ICliCommandProcessor) {
        super();
        this.processors = subs;
    }
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return (await this.fallback.handleOutputAsync!(command, out)) ?? 0;
    }
}

/** `admin maintenance status|on|off` and `admin error-pages show|set|reset`: the settings `console` / `errorPages`, written through the config service (audited, validated). */
export function errorPageProcessors(deps: ErrorPagesCommandDeps): ICliCommandProcessor[] {
    const status = new MaintenanceStatus(deps);
    const show = new ErrorPagesShow(deps);
    return [
        new Group('maintenance', 'Maintenance: status, on, off', [status, new MaintenanceSwitch(deps, 'on', 'Turns maintenance on: sites and unmatched addresses answer 503 (needs config:write)'), new MaintenanceSwitch(deps, 'off', 'Turns maintenance off (needs config:write)')], status),
        new Group('error-pages', 'The pages the server answers itself (404, 403, 500, 503): show, set, reset', [show, new ErrorPagesSet(deps), new ErrorPagesReset(deps)], show),
    ];
}
