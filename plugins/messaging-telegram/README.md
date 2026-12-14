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
