#!/usr/bin/env node
// The qcli -> qd rename of the Node server (spec 2026-12-29-qd-rename-design.md). Run once from the repository root:
//   node scripts/rename-qd/codemod.mjs [--dry]
// Order: collect file names -> rewrite content -> move files (git mv) -> package.json versions and ranges.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { loadFrozen, makeStemRewriter, mapStem, renameText } from './rules.mjs';

const dry = process.argv.includes('--dry');
const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 1 << 28 });
const files = git('ls-files', '-z').split('\0').filter(Boolean);

const SKIP_CONTENT = [
    /^CHANGELOG\.md$/,
    /^package-lock\.json$/,
    /^scripts\/rename-qd\//,
    /^fixtures\/upgrade\//,
    // the 3.0.0 stores, kept as they were written: upgrade fixtures (S2, S3)
    /^src\/__tests__\/fixtures\/(node|python|dotnet)-written\//,
    /^src\/__tests__\/fixtures\/users-postgres-v1\.sql$/,
    /^src\/__tests__\/fixtures\/settings-beta59\.json$/,
    /^LICENSE$/,
];
const BINARY = /\.(png|jpe?g|gif|ico|woff2?|ttf|zip|gz|pdf|xlsx|db|sqlite3?|bin|wasm)$/i;

const frozenAll = loadFrozen();
const stems = files.filter((f) => /(^|\/)((create-)?cli-[^/]*|create-cli-server)\.[a-z.]+$/.test(f)).map((f) => path.basename(f).replace(/\.(test\.)?[a-z]+$/, '').replace(/\.test$/, ''));
const stemRewriter = makeStemRewriter([...new Set(stems), 'create-cli-server']);

const changed = [];
for (const f of files) {
    if (SKIP_CONTENT.some((re) => re.test(f)) || BINARY.test(f)) continue;
    let text;
    try {
        text = fs.readFileSync(f, 'utf8');
    } catch {
        continue;
    }
    if (text.includes('\0')) continue;
    const frozen = frozenAll.filter((x) => x.path === '*' || x.path === f || (x.match && x.match.test(f))).map((x) => x.text);
    const out = renameText(text, { frozen, stemRewriter });
    if (out !== text) {
        changed.push(f);
        if (!dry) fs.writeFileSync(f, out);
    }
}
console.log(`content: ${changed.length} files rewritten`);

// moves
const moves = [];
for (const f of files) {
    const dir = path.dirname(f);
    const base = path.basename(f);
    const m = base.match(/^(.*?)((?:\.test)?\.[A-Za-z.]+)$/);
    if (!m) continue;
    const next = mapStem(m[1]) + m[2];
    if (next !== base) moves.push([f, path.join(dir, next)]);
}
for (const [from, to] of moves) {
    console.log(`mv ${from} -> ${to}`);
    if (!dry) git('mv', from, to);
}

// package.json: version and internal ranges
if (!dry) {
    for (const f of files.filter((x) => /(^|\/)package\.json$/.test(x))) {
        if (!fs.existsSync(f)) continue;
        let t = fs.readFileSync(f, 'utf8');
        const o = t;
        const data = JSON.parse(t);
        const published = typeof data.name === 'string' && /^@qodalis\/server-/.test(data.name);
        if (published) t = t.replace(/("version"\s*:\s*")3\.0\.0(")/, '$13.1.0$2');
        t = t.replace(/("@qodalis\/server-[a-z0-9-]+"\s*:\s*")(?!file:)[^"]+(")/g, '$1^3.1.0$2');
        if (t !== o) fs.writeFileSync(f, t);
    }
}
console.log(`moved: ${moves.length}`);
