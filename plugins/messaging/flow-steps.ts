import { FlowStepError, hasCliPermission, type FlowStepType } from '@qodalis/cli-server-abstractions';
import { CHANNELS, MessagingError } from './model';
import type { MessagingCaller, MessagingService, SendInput } from './service';

/**
 * The flow step `messaging.send`, shared with the flows plugin as the service `flows.steps:messaging`: sends a message
 * as the flow (its caller holds the permissions the flow lists, so the flow must grant `messaging:send`). The step's
 * idempotency key is the message's, so a retried step sends once.
 */
export function createMessagingFlowSteps(service: Pick<MessagingService, 'send'>): FlowStepType[] {
    return [
        {
            type: 'messaging.send',
            secrets: true,
            title: 'Send a message',
            group: 'Messaging',
            icon: '✉️',
            description: 'Sends an email, SMS, push or chat message through the messaging plugin (queued; the delivery log shows what happened)',
            ports: ['out'],
            configSchema: {
                type: 'object',
                properties: {
                    channel: { type: 'string', title: 'Channel', description: 'email, sms, push or chat', enum: [...CHANNELS] },
                    to: { type: 'string', title: 'To', description: 'The address, device token or chat id (a comma separated list for several)' },
                    subject: { type: 'string', title: 'Subject' },
                    body: { type: 'string', title: 'Body', description: 'The text of the message', format: 'multiline' },
                    template: { type: 'string', title: 'Template', description: 'A template key of the messaging plugin (with data)', choices: { provider: 'messaging.templates', allowCustom: true } },
                    data: { type: 'object', title: 'Data', description: 'The values of the template' },
                },
                required: ['channel', 'to'],
            },
            outputSchema: { type: 'object', properties: { messageId: { type: 'string' } } },
            requiredPermissions: ['messaging:send'],
            async execute(ctx) {
                const c = ctx.config;
                const caller: MessagingCaller = {
                    name: ctx.caller.userName,
                    userId: ctx.caller.userId,
                    signedIn: true,
                    can: (permission) => hasCliPermission(ctx.caller.permissions, permission),
                };
                const input: SendInput = {
                    channel: String(c.channel ?? '') as SendInput['channel'],
                    to: String(c.to ?? '')
                        .split(',')
                        .map((x) => x.trim())
                        .filter(Boolean),
                    idempotencyKey: ctx.idempotencyKey,
                };
                if (typeof c.subject === 'string' && c.subject) input.subject = c.subject;
                if (typeof c.body === 'string' && c.body) input.text = c.body;
                if (typeof c.template === 'string' && c.template) input.template = c.template;
                if (c.data && typeof c.data === 'object' && !Array.isArray(c.data)) input.data = c.data as Record<string, unknown>;
                try {
                    const result = await service.send(input, caller);
                    return { port: 'out', output: { messageId: result.id } };
                } catch (err) {
                    if (err instanceof MessagingError) throw new FlowStepError(err.status >= 400 && err.status < 500 && err.status !== 403 ? 'config_error' : 'step_error', err.message);
                    throw new FlowStepError('step_error', err instanceof Error ? err.message : String(err));
                }
            },
        },
    ];
}
