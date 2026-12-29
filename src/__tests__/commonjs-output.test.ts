/**
 * The package is published as CommonJS (tsconfig `"module": "commonjs"`), where `export const X` is emitted as `exports.X = …` and an
 * import as `require(…)`. A local named `exports` or `require` shadows the module's own: in 3.1.0 `const exports = new ActorRateLimit(…)`
 * inside `createSecretsRouter` made every `SECRETS_READ` an `undefined` permission, and the server died on the first signed-in request.
 * Vitest runs the TypeScript source as ESM, so no other test can see it: this one transpiles every source file the build compiles to
 * CommonJS and rejects such a declaration. (`module` is not restricted: named exports never emit `module.…`, only `export =` does.)
 */
import { describe, expect, it } from 'vitest';
import * as path from 'node:path';
import ts from 'typescript';

const root = path.resolve(__dirname, '..', '..');
const FORBIDDEN = new Set(['exports', 'require']);

/** The declarations named `exports` or `require` in the CommonJS output of a source text (`file:line name`). */
function shadowsIn(fileName: string, source: string): string[] {
    const out = ts.transpileModule(source, { fileName, compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
    const sf = ts.createSourceFile(fileName.replace(/\.tsx?$/, '.js'), out, ts.ScriptTarget.ES2022, true);
    const found: string[] = [];
    const visit = (node: ts.Node): void => {
        // TypeScript's own helpers (`__exportStar`, …) take a parameter named `exports`
        if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text.startsWith('__')) return;
        const named = (n: ts.Node | undefined): void => {
            if (n && ts.isIdentifier(n) && FORBIDDEN.has(n.text)) found.push(`${path.relative(root, fileName)}:${sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1} ${n.text}`);
        };
        const binding = (n: ts.BindingName): void => {
            if (ts.isIdentifier(n)) named(n);
            else n.elements.forEach((e) => ts.isBindingElement(e) && binding(e.name));
        };
        if (ts.isVariableDeclaration(node) || ts.isParameter(node) || ts.isBindingElement(node)) binding(node.name);
        else if (ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node) || ts.isFunctionExpression(node) || ts.isClassExpression(node)) named(node.name);
        ts.forEachChild(node, visit);
    };
    // The module-level `exports` of the output itself is a reference, never a declaration, so any hit is a shadow
    visit(sf);
    return found;
}

describe('the CommonJS build', () => {
    it('detects a local that shadows `exports` (the 3.1.0 bug)', () => {
        const src = `export const A = 'a';\nexport function f() {\n    const exports = new Map();\n    return [A, exports];\n}\nexport const g = (require: number) => require;`;
        const found = shadowsIn(path.join(root, 'src', 'x.ts'), src);
        expect(found.map((f) => f.split(' ')[1])).toEqual(['exports', 'require']);
    });

    it('no source file the build compiles declares a variable, parameter, function or class named `exports` or `require`', () => {
        const cfg = ts.readConfigFile(path.join(root, 'tsconfig.json'), ts.sys.readFile);
        const parsed = ts.parseJsonConfigFileContent(cfg.config, ts.sys, root);
        const files = parsed.fileNames.filter((f) => !f.endsWith('.d.ts') && !f.includes('/node_modules/'));
        expect(files.length).toBeGreaterThan(100);
        const shadows = files.flatMap((f) => shadowsIn(f, ts.sys.readFile(f) ?? ''));
        expect(shadows, 'a local named exports/require shadows the CommonJS module binding in the published build; rename it').toEqual([]);
    }, 120_000);
});
