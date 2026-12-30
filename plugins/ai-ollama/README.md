# @qodalis/server-plugin-ai-ollama

The Ollama model provider for the AI assistant of the Qodalis server. It only translates between the provider contract of the `ai` plugin and Ollama's own
chat API (`POST /api/chat`, newline-delimited JSON) over plain `fetch`: it runs no tools and keeps no conversation. Qodalis Solutions, MIT.

## Use

Add it after the `ai` plugin:

```ts
import { aiPluginEntry } from '@qodalis/server-plugin-ai';
import { ollamaPluginEntry } from '@qodalis/server-plugin-ai-ollama';

builder.addPlugin(aiPluginEntry);
builder.addPlugin(ollamaPluginEntry);
```

Then, in the Console, create a connection of type **Ollama** (kind `ai`) and choose it, and a model, on the AI assistant's page. The connection's fields:

| Field | |
|---|---|
| `baseUrl` | Where Ollama is reached; default `http://localhost:11434`. The paths `/api/chat`, `/api/tags` and `/api/show` are added. Changing it stops the stored key being reused. |
| `apiKey` | Optional secret. A local server takes none and then no `Authorization` header is sent. For a protected endpoint (a proxy in front of Ollama) or the hosted API at `https://ollama.com` it is sent as `Authorization: Bearer <key>` to the base URL, and only there. It is never shown, logged or put in an error. |

The connection's **Test** lists the models with `GET /api/tags`. A server that cannot be reached is `unavailable` and the message names the base URL.

## Models

The list is what the server has pulled (`GET /api/tags`), each model read with `POST /api/show`:

- `tools`, `images` (`vision`) and `reasoning` (`thinking`) are true only when `show` reports the capability. A model without `tools` is listed with
  `tools: false` and cannot be the assistant's model (pull one that has the `tools` capability, for example `llama3.1`, `qwen3` or `gpt-oss`).
- Embedding models (no `completion` capability) are left out. A model whose `show` cannot be read is still listed, with conservative capabilities.
- There is no price: running Ollama on your own machine costs nothing the plugin can see, so usage is counted in tokens only.
- Structured output (`format` with a JSON schema) is reported for every model except the cloud ones, which do not take it.

### The context size

Ollama applies a default context length of its own (4096 tokens, or 32k and 256k by the VRAM of the machine, per the documentation), which a client cannot
read. So the plugin never depends on it: every request carries `options.num_ctx` = the model's own context length (from `show`), **at most 32768** (8192 when
`show` says nothing). A quarter of it, at most 8192, is kept for the answer (`maxOutput`); the rest is the `contextWindow` the assistant fits the history in
(it summarises at 70% of it). Models with a very large context therefore use 32768 tokens of memory, not their maximum: a bigger window needs more VRAM, and
`ollama ps` shows what is allocated. A request asks for the same size on every turn, so the model is not reloaded between turns.

## What is sent

- Streaming with `stream: true`, `options.num_predict` = the answer limit, tools as function tools, a response schema as `format`.
- The system prompt as a `system` message; images in `images` (base64); text files as text. A PDF or another file type is refused (`files`).
- **Tool calls have no id in Ollama.** The plugin names the calls of a response `call_0`, `call_1`, ... in the order received, and sends the results back as
  `tool` messages with `tool_name`, in the order of the calls (Ollama pairs a result with its call by name and position), so two calls to the same tool are
  paired correctly. Tool calls arrive whole; they are passed on after the last line.
- Thinking: for a model that reports `thinking`, an effort sets `think` (the level of that name when the model's levels have it, else `true`); no effort leaves
  the model's default. The streamed `thinking` is shown as reasoning and goes back with the model's next request (`message.thinking`).
- Usage: `prompt_eval_count` (minus `prompt_eval_cached_count`, which is reported as the cache read) and `eval_count`; a server that sends none gives zeros.

Errors map to the contract: `401`, `402` and `403` are `auth`; `429` is `rate_limited` (with `Retry-After`); `503` (the request queue is full) is
`overloaded`; `404` (the model is not pulled), `400` and other `4xx` are `bad_request`, a prompt that does not fit (`413`, or the wording of the error) is
`context_too_long`; `5xx`, a lost connection and an `error` line in the stream are `unavailable`. A stream that ends without its final `done` line ends the
turn with the reason `error`.
