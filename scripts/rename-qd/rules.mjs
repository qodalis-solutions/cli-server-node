// The rename rules of the Qodalis server 3.1.0 (qcli -> qd, cli-server -> server), spec 2026-12-29-qd-rename-design.md.
// One rule set used by the codemod and by check-identifiers, so both agree on what a name becomes.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

/** Identifiers of the command model that keep `Cli` (spec, "The command model keeps `Cli`"): any name with one of these words ... */
export const KEEP_WORDS = ['Command', 'Processor', 'Output', 'Prompt'];
export const KEEP_WORDS_CONST = ['COMMAND', 'PROCESSOR', 'OUTPUT', 'PROMPT'];
/** ... and these exact names (the module, the response builder and structured response of a command). */
export const KEEP_EXACT = new Set(['CliModule', 'ICliModule', 'CliResponseBuilder', 'ICliResponseBuilder', 'CliStructuredResponse', 'CliServerResponse', 'cliModule']);

/** True when an identifier keeps its `Cli` (the command model). */
export function isKept(token) {
    if (KEEP_EXACT.has(token)) return true;
    return KEEP_WORDS.some((w) => token.includes(w)) || KEEP_WORDS_CONST.some((w) => token.includes(w));
}

/** Names that would collide with another exported name after the rule (`CliCaller` of the abstractions is `QdCaller`). */
export const OVERRIDES = new Map([
    ['QcliCaller', 'QdUserCaller'],
    ['toQcliCaller', 'toQdUserCaller'],
]);

const PASCAL_PART = /Cli(?![a-z])/g;
const CAMEL_START = /^cli(?=[A-Z0-9])/;
const CONST_PART = /(^|_)CLI(?=_|$)/g;

/** The new name of an identifier token (unchanged when it has no `Cli` word part or keeps it). */
export function mapIdentifier(token) {
    if (OVERRIDES.has(token)) return OVERRIDES.get(token);
    if (!/Cli|^cli|CLI_|_CLI/.test(token)) return token;
    if (isKept(token)) return token;
    let out = token;
    if (CAMEL_START.test(out)) out = out.replace(CAMEL_START, 'qd');
    out = out.replace(PASCAL_PART, 'Qd');
    if (out.includes('_') && /^[A-Z0-9_]+$/.test(out)) out = out.replace(CONST_PART, '$1QD');
    return out;
}

/** True if the token has a `Cli` word part (so the rule applies to it, kept or not). */
export function hasCliPart(token) {
    if (token === 'Cli' || token === 'cli' || token === 'ICli') return false;
    if (OVERRIDES.has(token)) return true;
    return /Cli(?![a-z])|^cli(?=[A-Z0-9])/.test(token) || (token.includes('_') && /^[A-Z0-9_]+$/.test(token) && /(^|_)CLI(_|$)/.test(token));
}

/** Kebab file stems: `cli-event-bus` -> `qd-event-bus`; `create-cli-server` -> `create-qd-server`. */
export function kebabToPascal(stem) {
    return stem.split('-').map((p) => p.charAt(0).toUpperCase() + p.slice(1)).join('');
}
export function mapStem(stem) {
    if (stem === 'create-cli-server') return 'create-qd-server';
    if (!stem.startsWith('cli-')) return stem;
    const pascal = kebabToPascal(stem);
    if (isKept(pascal)) return stem;
    return 'qd-' + stem.slice(4);
}

/** Literal package and platform names, longest first. */
export const NAME_RULES = [
    [/@qodalis\/cli-server-node/g, '@qodalis/server-node'],
    [/@qodalis\/cli-server-abstractions/g, '@qodalis/server-abstractions'],
    [/@qodalis\/cli-server-plugin-/g, '@qodalis/server-plugin-'],
    [/@qodalis\/cli-server-portal/g, '@qodalis/server-portal'],
    [/qodalis-cli-server-plugin-/g, 'qodalis-server-plugin-'],
    [/qodalis-cli-server-abstractions/g, 'qodalis-server-abstractions'],
    [/qodalis-cli-server/g, 'qodalis-server'],
    [/qodalis_cli_server_abstractions/g, 'qodalis_server_abstractions'],
    [/qodalis_cli_server/g, 'qodalis_server'],
    [/qodalis_cli_/g, 'qodalis_server_'],
    [/qodalis_cli\b/g, 'qodalis_server'],
    [/Qodalis\.Cli\.Server/g, 'Qodalis.Server.Demo'],
    [/Qodalis\.Cli\b/g, 'Qodalis.Server'],
    [/(\.|\b)Cli\.Plugin\./g, '$1Server.Plugin.'],
    [/(?<![\w.-])cli-server-(node|python|dotnet)\b/g, 'server-$1'],
    [/cli-server-plugin-/g, 'server-plugin-'],
    [/cli-server-abstractions/g, 'server-abstractions'],
    [/"cli-server"/g, '"server"'],
    [/Qodalis CLI [Ss]erver/g, 'Qodalis server'],
    [/qodalis\.cli-server\./g, 'qodalis.server.'],
];

/** The variables and strings: `qcli` in every case form. */
export const QCLI_RULES = [
    [/QCLI/g, 'QD'],
    [/Qcli/g, 'Qd'],
    [/qcli/g, 'qd'],
];

/** Kebab file stems that exist in the tree (set by the codemod before it moves files). */
export function makeStemRewriter(stems) {
    const set = new Set(stems);
    const re = /(?<![A-Za-z0-9_@-])((?:create-)?cli-[a-z0-9]+(?:-[a-z0-9]+)*)(?![A-Za-z0-9_-])/g;
    return (text) =>
        text.replace(re, (m, stem, offset) => {
            if (text.slice(Math.max(0, offset - 9), offset) === '@qodalis/') return m;
            const candidate = stem.startsWith('create-') ? stem : stem;
            if (set.has(candidate)) return mapStem(candidate);
            return m;
        });
}

const TOKEN = /[A-Za-z_$][A-Za-z0-9_$]*/g;

/** Rewrites every identifier token of a text. */
export function renameIdentifiers(text) {
    return text.replace(TOKEN, (t) => (hasCliPart(t) ? mapIdentifier(t) : t));
}

/** Frozen strings per file: `path<TAB>string` lines of frozen-strings.txt. */
export function loadFrozen() {
    const file = path.join(here, 'frozen-strings.txt');
    if (!fs.existsSync(file)) return [];
    return fs.readFileSync(file, 'utf8').split('\n').filter((l) => l && !l.startsWith('#')).map((l) => {
        const [p, ...rest] = l.split('\t');
        const text = rest.join('\t');
        return { path: p, match: p.startsWith('re:') ? new RegExp(p.slice(3)) : null, text: text.startsWith('rx:') ? new RegExp(text.slice(3), 'g') : text };
    });
}

/**
 * Applies every text rule to one file's content. `stemRewriter` rewrites kebab import paths; `frozen` lists strings of this
 * file that must keep their bytes.
 */
export function renameText(text, { frozen = [], stemRewriter } = {}) {
    let out = text;
    const holders = [];
    frozen.forEach((f, i) => {
        if (f instanceof RegExp) {
            out = out.replace(f, (m) => {
                const mark = `\u0000FROZENRX${holders.length}\u0000`;
                holders.push([mark, m]);
                return mark;
            });
            return;
        }
        const mark = `\u0000FROZEN${i}\u0000`;
        if (out.includes(f)) {
            out = out.split(f).join(mark);
            holders.push([mark, f]);
        }
    });
    for (const [re, to] of NAME_RULES) out = out.replace(re, to);
    if (stemRewriter) out = stemRewriter(out);
    out = renameIdentifiers(out);
    for (const [re, to] of QCLI_RULES) out = out.replace(re, to);
    for (const [mark, f] of holders) out = out.split(mark).join(f);
    return out;
}
