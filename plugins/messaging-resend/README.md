# @qodalis/cli-server-plugin-messaging-resend

Resend email (API and delivery webhooks) provider for the [messaging plugin](../messaging/README.md) of the Qodalis CLI server.

```bash
npm install @qodalis/cli-server-plugin-messaging @qodalis/cli-server-plugin-messaging-resend
```

```ts
import { resendProviderType } from '@qodalis/cli-server-plugin-messaging-resend';
new CliMessagingBuilder().registerProviderType(resendProviderType); // then create a provider of type `resend` in the Console
```

| Setting | Meaning |
|---|---|
| `apiKey` (secret) | The Resend API key |
| `from` | A sender of a verified domain |
| `webhookSecret` (secret) | The webhook signing secret (`whsec_...`) |
| `baseUrl` | `https://api.resend.com` |

Channel `email`. `POST /emails` with the message id as `Idempotency-Key`. HTTP 429, 408 and 5xx are temporary (`Retry-After`
is honoured), 401 and 403 too (the key or domain is the settings' fault, the next provider may work), an invalid recipient is
permanent and suppressed, other 4xx permanent. `test` lists the domains.

Webhook: set the endpoint to `https://<server>/api/qcli/messaging/webhooks/<provider id>` in Resend. The Svix signature
(`svix-id`, `svix-timestamp`, `svix-signature`: HMAC-SHA256 of `id.timestamp.body` with the base64 secret after `whsec_`, a
5 minute tolerance) is checked on the raw body; a bad one is 401. `email.delivered` sets `delivered`; `email.bounced`
`bounced` (a `Permanent` bounce suppresses the address); `email.complained` `complained` (suppresses); `email.failed`
`failed`; `email.delivery_delayed` adds an event only; others are ignored.

Attachments are supported (Resend's `attachments: [{ filename, content (base64), content_type }]`); the messaging plugin's `maxAttachmentBytes` setting (10 MB) limits their size (Resend itself takes up to 40 MB per email).
