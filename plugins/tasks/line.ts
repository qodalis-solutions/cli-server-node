import { splitShellWords } from '@qodalis/cli-server-abstractions';

/**
 * The words of a `todo` command line, read the way the commands mean them. The server's own parser stores one value per flag and takes the
 * word after `-l` for it, so `edit RB-1 "New title" -l +ui -bug` would lose `-bug` and, with two values, leave `+x` in the positionals. The
 * commands read the line itself with this: shell words, flags by name or short form, a flag that holds a list (`-l`, `-a`) and signs.
 */
export interface LineSpec {
    /** Flags that take one value, by long name. */
    values: readonly string[];
    /** Flags that hold a list: `-l bug -l ui`, `-l bug,ui`, `-l +ui -bug`. */
    lists: readonly string[];
    /** Flags without a value. */
    bools: readonly string[];
    /** Short forms: `{ l: 'label' }`. */
    short: Readonly<Record<string, string>>;
}

export interface ParsedLine {
    positionals: string[];
    values: Record<string, string>;
    lists: Record<string, string[]>;
    bools: Set<string>;
    /** Flags the line had that the command does not know. */
    unknown: string[];
}

/** A signed list value: `+ui` adds, `-bug` removes, `ui` adds. */
export interface Signed {
    add: string[];
    remove: string[];
}

const LONG = /^--([A-Za-z][\w-]*)(?:=([\s\S]*))?$/;
const SHORT = /^-([A-Za-z])$/;
/** A word that is a signed list value (`+ui`, `-bug`, `-@ann`), as opposed to a flag. */
const SIGNED = /^[+-][^\s-]/;

/**
 * The words after the sub-command in the raw line: the first word that is the sub-command (or one of its names) after the command word.
 * Without a raw line (a caller that sent only `args`) there are none.
 */
export function wordsAfter(rawCommand: string | undefined, names: readonly string[]): string[] {
    const words = splitShellWords(rawCommand ?? '');
    const at = words.findIndex((w, i) => i > 0 && names.some((n) => n.toLowerCase() === w.toLowerCase()));
    return at < 0 ? [] : words.slice(at + 1);
}

export function parseLine(words: readonly string[], spec: LineSpec): ParsedLine {
    const out: ParsedLine = { positionals: [], values: {}, lists: {}, bools: new Set(), unknown: [] };
    const isShortFlag = (w: string): boolean => {
        const m = SHORT.exec(w);
        return !!m && m[1] in spec.short;
    };
    const stops = (w: string): boolean => w === '--' || LONG.test(w) || isShortFlag(w);
    const flagOf = (word: string): { name: string; inline?: string } | undefined => {
        const l = LONG.exec(word);
        if (l) return { name: l[1].toLowerCase(), inline: l[2] };
        const s = SHORT.exec(word);
        return s && s[1] in spec.short ? { name: spec.short[s[1]] } : undefined;
    };
    for (let i = 0; i < words.length; i++) {
        const word = words[i];
        if (word === '--') {
            out.positionals.push(...words.slice(i + 1));
            break;
        }
        const flag = flagOf(word);
        if (!flag) {
            // A word, or a short flag that is not ours (`-x`: a title may start with a dash)
            out.positionals.push(word);
            continue;
        }
        const { name, inline } = flag;
        if (spec.bools.includes(name)) {
            out.bools.add(name);
        } else if (spec.lists.includes(name)) {
            const list = (out.lists[name] ??= []);
            if (inline !== undefined) {
                list.push(inline);
            } else if (i + 1 < words.length && !stops(words[i + 1])) {
                list.push(words[++i]);
                // More values only when they are signed: `-l +ui -bug`
                while (i + 1 < words.length && SIGNED.test(words[i + 1]) && !stops(words[i + 1])) list.push(words[++i]);
            }
        } else if (spec.values.includes(name)) {
            if (inline !== undefined) out.values[name] = inline;
            else if (i + 1 < words.length && !stops(words[i + 1])) out.values[name] = words[++i];
            else out.values[name] = '';
        } else {
            // `--name=value` is reported by its name
            out.unknown.push(`--${name}`);
        }
    }
    return out;
}

/** The values of a list flag split at commas and cleaned. */
export function splitList(list: readonly string[] | undefined): string[] {
    return (list ?? []).flatMap((v) => v.split(',')).map((v) => v.trim()).filter(Boolean);
}

/** Splits signed values into what to add and what to remove: `['+ui', '-bug', 'x']` -> add `ui`, `x`; remove `bug`. `@` of a person is dropped. */
export function signed(list: readonly string[] | undefined, person = false): Signed {
    const out: Signed = { add: [], remove: [] };
    for (const raw of splitList(list)) {
        const sign = raw[0] === '-' ? '-' : '+';
        let name = raw[0] === '+' || raw[0] === '-' ? raw.slice(1) : raw;
        if (person) name = name.replace(/^@/, '');
        if (!name) continue;
        (sign === '-' ? out.remove : out.add).push(name);
    }
    return out;
}
