#!/usr/bin/env node
// Maps every exported name of 3.0.0 through the rename rules and compares with the exports of 3.1.0:
//   node scripts/rename-qd/check-identifiers.mjs      (exit 0 = no name lost, none unmapped, none renamed inside a longer word)
// Names removed on purpose (the dashboard aliases) are in removed-identifiers.txt, names added on purpose in added-identifiers.txt.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { OVERRIDES, hasCliPart, mapIdentifier } from './rules.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const read = (f) => (fs.existsSync(path.join(here, f)) ? fs.readFileSync(path.join(here, f), 'utf8').split('\n').filter((l) => l && !l.startsWith('#')) : []);
const oldLines = read('identifiers-3.0.0.txt');
const newLines = new Set(read('identifiers-3.1.0.txt'));
const removed = new Set(read('removed-identifiers.txt'));
const added = new Set(read('added-identifiers.txt'));

const qcli = (t) => t.replace(/QCLI/g, 'QD').replace(/Qcli/g, 'Qd').replace(/qcli/g, 'qd');
const expectedName = (name) => qcli(hasCliPart(name) ? mapIdentifier(name) : name);

/** Independent check: the words of the two names differ only where the old word is a Cli/Qcli word. */
const words = (n) => n.match(/[A-Z]+(?![a-z])|[A-Z]?[a-z]+|[0-9]+|_|\$/g) ?? [n];
const SUB = new Map([['Cli', 'Qd'], ['Qcli', 'Qd'], ['cli', 'qd'], ['qcli', 'qd'], ['CLI', 'QD'], ['QCLI', 'QD']]);
function onlyWholeWords(a, b) {
    const wa = words(a);
    const wb = words(b);
    if (wa.length !== wb.length) return false;
    return wa.every((w, i) => w === wb[i] || (SUB.get(w) === wb[i]));
}

const errors = [];
const kept = new Set();
const expectedSet = new Set();
for (const line of oldLines) {
    const [entry, name] = line.split('\t');
    if (removed.has(`${entry}\t${name}`) || removed.has(name)) continue;
    const want = expectedName(name);
    const key = `${entry}\t${want}`;
    expectedSet.add(key);
    if (!newLines.has(key)) {
        errors.push(`missing: ${entry} ${name} -> ${want}`);
        continue;
    }
    if (want !== name && !OVERRIDES.has(name) && !onlyWholeWords(name, want)) errors.push(`renamed inside a longer word: ${name} -> ${want}`);
    if (want === name && /Cli(?![a-z])|^cli[A-Z]/.test(name)) kept.add(name);
}
for (const line of newLines) {
    const [entry, name] = line.split('\t');
    if (expectedSet.has(line) || added.has(line) || added.has(name)) continue;
    errors.push(`unmapped (not in 3.0.0 after the rules): ${entry} ${name}`);
}
if (errors.length) {
    console.error(errors.slice(0, 200).join('\n'));
    console.error(`${errors.length} problem(s)`);
    process.exit(1);
}
fs.writeFileSync(path.join(here, 'kept-identifiers.txt'), '# Names that keep Cli (the command model); sorted\n' + [...kept].sort().join('\n') + '\n');
console.log(`ok: ${oldLines.length - removed.size} names mapped, ${kept.size} kept with Cli (the command model)`);
