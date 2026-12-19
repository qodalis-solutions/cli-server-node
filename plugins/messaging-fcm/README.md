# @qodalis/cli-server-plugin-messaging-fcm

Firebase Cloud Messaging push (HTTP v1) provider for the [messaging plugin](../messaging/README.md) of the Qodalis CLI server.

```bash
npm install @qodalis/cli-server-plugin-messaging @qodalis/cli-server-plugin-messaging-fcm
```

```ts
import { fcmProviderType } from '@qodalis/cli-server-plugin-messaging-fcm';
new CliMessagingBuilder().registerProviderType(fcmProviderType); // then create a provider of type `fcm` in the Console
```

| Setting | Meaning |
|---|---|
| `serviceAccount` (secret) | The JSON of the service account key, or the path of its file |

Channel `push`; the recipients are device tokens. An OAuth token is made from the service account (a signed RS256
assertion) and cached until a minute before it expires; a 401 refreshes it once. `subject` is the notification title, `text`
the body, `data` is sent as FCM data (values as strings, objects as JSON), `high` priority is Android high priority.
`UNREGISTERED` and an `INVALID_ARGUMENT` about the token are permanent and the token is suppressed (`invalid`); an
`INVALID_ARGUMENT` about the payload is permanent only; `UNAVAILABLE`, quota (429, `Retry-After`) and network errors are
temporary. With several tokens, the live ones are sent and the dead ones are suppressed.

Attachments are not supported (a push carries no files): a send with attachments to a `push` channel served only by this provider fails with `attachments_unsupported`.
