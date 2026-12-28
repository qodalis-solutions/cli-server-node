import type { CliChoiceRegistration } from '@qodalis/cli-server-abstractions';
import type { MessagingService } from './service';

/** `messaging.templates` (template keys) and `messaging.channels` (email, sms, push, chat with their providers), for who may send or manage messages. */
export function createMessagingChoices(service: () => MessagingService): CliChoiceRegistration[] {
    const permission = ['messaging:send', 'messaging:manage', 'messaging:admin'];
    return [
        {
            id: 'messaging.templates',
            permission,
            provider: async () => (await service().templateChoices()).map((t) => ({ value: t.key, description: t.channels.join(', ') })),
        },
        {
            id: 'messaging.channels',
            permission,
            provider: () =>
                service()
                    .channelChoices()
                    .map((c) => ({ value: c.channel, ...(c.providers.length ? { description: c.providers.join(', ') } : { badge: 'no provider' }) })),
        },
    ];
}
