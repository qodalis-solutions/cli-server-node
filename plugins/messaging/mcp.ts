import { hasQdPermission, redactSecretValues, type CliOutputBlock } from '@qodalis/server-abstractions';
import { MESSAGE_STATUSES, MessagingError, MessagingPermissions } from './model';
import { SYSTEM_CALLER, type MessagingCaller, type MessagingService } from './service';

// The server's MCP tool shapes, repeated here so the plugin does not depend on @qodalis/server-node
type PropertySchema = { type: 'string' | 'integer' | 'boolean' | 'array' | 'object'; description?: string; default?: unknown; items?: { type: 'string' }; enum?: string[] };
type ToolResult = { text: string; structured?: Record<string, unknown>; isError: boolean };
type ToolContext = { auth?: { userId?: string; userName?: string; permissions?: string[] } };

export interface MessagingMcpTool {
    name: string;
    description: string;
    inputSchema: { type: 'object'; properties: Record<string, PropertySchema>; required: string[]; additionalProperties: false };
    requiredPermissions: string[];
    annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
    call(args: Record<string, unknown>, context: ToolContext): Promise<ToolResult>;
    /** A dry run that sends nothing, as output blocks (a refusal is a callout, never a throw) */
    preview?(args: Record<string, unknown>, context: ToolContext): Promise<{ blocks: CliOutputBlock[] }>;
}

const schema = (properties: Record<string, PropertySchema>, required: string[] = []): MessagingMcpTool['inputSchema'] => ({ type: 'object', properties, required, additionalProperties: false });
const json = (value: Record<string, unknown>, text?: string): ToolResult => ({ text: text ?? JSON.stringify(value, null, 2), structured: value, isError: false });

function callerOf(context: ToolContext): MessagingCaller {
    const auth = context.auth;
    if (!auth) return SYSTEM_CALLER;
    return { name: auth.userName, userId: auth.userId, signedIn: true, can: (p) => hasQdPermission(auth.permissions, p) };
}

/**
 * Messaging tools: `messaging_send` (`messaging:send`; changes data, left out of a read-only server), and the read-only
 * `messaging_log`, `messaging_message` (`messaging:read`) and `messaging_providers` (`messaging:admin`).
 */
export class MessagingMcpToolProvider {
    readonly name = 'messaging';

    constructor(private readonly service: MessagingService) {}

    getTools(): MessagingMcpTool[] {
        const s = this.service;
        const guarded =
            (fn: (args: Record<string, unknown>, caller: MessagingCaller) => Promise<ToolResult>) =>
            async (args: Record<string, unknown>, context: ToolContext): Promise<ToolResult> => {
                try {
                    return await fn(args, callerOf(context));
                } catch (err) {
                    return { text: err instanceof MessagingError || err instanceof Error ? err.message : String(err), isError: true };
                }
            };
        return [
            {
                name: 'messaging_send',
                description: 'Sends a message (queued): channel email, sms, push or chat; recipients in to; either subject, text and html, or a template key with data. Returns the id and the status',
                inputSchema: schema(
                    {
                        channel: { type: 'string', description: 'email, sms, push or chat' },
                        to: { type: 'array', items: { type: 'string' }, description: 'Addresses, device tokens or chat ids' },
                        subject: { type: 'string' },
                        text: { type: 'string' },
                        html: { type: 'string' },
                        template: { type: 'string', description: 'A template key (with data)' },
                        data: { type: 'object', description: 'Template data' },
                        language: { type: 'string', description: 'Template language (default en)' },
                        priority: { type: 'string', description: 'normal or high' },
                        idempotencyKey: { type: 'string', description: 'The same key within 24 hours returns the first message' },
                    },
                    ['channel', 'to'],
                ),
                requiredPermissions: [MessagingPermissions.Send],
                annotations: { destructiveHint: true }, // a sent message cannot be taken back
                preview: async (args, context) => {
                    try {
                        // The checks of the send and the message as it would go out; nothing is queued, no provider is called
                        const m = await s.checkSend(args as never, callerOf(context));
                        if (m.duplicateOf) return { blocks: [{ type: 'callout', tone: 'warning', title: 'Already sent', value: `The idempotency key was used within the last 24 hours: the message already sent as ${m.duplicateOf} is the answer, and nothing new would be sent.` } as CliOutputBlock] };
                        const shown = (text: string | null) => (text === null ? '' : redactSecretValues(text));
                        const blocks: CliOutputBlock[] = [
                            { type: 'key-value', entries: [
                                { key: 'Channel', value: m.channel },
                                { key: 'To', value: m.to.join(', ') },
                                ...(m.subject !== null ? [{ key: 'Subject', value: shown(m.subject) }] : []),
                                ...(m.template ? [{ key: 'Template', value: m.template }] : []),
                                { key: 'Priority', value: m.priority },
                                ...(m.sendAt ? [{ key: 'Send at', value: m.sendAt }] : []),
                            ] } as unknown as CliOutputBlock,
                        ];
                        if (m.text) blocks.push({ type: 'code', value: shown(m.text), language: 'text', title: 'Text' } as unknown as CliOutputBlock);
                        if (m.html) blocks.push({ type: 'code', value: shown(m.html), language: 'html', title: 'HTML' } as unknown as CliOutputBlock);
                        if (m.dropped.length) blocks.push({ type: 'callout', tone: 'warning', title: 'Would not be sent to', value: m.dropped.join('\n') } as CliOutputBlock);
                        blocks.push({ type: 'callout', tone: 'info', value: 'Nothing is sent until the message is approved: a sent message cannot be taken back.' } as CliOutputBlock);
                        return { blocks };
                    } catch (err) {
                        return { blocks: [{ type: 'callout', tone: 'danger', value: err instanceof Error ? err.message : String(err) } as CliOutputBlock] };
                    }
                },
                call: guarded(async (args, caller) => {
                    const result = await s.send(args as never, caller);
                    return json({ ...result }, `Message ${result.id}: ${result.status}`);
                }),
            },
            {
                name: 'messaging_log',
                description: 'The delivery log, newest first (addresses masked without messaging:manage): filter by status, channel, recipient, template',
                inputSchema: schema({
                    status: { type: 'string', description: `One of: ${MESSAGE_STATUSES.join(', ')}` },
                    channel: { type: 'string' },
                    to: { type: 'string' },
                    template: { type: 'string' },
                    page: { type: 'integer', description: 'Page, from 1', default: 1 },
                    size: { type: 'integer', description: 'Messages per page (1-100)', default: 20 },
                }),
                requiredPermissions: [MessagingPermissions.Read],
                annotations: { readOnlyHint: true },
                call: guarded(async (args, caller) => {
                    const query = s.parseQuery({ status: args.status, channel: args.channel, to: args.to, template: args.template, page: args.page, size: args.size });
                    const result = await s.listMessages(caller, query);
                    const text = result.items.map((m) => `${m.id} ${m.status.padEnd(10)} ${m.channel} ${m.to.join(',')}`).join('\n');
                    return json({ ...result }, text || 'No messages');
                }),
            },
            {
                name: 'messaging_message',
                description: 'One message with its timeline of statuses and the error',
                inputSchema: schema({ id: { type: 'string', description: 'The message id' } }, ['id']),
                requiredPermissions: [MessagingPermissions.Read],
                annotations: { readOnlyHint: true },
                call: guarded(async (args, caller) => json({ ...(await s.getMessage(caller, String(args.id ?? ''))) })),
            },
            {
                name: 'messaging_providers',
                description: 'The providers: type, channels, failover order, state (secrets masked)',
                inputSchema: schema({ page: { type: 'integer', default: 1 }, size: { type: 'integer', description: 'Providers per page (1-100)', default: 20 } }),
                requiredPermissions: [MessagingPermissions.Admin],
                annotations: { readOnlyHint: true },
                call: guarded(async (args, caller) => json({ ...(await s.listProviders(caller, { page: args.page, size: args.size })) })),
            },
        ];
    }
}
