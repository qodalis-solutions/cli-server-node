import {
    ProviderError,
    ProviderSettingsError,
    type ICliMessageProvider,
    type OutboundMessage,
    type ProviderDeps,
    type ProviderSendResult,
    type ProviderType,
} from '@qodalis/cli-server-plugin-messaging';

const PARSE_MODES = ['Markdown', 'MarkdownV2', 'HTML'];

/** Sends chat messages through a Telegram bot (`sendMessage`; the recipients are chat ids). */
export class TelegramProvider implements ICliMessageProvider {
    readonly type = 'telegram';
    readonly channels = ['chat'] as const;
    readonly attachments = true;

    constructor(
        readonly id: string,
        private readonly botToken: string,
        private readonly deps: ProviderDeps,
        private readonly baseUrl = 'https://api.telegram.org',
    ) {}

    private async call(method: string, body?: unknown | FormData): Promise<{ status: number; json: { ok?: boolean; result?: any; description?: string; error_code?: number; parameters?: { retry_after?: number } } }> {
        let res: Response;
        try {
            // A FormData body sets its own multipart Content-Type (with the boundary)
            res = await this.deps.fetch(`${this.baseUrl}/bot${this.botToken}/${method}`, body instanceof FormData ? { method: 'POST', body } : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) });
        } catch (err) {
            // The token is part of the URL: never put the URL in an error
            throw new ProviderError(`Telegram is unreachable: ${err instanceof Error ? err.message.replace(this.botToken, '***') : 'network error'}`, false, 'network');
        }
        return { status: res.status, json: (await res.json().catch(() => ({}))) as never };
    }

    /** Reads a Telegram answer into the id of the message it made, or throws the {@link ProviderError} the answer means. */
    private result(status: number, json: { ok?: boolean; result?: any; description?: string; parameters?: { retry_after?: number } }, chatId: string): string {
        if (json.ok && json.result?.message_id !== undefined) return `${chatId}:${json.result.message_id}`;
        const description = json.description ?? '';
        const message = `Telegram answered HTTP ${status}${description ? `: ${description}` : ''}`;
        if (status === 429) throw new ProviderError(message, false, 'rate_limited', Math.min(json.parameters?.retry_after ?? 1, 7200));
        if (status === 403 || /chat not found|user is deactivated|bot was blocked|bot was kicked|have no rights to send/i.test(description)) {
            throw new ProviderError(message, true, status === 403 ? 'blocked' : 'chat_not_found', undefined, [chatId]);
        }
        if (status >= 500 || status === 0) throw new ProviderError(message, false, `http_${status}`);
        // 401 is the bot token: the next provider may work
        if (status === 401) throw new ProviderError(message, false, 'unauthorized');
        throw new ProviderError(message, true, `http_${status}`);
    }

    private async sendOne(m: OutboundMessage, chatId: string): Promise<string> {
        const parseMode = typeof m.data?.parseMode === 'string' && PARSE_MODES.includes(m.data.parseMode) ? m.data.parseMode : undefined;
        const text = [m.subject, m.text ?? ''].filter(Boolean).join('\n');
        const { status, json } = await this.call('sendMessage', { chat_id: chatId, text, ...(parseMode ? { parse_mode: parseMode } : {}) });
        const id = this.result(status, json, chatId);
        // The files follow the text, one `sendDocument` each (multipart); a failure is handled like the text's
        for (const a of m.attachments ?? []) {
            const form = new FormData();
            form.append('chat_id', chatId);
            form.append('document', new Blob([Buffer.from(a.content, 'base64')], { type: a.contentType }), a.name);
            const sent = await this.call('sendDocument', form);
            this.result(sent.status, sent.json, chatId);
        }
        return id;
    }

    async send(m: OutboundMessage): Promise<ProviderSendResult> {
        const ids: string[] = [];
        const invalid: string[] = [];
        let lastError: ProviderError | undefined;
        for (const chat of m.to) {
            try {
                ids.push(await this.sendOne(m, chat));
            } catch (err) {
                if (!(err instanceof ProviderError)) throw err;
                if (!err.permanent) throw err;
                invalid.push(...(err.invalidAddresses ?? []));
                lastError = err;
            }
        }
        if (ids.length === 0 && lastError) throw new ProviderError(lastError.message, true, lastError.code, undefined, invalid);
        return { providerMessageId: ids[0], status: 'sent', ...(invalid.length ? { invalidAddresses: invalid } : {}) };
    }

    async test(): Promise<void> {
        const { status, json } = await this.call('getMe');
        if (!json.ok) throw new Error(`Telegram answered HTTP ${status}${json.description ? `: ${json.description}` : ''}`);
    }
}

export const telegramProviderType: ProviderType = {
    type: 'telegram',
    title: 'Telegram bot (chat)',
    channels: ['chat'],
    settings: [{ key: 'botToken', label: 'Bot token', type: 'string', required: true, secret: true, description: 'From @BotFather' }],
    create(id, settings, deps) {
        const token = String(settings.botToken ?? '').trim();
        if (!token) throw new ProviderSettingsError('botToken');
        return new TelegramProvider(id, token, deps);
    },
};
