# @qodalis/server-plugin-ai-openai

The OpenAI-compatible model provider for the AI assistant of the Qodalis server. It only translates between the provider contract of the `ai` plugin and the
Chat Completions API (`POST {baseUrl}/chat/completions`, streaming) over plain `fetch`: it runs no tools and keeps no conversation. It serves the API of
OpenAI and the endpoints that copy it: Azure OpenAI, local servers (Ollama's `/v1`, LM Studio, vLLM) and gateways. Qodalis Solutions, MIT.

## Use

Add it after the `ai` plugin:

```ts
import { aiPluginEntry } from '@qodalis/server-plugin-ai';
import { openAiPluginEntry } from '@qodalis/server-plugin-ai-openai';

builder.addPlugin(aiPluginEntry);
builder.addPlugin(openAiPluginEntry);
```

Then, in the Console, create a connection of type **OpenAI** (kind `ai`) and choose it, and a model, on the AI assistant's page. The connection's fields:

| Field | |
|---|---|
| `apiKey` | The API key (secret). It lives in the vault and is never shown, logged or sent anywhere but the base URL. Required for OpenAI and Azure, optional for a local server that takes none. |
| `baseUrl` | Where the API is reached; default `https://api.openai.com/v1`. The path stays as you write it (`/chat/completions` and `/models` are added). Changing it stops the stored key being reused. |
| `organization` | Advanced. Sent as `OpenAI-Organization`. |
| `apiVersion` | Advanced, Azure OpenAI. Adds `?api-version=` to every URL and sends the key as `api-key` instead of `Authorization: Bearer`. |

The connection's **Test** lists the models with the key.

### Azure OpenAI

Set `baseUrl` to `https://<resource>.openai.azure.com/openai/deployments/<deployment>`, `apiVersion` to the version you use (for example `2024-10-21`) and
the resource's key. The deployment's models list is not served at that address, so the built-in table is offered; add your deployment's model by hand on the
AI assistant's page if it is not in it. For the `/openai/v1` endpoint of Azure leave `apiVersion` empty and use `baseUrl` `https://<resource>.openai.azure.com/openai/v1`.

## Models

The list comes from `GET {baseUrl}/models` (embedding, speech, image and moderation models and shut down models left out). A model the plugin knows (the GPT-6,
GPT-5, o-series, GPT-4.1, GPT-4o families and older ones) gets its capabilities and prices from a built-in table; **a model it does not know still works**: it
is listed with `tools: false` until an administrator adds it by hand on the AI assistant's page. GPT-6 Astra and GPT-6.1 Sol need the Responses API for tool
calls, so the table gives them no tools here. Behind an endpoint without a listing the table is offered.

## What is sent

- Streaming with `stream_options.include_usage`; a model the table flags without streaming is called without `stream` and gives one text event.
- `max_completion_tokens` (the deprecated `max_tokens` is refused by reasoning models), `reasoning_effort` with an effort, tools as function tools (not strict),
  a response schema as `response_format` `json_schema` (strict when the schema is closed and fully required).
- The system prompt as a `system` message. Images as `image_url` data URLs, PDFs as `file` parts, text files as text.
- The API caches a stable prefix by itself; cached tokens are read from the usage and priced. No cache marks are sent.
- Tool call ids are kept to `[a-zA-Z0-9_-]` and 40 characters on the way out (the same on the call and its result). A request never has an empty message, a
  tool result without its call or a call without its result.
- Chat Completions carries no reasoning between turns, so nothing is stored for the next request; the reasoning text some compatible endpoints stream
  (`reasoning_content`) is shown and not sent back.

Errors map to the contract (`auth`, `rate_limited` with `retry-after-ms` or `retry-after`, `overloaded`, `context_too_long`, `bad_request`, `unavailable`);
an exhausted balance is `auth`, a spend limit `bad_request`. The key is removed from every message.
