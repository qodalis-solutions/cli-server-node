# @qodalis/server-plugin-ai-anthropic

The Anthropic model provider for the AI assistant of the Qodalis server. It only translates between the provider contract of the `ai` plugin and the
Anthropic Messages API (`POST /v1/messages`, streaming) over plain `fetch`: it runs no tools and keeps no conversation. Qodalis Solutions, MIT.

## Use

Add it after the `ai` plugin:

```ts
import { aiPluginEntry } from '@qodalis/server-plugin-ai';
import { anthropicPluginEntry } from '@qodalis/server-plugin-ai-anthropic';

builder.addPlugin(aiPluginEntry);
builder.addPlugin(anthropicPluginEntry);
```

Then, in the Console, create a connection of type **Anthropic** (kind `ai`) with your API key and choose it, and a model, on the AI assistant's page.
The connection's fields:

| Field | |
|---|---|
| `apiKey` | The Anthropic API key (secret, required). It lives in the vault and is never shown, logged or sent anywhere but the base URL. |
| `baseUrl` | Advanced. Where the API is reached; empty: `https://api.anthropic.com`. Changing it stops the stored key being reused. |

The connection's **Test** lists the models with the key.

## Models

The list comes from `GET /v1/models` (retired models left out). A model the plugin knows (Fable, Opus, Sonnet and Haiku families) gets its capabilities
and prices from a built-in table; a model it does not know is listed with `tools: false` until an administrator adds it by hand on the AI assistant's page.
Behind a gateway without a listing the table is offered.

## What is sent

- Streaming, API version `2026-10-21`. `temperature`, `top_p` and `top_k` are never sent (the API refuses them).
- With an effort, adaptive thinking (summarized) and `output_config.effort`; the signed thinking blocks of an answer come back to the API with the next request.
- Prompt caching marks (`cache_control`) on the messages the assistant asks for, at most four.
- A response schema becomes `output_config.format`.
- Images and PDF or text files are sent as image and document blocks.

Errors map to the contract (`auth`, `rate_limited` with the `retry-after`, `overloaded`, `context_too_long`, `bad_request`, `unavailable`). The key is
removed from every message.
