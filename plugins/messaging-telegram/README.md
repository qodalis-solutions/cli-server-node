# @qodalis/cli-server-plugin-messaging-telegram

Telegram bot chat messages provider for the [messaging plugin](../messaging/README.md) of the Qodalis CLI server.

```bash
npm install @qodalis/cli-server-plugin-messaging @qodalis/cli-server-plugin-messaging-telegram
```

```ts
import { telegramProviderType } from '@qodalis/cli-server-plugin-messaging-telegram';
new CliMessagingBuilder().registerProviderType(telegramProviderType); // then create a provider of type `telegram` in the Console
```

| Setting | Meaning |
|---|---|
| `botToken` (secret) | From @BotFather |

Channel `chat`; the recipients are chat ids. `sendMessage` with `subject` and `text` (subject first, on its own line) and
`parse_mode` from `data.parseMode` (`Markdown`, `MarkdownV2` or `HTML`; default none). A 403 (the bot was blocked) or "chat not
found" is permanent and the chat is suppressed (`invalid`), a 429 honours `retry_after`, 5xx and network errors are temporary
(the bot token is never put in an error), a 401 is temporary (the next provider may work), other 4xx permanent. `test` calls
`getMe`.

Attachments are supported: after the text message, one `sendDocument` (multipart, `chat_id` and `document` with the file name and type) per attachment, to each chat; a failure is handled like the text's (permanent errors suppress the chat, 429 honours `retry_after`). A temporary failure of a file retries the whole message, so the text can arrive twice. Telegram bots send files up to 50 MB; `maxAttachmentBytes` (10 MB) applies first.
