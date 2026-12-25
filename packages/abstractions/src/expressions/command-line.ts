import { quoteShellWord } from '../shell-words';

/** Stands for one rendered expression in the skeleton of a command line. */
export const COMMAND_MARK = '\u0001';

export const COMMAND_FLAG_MESSAGE = 'a value cannot be a flag: write the flag in the line itself, and give the value as its own word';

/** Index of the quote closing the one at `start`, or -1 (in double quotes `\"` and `\\` are escapes): the rule of `splitShellWords`. */
function closing(text: string, start: number): number {
    const quote = text[start];
    for (let i = start + 1; i < text.length; i++) {
        if (quote === '"' && text[i] === '\\' && (text[i + 1] === '"' || text[i + 1] === '\\')) i++;
        else if (text[i] === quote) return i;
    }
    return -1;
}

interface Word {
    /** The skeleton text of the word as written (quotes included). */
    raw: string;
    /** The word after unquoting, with `COMMAND_MARK` where a value goes. */
    text: string;
}

/** The words of a skeleton, split as `splitShellWords` does, each with its raw text and its unquoted text (marks kept). */
function wordsOf(skeleton: string): Word[] {
    const words: Word[] = [];
    let current = '';
    let start = -1;
    for (let i = 0; i < skeleton.length; i++) {
        const ch = skeleton[i];
        if (ch === '\\' && i + 1 < skeleton.length) {
            if (start < 0) start = i;
            current += skeleton[++i];
            continue;
        }
        const end = ch === '"' || ch === "'" ? closing(skeleton, i) : -1;
        if (end !== -1) {
            if (start < 0) start = i;
            const inner = skeleton.slice(i + 1, end);
            current += ch === '"' ? inner.replace(/\\(["\\])/g, '$1') : inner;
            i = end;
        } else if (/\s/.test(ch)) {
            if (start >= 0) words.push({ raw: skeleton.slice(start, i), text: current });
            current = '';
            start = -1;
        } else {
            if (start < 0) start = i;
            current += ch;
        }
    }
    if (start >= 0) words.push({ raw: skeleton.slice(start), text: current });
    return words;
}

const NUMBER = /^-?\d+(\.\d+)?$/;

/**
 * Builds the command line of a template (contract section 22.3): the line is split into words first and each rendered value is put
 * inside its word, so a value never adds a word or a flag. `skeleton` is the line with {@link COMMAND_MARK} where an expression
 * stood, `values` their rendered texts in order. A word that is one expression alone and renders to text starting with `-` that is not
 * a number is a flag the value would add: `flag` is set (the step fails). A word that is one expression alone and renders to nothing
 * is left out. Words with values are quoted so that the executor reads each back as one word; words without keep their text.
 */
export function assembleCommandLine(skeleton: string, values: readonly string[]): { line: string; flag?: boolean } {
    let next = 0;
    const out: string[] = [];
    for (const word of wordsOf(skeleton)) {
        const marks = word.text.split(COMMAND_MARK).length - 1;
        if (marks === 0) {
            out.push(word.raw);
            continue;
        }
        const parts = word.text.split(COMMAND_MARK);
        let text = parts[0];
        const given: string[] = [];
        for (let i = 1; i < parts.length; i++) {
            const value = values[next++] ?? '';
            given.push(value);
            text += value + parts[i];
        }
        const sole = marks === 1 && parts.every((p) => p === '');
        if (sole && given[0] === '') continue;
        if (sole && given[0].startsWith('-') && !NUMBER.test(given[0])) return { line: '', flag: true };
        out.push(quoteShellWord(text) || '""');
    }
    return { line: out.join(' ') };
}
