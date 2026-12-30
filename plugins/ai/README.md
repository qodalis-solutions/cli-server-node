# @qodalis/server-plugin-ai

The core of the AI assistant for the Qodalis server: the contract of a model provider (`IQdAiProvider`), a registry the
provider plugins join, the stores of conversations, messages, approvals, events and usage, and the settings. The
conversation loop and the HTTP API at `/api/v1/qd/ai` come in later releases of the plan.

## Install

```ts
import { createQdServer } from '@qodalis/server-node';
import { aiPluginEntry } from '@qodalis/server-plugin-ai';

createQdServer({ configure: (b) => b.addPlugin(aiPluginEntry, { database: 'main' }) });
```

Add the databases plugin first to keep conversations in a database (tables `QdAiConversations`, `QdAiMessages`,
`QdAiApprovals`, `QdAiEvents`, `QdAiUsage`, migration source `qd-ai`); without a `database` setting they are kept in
memory and lost on a restart (an attention notice says so). The users plugin is optional.

The plugin needs a model: a connection of kind `ai` (added by a provider plugin such as `ai-anthropic`, `ai-openai` or
`ai-ollama`) and a `model` that supports tools. Without them its state is `needs-configuration`.

## Provider plugins

A provider plugin requires `ai`, gets the service by name and registers its provider:

```ts
const ai = context.services.get<AiService>('ai');
ai.registerProvider(myProvider); // { type, title, connectionType, models(connection), chat(request, connection, signal) }
```

A provider only translates: it keeps no state, stores nothing and never calls a tool. The types (`AiChatRequest`,
`AiChatEvent`, `AiModelInfo`, `AiProviderError`, ...) are exported by this package. `scriptedProvider` (type `test`,
connection type `ai-test`) answers from a script, for tests.

## Settings

| Key | Default | |
|---|---|---|
| `connection` | none | the model provider (connection kind `ai`), required |
| `model`, `smallModel` | none | the assistant's model (must support tools), and the one for titles and summaries |
| `effort` | `medium` | for a model that reasons |
| `models` | `[]` | models added or corrected by hand |
| `database` | none (memory) | the SQL connection that keeps the data |
| `instructions`, `tools`, `exclude`, `alwaysAsk`, `shell` | | what the assistant may do; `alwaysAsk` defaults to `plugins_install` and `plugins_update`, which ask every time even after a conversation grant |
| `maxSteps`, `dailyTokensPerUser`, `monthlyTokens`, `retentionDays` | 25, 2000000, 0, 90 | limits; 0 is no limit (`retentionDays`: keep) |

Billable tokens of a model call: `input + output + cacheWrite + ceil(cacheRead / 10)`.

## License

MIT. Qodalis Solutions.
