/** The one reader of a Redis command line, shared by the Redis provider and the data explorer policy. */

/** The character a `\xHH` run stands for: the bytes read as UTF-8 when they are valid, else one character per byte. */
function bytesText(bytes: number[]): string {
    try {
        return new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(bytes));
    } catch {
        return String.fromCharCode(...bytes);
    }
}

/**
 * The words of a Redis command, split with redis-cli's quoting rules (the provider and the policy both read a command with this
 * one function). Blanks separate words; a quote groups and its text is joined with what touches it. In double quotes a backslash
 * escapes: `\"`, `\\`, `\n`, `\r`, `\t`, `\b`, `\a` and `\xHH` (a byte, two hex digits; a run of them is read as UTF-8), and any other
 * backslash pair is the character after it. In single quotes everything is literal except `\'` (a quote) and `\\` (a backslash).
 * Outside quotes a backslash is literal. An unterminated quote runs to the end of the text, and an empty word (`""`) is left out, as before.
 */
export function redisWords(query: string): string[] {
    const words: string[] = [];
    const text = query.trim();
    let word = '';
    let quote: string | undefined;
    let bytes: number[] = [];
    const flush = (): void => {
        if (bytes.length) {
            word += bytesText(bytes);
            bytes = [];
        }
    };
    for (let i = 0; i < text.length; i++) {
        const c = text[i];
        if (quote) {
            if (c === quote) {
                flush();
                quote = undefined;
            } else if (c === '\\' && i + 1 < text.length) {
                const next = text[i + 1];
                if (quote === "'") {
                    if (next === "'" || next === '\\') {
                        word += next;
                        i++;
                    } else word += c;
                } else if (next === 'x' && /^[0-9a-fA-F]{2}/.test(text.slice(i + 2, i + 4))) {
                    bytes.push(parseInt(text.slice(i + 2, i + 4), 16));
                    i += 3;
                } else {
                    flush();
                    i++;
                    word += next === 'n' ? '\n' : next === 'r' ? '\r' : next === 't' ? '\t' : next === 'b' ? '\b' : next === 'a' ? '\x07' : next;
                }
            } else {
                flush();
                word += c;
            }
        } else if (c === '"' || c === "'") {
            quote = c;
        } else if (/\s/.test(c)) {
            if (word) words.push(word);
            word = '';
        } else {
            word += c;
        }
    }
    flush();
    if (word) words.push(word);
    return words;
}
