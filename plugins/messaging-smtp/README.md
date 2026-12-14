# @qodalis/cli-server-plugin-messaging-smtp

SMTP email (nodemailer) provider for the [messaging plugin](../messaging/README.md) of the Qodalis CLI server.

```bash
npm install @qodalis/cli-server-plugin-messaging @qodalis/cli-server-plugin-messaging-smtp
```

```ts
import { smtpProviderType } from '@qodalis/cli-server-plugin-messaging-smtp';
new CliMessagingBuilder().registerProviderType(smtpProviderType); // then create a provider of type `smtp` in the Console
// or from the plugin loader: builder.addPlugin(smtpEntry) registers the type on the messaging plugin
```

| Setting | Meaning |
|---|---|
| `host`, `port` (587) | The SMTP server |
| `secure` | Implicit TLS (port 465); otherwise STARTTLS is used when offered |
| `requireTls` | Refuse to send without STARTTLS |
| `user`, `password` (secret) | Login; empty: none |
| `from` | `Ana <ana@example.com>` |
| `rejectUnauthorized` (true) | Verify the server certificate |

Channel `email`. Errors: a 5xx reply is permanent (550, 551 and 553 suppress the rejected addresses as `invalid`), a 4xx reply,
a network error and a refused login are temporary (a login error is the settings' fault, so the next provider may work).
Recipients the server rejects while others are accepted are suppressed and the message counts as sent. `test` runs the SMTP
`verify` (connect, TLS, login). Marketing mail gets the `List-Unsubscribe` headers from the messaging plugin. Tested against
an in-process fake SMTP server (`smtp-server`).
