#!/usr/bin/env node
// Prints every identifier the package entries export, one per line (`<entry>\t<name>`), sorted.
//   node scripts/rename-qd/export-identifiers.mjs > scripts/rename-qd/identifiers-3.1.0.txt
// Entries: the server (src/index.ts), the abstractions and every plugin's index.ts. Names come from the TypeScript checker
// (so `export *` is followed); packages resolve to their sources.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(path.join(process.cwd(), 'package.json'));
const ts = require('typescript');
const root = process.cwd();

const entries = ['src/index.ts', 'packages/abstractions/src/index.ts'];
for (const d of fs.readdirSync(path.join(root, 'plugins')).sort()) {
    const f = `plugins/${d}/index.ts`;
    if (fs.existsSync(path.join(root, f))) entries.push(f);
}

const cfgPath = path.join(root, 'tsconfig.json');
const cfg = ts.readConfigFile(cfgPath, ts.sys.readFile);
const parsed = ts.parseJsonConfigFileContent(cfg.config, ts.sys, root);
const paths = { ...(parsed.options.paths ?? {}) };
for (const key of Object.keys(paths)) {
    if (/abstractions$/.test(key)) paths[key] = ['./packages/abstractions/src/index.ts'];
}
const options = { ...parsed.options, paths, baseUrl: root, noEmit: true, skipLibCheck: true };
const program = ts.createProgram(entries.map((e) => path.join(root, e)), options);
const checker = program.getTypeChecker();

const lines = [];
for (const entry of entries) {
    const sf = program.getSourceFile(path.join(root, entry));
    const sym = sf && checker.getSymbolAtLocation(sf);
    if (!sym) continue;
    for (const e of checker.getExportsOfModule(sym)) lines.push(`${entry}\t${e.getName()}`);
}
process.stdout.write([...new Set(lines)].sort().join('\n') + '\n');
