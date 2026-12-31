/**
 * The capability table of the Ollama provider, used ONLY for a model whose `POST /api/show` lists no capabilities (an older server, or `show` unreadable):
 * `show` always wins. It is keyed by the whole family name (the part of the model name after the last `/` and before the `:`), and says what the model
 * families are documented to do. Sources, read on 2026-12-30: ollama.com/search?c=tools, ?c=vision and ?c=thinking (the library's capability filters),
 * and the Ollama documentation (docs/capabilities/tool-calling.mdx, thinking.mdx, vision.mdx; docs/api.md) for the families its examples name
 * (llama3.1, llama3.2, llama3.3, qwen3, gpt-oss, gemma4). A model in no row is conservative: `tools` false.
 */

export interface TableCapabilities {
    tools: boolean;
    images: boolean;
    reasoning: boolean;
}

const T = { tools: true, images: false, reasoning: false };
const TR = { tools: true, images: false, reasoning: true };
const TIR = { tools: true, images: true, reasoning: true };
const I = { tools: false, images: true, reasoning: false };

const FAMILIES: Record<string, TableCapabilities> = {
    // named by the documentation's examples
    'llama3.1': T,
    'llama3.2': T,
    'llama3.3': T,
    qwen3: TR,
    'gpt-oss': TR,
    gemma4: TIR,
    // tools and thinking in the library filters, with vision where the vision filter lists them
    'bonsai-2': TIR,
    'deepseek-v4.1-flash': TIR,
    ergo: TR,
    'flint-1.1': TR,
    'glm-5.3': TR,
    'glm-5.3-flash': TIR,
    'glm-5.4': TIR,
    'inkling-2-mini': TIR,
    lfm3: TR,
    medgemma2: TIR,
    'mimo-v2.6': TIR,
    'mistral-5-flash': TR,
    'mistral-5-nano': TR,
    'muse-glimmer': TIR,
    'muse-glimmer-1.5': TIR,
    'nemotron-3.5-lightning': TR,
    'ornith-1.5': TIR,
    'qwen3.8': TIR,
    'qwen3.8-flash-next': TIR,
    qwen4: TIR,
    'ripple-preview': TR,
    // vision only
    molmo3: I,
    molmoweb2: I,
};

/** The family name of a model name: no namespace, no tag (`hf.co/someone/gpt-oss:20b` is `gpt-oss`). */
export function familyOf(modelName: string): string {
    const last = modelName.slice(modelName.lastIndexOf('/') + 1);
    const colon = last.indexOf(':');
    return (colon >= 0 ? last.slice(0, colon) : last).toLowerCase();
}

/** What the table says of a model, or undefined when its family is in no row. */
export function tableCapabilities(modelName: string): TableCapabilities | undefined {
    return FAMILIES[familyOf(modelName)];
}
