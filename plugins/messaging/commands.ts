import {
    CliCommandParameterDescriptor,
    CliCommandProcessor,
    QdPaging,
    col,
    getQdCaller,
    getPositionals,
    hasQdPermission,
    type CliOutputTone,
    type CliProcessCommand,
    type ICliCommandProcessor,
    type ICliOutput,
} from '@qodalis/server-abstractions';
import { MessagingError, MessagingPermissions } from './model';
import { SYSTEM_CALLER, type MessagingCaller, type MessagingService } from './service';

/** The caller of the terminal command being run: the signed-in user, or (a server without sign-in) the system. */
export function terminalCaller(): MessagingCaller {
    const caller = getQdCaller();
    if (!caller) return SYSTEM_CALLER;
    return { name: caller.userName, userId: caller.userId, signedIn: true, can: (p) => hasQdPermission(caller.permissions, p) };
}

const errorText = (err: unknown) => (err instanceof MessagingError || err instanceof Error ? err.message : String(err));
function fail(out: ICliOutput, err: unknown): number {
    out.error(`Error: ${errorText(err)}`);
    return 1;
}

const TONES: Record<string, CliOutputTone> = { queued: 'info', sending: 'info', sent: 'success', delivered: 'success', bounced: 'error', complained: 'error', failed: 'error', suppressed: 'warning', rate_limited: 'warning', cancelled: 'muted' };
const jsonParam = new CliCommandParameterDescriptor('json', 'Print the result as JSON', false, 'boolean');
const arg = (command: CliProcessCommand, name: string): string | undefined => {
    const v = command.args?.[name];
    return v === undefined || v === true || v === '' ? undefined : String(v);
};
const positional = (command: CliProcessCommand) => getPositionals(command);

/** `--skip`/`--take` as the `page`/`size` of the lists: the size is the take (at most 100) and the page the one the skip falls in. */
function pageQuery(page: { skip: number; take: number }): { page: number; size: number } {
    const size = Math.min(Math.max(page.take, 1), 100);
    return { page: Math.floor(page.skip / size) + 1, size };
}

abstract class MessagingProcessor extends CliCommandProcessor {
    constructor(protected readonly service: MessagingService) {
        super();
    }
}

class SendProcessor extends MessagingProcessor {
    command = 'send';
    destructive = true;
    description = 'Sends a message (queued; the log shows what happened)';
    requiredPermissions = [MessagingPermissions.Send];
    parameters = [
        new CliCommandParameterDescriptor('channel', 'email, sms, push or chat', true, 'string'),
        new CliCommandParameterDescriptor('to', 'The recipient address (a comma separated list for several)', true, 'string'),
        new CliCommandParameterDescriptor('template', 'The template key (with --data)', false, 'string'),
        new CliCommandParameterDescriptor('data', "The template data as JSON: --data '{\"name\":\"Ana\"}'", false, 'string'),
        new CliCommandParameterDescriptor('language', 'The template language (default en)', false, 'string'),
        new CliCommandParameterDescriptor('subject', 'The subject', false, 'string'),
        new CliCommandParameterDescriptor('text', 'The text body', false, 'string'),
        new CliCommandParameterDescriptor('provider', 'Force this provider', false, 'string'),
        jsonParam,
    ];
    examples = [{ command: "messaging send --channel email --to ana@example.com --subject Hi --text 'Hello'" }];

    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        try {
            let data: Record<string, unknown> | undefined;
            const rawData = arg(command, 'data');
            if (rawData) {
                try {
                    data = JSON.parse(rawData) as Record<string, unknown>;
                } catch {
                    return fail(out, '--data must be valid JSON');
                }
            }
            const result = await this.service.send(
                {
                    channel: String(arg(command, 'channel') ?? '') as never,
                    to: (arg(command, 'to') ?? '').split(',').map((s) => s.trim()).filter(Boolean),
                    template: arg(command, 'template'),
                    data,
                    language: arg(command, 'language'),
                    subject: arg(command, 'subject'),
                    text: arg(command, 'text'),
                    provider: arg(command, 'provider'),
                },
                terminalCaller(),
            );
            if (command.args?.json) out.text(JSON.stringify(result, null, 2));
            else out.success(`Message ${result.id}: ${result.status}`);
            return 0;
        } catch (err) {
            return fail(out, err);
        }
    }
}

class LogProcessor extends MessagingProcessor {
    command = 'log';
    readOnly = true;
    description = 'The delivery log: status, channel, recipient, provider and time';
    requiredPermissions = [MessagingPermissions.Read];
    parameters = [
        new CliCommandParameterDescriptor('status', 'queued, sent, delivered, failed, bounced, ...', false, 'string'),
        new CliCommandParameterDescriptor('channel', 'email, sms, push or chat', false, 'string'),
        new CliCommandParameterDescriptor('to', 'An address', false, 'string'),
        new CliCommandParameterDescriptor('template', 'A template key', false, 'string'),
        jsonParam,
        ...QdPaging.parameters(),
    ];
    examples = [{ command: 'messaging log --status failed' }];

    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        try {
            const page = QdPaging.from(command);
            const query = this.service.parseQuery({ status: arg(command, 'status'), channel: arg(command, 'channel'), to: arg(command, 'to'), template: arg(command, 'template') });
            const { items, total } = await this.service.listMessages(terminalCaller(), { ...query, skip: page.skip, take: Math.min(page.take, 100) });
            if (command.args?.json) {
                out.text(JSON.stringify({ items, total }, null, 2));
                return 0;
            }
            if (items.length === 0) {
                out.info('No messages.');
                return 0;
            }
            out.table(
                items.map((m) => [m.id, m.channel, m.to.join(', '), m.template ?? '', m.status, m.provider ?? '', m.createdAt]),
                [col.code('Id'), col.text('Channel'), col.text('To'), col.text('Template'), col.status('Status', TONES), col.text('Provider'), col.datetime('Created')],
                { page, total, rowCommand: items.map((m) => `messaging show ${m.id}`) },
            );
            return 0;
        } catch (err) {
            return fail(out, err);
        }
    }
}

class ShowProcessor extends MessagingProcessor {
    command = 'show';
    readOnly = true;
    description = 'One message with its timeline';
    acceptsValue = true;
    requiredPermissions = [MessagingPermissions.Read];
    parameters = [jsonParam];

    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        try {
            const id = positional(command)[0];
            if (!id) return fail(out, 'name the message: messaging show <id>');
            const m = (await this.service.getMessage(terminalCaller(), id)) as Record<string, any>;
            if (command.args?.json) {
                out.text(JSON.stringify(m, null, 2));
                return 0;
            }
            out.heading(`Message ${m.id}`, { icon: 'file' });
            out.keyValue([
                { key: 'Channel', value: m.channel },
                { key: 'To', value: m.to.join(', ') },
                { key: 'Status', value: m.status },
                { key: 'Provider', value: m.provider ?? '' },
                { key: 'Attempts', value: String(m.attempts) },
                { key: 'Error', value: m.error ?? '' },
                { key: 'Subject', value: m.subject ?? '' },
            ]);
            out.table(
                m.events.map((e: any) => [e.at, e.status, e.detail ?? '']),
                [col.datetime('At'), col.status('Status', TONES), col.text('Detail')],
            );
            return 0;
        } catch (err) {
            return fail(out, err);
        }
    }
}

class RetryProcessor extends MessagingProcessor {
    command = 'retry';
    destructive = true;
    description = 'Retries a failed message';
    acceptsValue = true;
    requiredPermissions = [MessagingPermissions.Manage];

    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        try {
            const id = positional(command)[0];
            if (!id) return fail(out, 'name the message: messaging retry <id>');
            await this.service.retry(terminalCaller(), id);
            out.success(`Message ${id} is queued again.`);
            return 0;
        } catch (err) {
            return fail(out, err);
        }
    }
}

class ProvidersListProcessor extends MessagingProcessor {
    command = 'list';
    readOnly = true;
    description = 'Lists the providers: type, channels, order, state';
    requiredPermissions = [MessagingPermissions.Admin];
    parameters = [jsonParam, ...QdPaging.parameters()];

    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        try {
            const page = QdPaging.from(command);
            const { items, total } = await this.service.listProviders(terminalCaller(), pageQuery(page));
            if (command.args?.json) {
                out.text(JSON.stringify({ items, total }, null, 2));
                return 0;
            }
            if (items.length === 0) {
                out.info('No providers.');
                return 0;
            }
            out.table(
                items.map((p) => [p.id, p.type ?? '', (p.channels ?? []).join(', '), p.priority, `${p.enabled ? 'enabled' : 'disabled'}${(p as { certificateVerified?: boolean }).certificateVerified === false ? ' (certificate not verified)' : ''}`, p.readOnly ? 'code' : 'stored']),
                [col.code('Id'), col.text('Type'), col.text('Channels'), col.number('Order'), col.text('State'), col.text('Source')],
                { page, total },
            );
            return 0;
        } catch (err) {
            return fail(out, err);
        }
    }
}

class ProvidersTestProcessor extends MessagingProcessor {
    command = 'test';
    readOnly = true;
    description = "Checks a provider's credentials";
    acceptsValue = true;
    requiredPermissions = [MessagingPermissions.Admin];

    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        try {
            const id = positional(command)[0];
            if (!id) return fail(out, 'name the provider: messaging providers test <id>');
            const result = await this.service.testProvider(terminalCaller(), id);
            if (result.ok) {
                out.success(`${id}: ok`);
                return 0;
            }
            out.error(`${id}: ${result.error}`);
            return 1;
        } catch (err) {
            return fail(out, err);
        }
    }
}

class ProvidersProcessor extends CliCommandProcessor {
    command = 'providers';
    description = 'Providers: list, test';
    processors: ICliCommandProcessor[];
    private readonly list: ProvidersListProcessor;
    constructor(service: MessagingService) {
        super();
        this.list = new ProvidersListProcessor(service);
        this.processors = [this.list, new ProvidersTestProcessor(service)];
    }
    handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return this.list.handleOutputAsync(command, out);
    }
}

class TemplatesListProcessor extends MessagingProcessor {
    command = 'list';
    readOnly = true;
    description = 'Lists the templates (defaults and overrides)';
    requiredPermissions = [MessagingPermissions.Manage];
    parameters = [jsonParam, ...QdPaging.parameters()];

    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        try {
            const page = QdPaging.from(command);
            const { items, total } = await this.service.listTemplates(terminalCaller(), pageQuery(page));
            if (command.args?.json) {
                out.text(JSON.stringify({ items, total }, null, 2));
                return 0;
            }
            out.table(
                items.map((t) => [t.key, t.channel, t.language, t.version, t.isDefault ? 'default' : 'override']),
                [col.code('Key'), col.text('Channel'), col.text('Language'), col.number('Version'), col.text('Source')],
                { page, total },
            );
            return 0;
        } catch (err) {
            return fail(out, err);
        }
    }
}

class TemplatesPreviewProcessor extends MessagingProcessor {
    command = 'preview';
    readOnly = true;
    description = 'Renders a template with data';
    acceptsValue = true;
    requiredPermissions = [MessagingPermissions.Manage];
    parameters = [
        new CliCommandParameterDescriptor('channel', 'email, sms, push or chat', true, 'string'),
        new CliCommandParameterDescriptor('language', 'The language (default en)', false, 'string'),
        new CliCommandParameterDescriptor('data', 'The data as JSON', false, 'string'),
    ];

    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        try {
            const key = positional(command)[0];
            if (!key) return fail(out, 'name the template: messaging templates preview <key> --channel email');
            let data: unknown = {};
            const rawData = arg(command, 'data');
            if (rawData) {
                try {
                    data = JSON.parse(rawData);
                } catch {
                    return fail(out, '--data must be valid JSON');
                }
            }
            const rendered = await this.service.preview(terminalCaller(), { key, channel: arg(command, 'channel'), language: arg(command, 'language'), data });
            if (rendered.subject) out.text(`Subject: ${rendered.subject}`);
            if (rendered.text) out.text(rendered.text);
            if (rendered.html) out.text(rendered.html);
            return 0;
        } catch (err) {
            return fail(out, err);
        }
    }
}

class TemplatesProcessor extends CliCommandProcessor {
    command = 'templates';
    description = 'Templates: list, preview';
    processors: ICliCommandProcessor[];
    private readonly list: TemplatesListProcessor;
    constructor(service: MessagingService) {
        super();
        this.list = new TemplatesListProcessor(service);
        this.processors = [this.list, new TemplatesPreviewProcessor(service)];
    }
    handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return this.list.handleOutputAsync(command, out);
    }
}

class SuppressListProcessor extends MessagingProcessor {
    command = 'list';
    readOnly = true;
    description = 'Lists the suppressed addresses';
    requiredPermissions = [MessagingPermissions.Admin];
    parameters = [new CliCommandParameterDescriptor('channel', 'email, sms, push or chat', false, 'string'), new CliCommandParameterDescriptor('q', 'Text in the address', false, 'string'), jsonParam, ...QdPaging.parameters()];

    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        try {
            const page = QdPaging.from(command);
            const size = Math.min(page.take, 100);
            const result = await this.service.listSuppressions(terminalCaller(), { channel: arg(command, 'channel'), q: arg(command, 'q'), ...pageQuery(page) });
            if (command.args?.json) {
                out.text(JSON.stringify(result, null, 2));
                return 0;
            }
            if (result.items.length === 0) {
                out.info('No suppressed addresses.');
                return 0;
            }
            out.table(
                result.items.map((s) => [s.channel, s.address, s.reason, s.createdAt, s.detail ?? '']),
                [col.text('Channel'), col.code('Address'), col.text('Reason'), col.datetime('Since'), col.text('Detail')],
                { page: { skip: page.skip, take: size }, total: result.total },
            );
            return 0;
        } catch (err) {
            return fail(out, err);
        }
    }
}

class SuppressAddProcessor extends MessagingProcessor {
    command = 'add';
    description = 'Suppresses an address: nothing is sent to it';
    acceptsValue = true;
    requiredPermissions = [MessagingPermissions.Admin];
    parameters = [new CliCommandParameterDescriptor('channel', 'email, sms, push or chat (default email)', false, 'string')];

    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        try {
            const address = positional(command)[0];
            if (!address) return fail(out, 'name the address: messaging suppress add <address>');
            await this.service.addSuppression(terminalCaller(), { channel: arg(command, 'channel') ?? 'email', address, reason: 'manual' });
            out.success(`${address} is suppressed.`);
            return 0;
        } catch (err) {
            return fail(out, err);
        }
    }
}

class SuppressRemoveProcessor extends MessagingProcessor {
    command = 'rm';
    destructive = true;
    description = 'Removes an address from the suppression list';
    acceptsValue = true;
    requiredPermissions = [MessagingPermissions.Admin];
    parameters = [new CliCommandParameterDescriptor('channel', 'email, sms, push or chat (default email)', false, 'string')];

    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        try {
            const address = positional(command)[0];
            if (!address) return fail(out, 'name the address: messaging suppress rm <address>');
            await this.service.removeSuppression(terminalCaller(), arg(command, 'channel') ?? 'email', address);
            out.success(`${address} is not suppressed any more.`);
            return 0;
        } catch (err) {
            return fail(out, err);
        }
    }
}

class SuppressProcessor extends CliCommandProcessor {
    command = 'suppress';
    description = 'The suppression list: list, add, rm';
    processors: ICliCommandProcessor[];
    private readonly list: SuppressListProcessor;
    constructor(service: MessagingService) {
        super();
        this.list = new SuppressListProcessor(service);
        this.processors = [this.list, new SuppressAddProcessor(service), new SuppressRemoveProcessor(service)];
    }
    handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return this.list.handleOutputAsync(command, out);
    }
}

/** `messaging`: `send`, `log`, `show`, `retry`, `providers list|test`, `templates list|preview`, `suppress list|add|rm`. */
export class CliMessagingCommandProcessor extends CliCommandProcessor {
    command = 'messaging';
    description = 'Messaging: send email, SMS, push and chat messages, the delivery log, templates, providers and suppressions';
    module = 'messaging';
    icon = '✉️';
    processors: ICliCommandProcessor[];
    private readonly log: LogProcessor;

    constructor(service: MessagingService) {
        super();
        this.log = new LogProcessor(service);
        this.processors = [new SendProcessor(service), this.log, new ShowProcessor(service), new RetryProcessor(service), new ProvidersProcessor(service), new TemplatesProcessor(service), new SuppressProcessor(service)];
    }

    handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return this.log.handleOutputAsync(command, out);
    }
}
