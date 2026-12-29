#!/usr/bin/env node
// Fails when a retired product name is left in the repository: `qcli`, `cli-server`, `Qodalis.Cli`, `qodalis_cli`
// (case-insensitive), outside the places scripts/check-names.allow lists (each with the reason it stays).
//   node scripts/check-names.mjs
// Allow-list lines: `<path glob>` (the whole file) or `<path glob> :: <regex>` (only the lines the regex matches), `#` comments.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PATTERN = /qcli|cli-server|qodalis\.cli|qodalis_cli/i;

const globToRegex = (glob) =>
    new RegExp(
        '^' +
            glob
                .replace(/[.+^${}()|[\]\\]/g, '\\$&')
                .replace(/\*\*\//g, '\u0001')
                .replace(/\*\*/g, '\u0002')
                .replace(/\*/g, '[^/]*')
                .replace(/\u0001/g, '(?:.*/)?')
                .replace(/\u0002/g, '.*') +
            '$',
    );

const allow = fs
    .readFileSync(path.join(root, 'scripts', 'check-names.allow'), 'utf8')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'))
    .map((l) => {
        const [file, rx] = l.split(/\s+::\s+/);
        return { file: globToRegex(file.trim()), line: rx ? new RegExp(rx) : null, text: l };
    });
const used = new Set();

const files = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: root, maxBuffer: 1 << 28 })
    .toString('utf8')
    .split('\0')
    .filter(Boolean)
    .filter((f) => !f.endsWith('package-lock.json'));

const problems = [];
for (const file of files) {
    const abs = path.join(root, file);
    if (!fs.existsSync(abs) || fs.statSync(abs).isDirectory()) continue;
    let text;
    try {
        const buf = fs.readFileSync(abs);
        if (buf.includes(0)) continue;
        text = buf.toString('utf8');
    } catch {
        continue;
    }
    if (PATTERN.test(file)) {
        const rule = allow.find((a) => !a.line && a.file.test(file));
        if (rule) used.add(rule.text);
        else problems.push(`${file}: the path carries an old name`);
    }
    if (!PATTERN.test(text)) continue;
    const lines = text.split('\n');
    for (let i = 0; i < lines.length; i++) {
        if (!PATTERN.test(lines[i])) continue;
        const rule = allow.find((a) => a.file.test(file) && (!a.line || a.line.test(lines[i])));
        if (rule) used.add(rule.text);
        else problems.push(`${file}:${i + 1}: ${lines[i].trim().slice(0, 140)}`);
    }
}
const unused = allow.filter((a) => !used.has(a.text));
if (problems.length) {
    console.error(`${problems.length} old name(s) outside scripts/check-names.allow:\n${problems.slice(0, 100).join('\n')}${problems.length > 100 ? '\n...' : ''}`);
    process.exit(1);
}
if (unused.length) console.warn(`unused allow-list entries (remove them): \n${unused.map((a) => a.text).join('\n')}`);
console.log(`ok: no old name outside the ${allow.length} allowed place(s)`);
