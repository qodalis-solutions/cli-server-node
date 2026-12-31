/** Walks over parsed documents (pages, parts): structure, never the text of their JSON. */

/** Calls `visit` for every block in documents (any depth: the `blocks` and `children` lists of the trees); a text that merely contains `"type":"x"` is not a block. */
export function forEachBlock(documents: unknown, visit: (block: { type: string }) => void): void {
    const walk = (node: unknown, depth: number): void => {
        if (depth > 200 || node === null || typeof node !== 'object') return;
        if (Array.isArray(node)) {
            for (const item of node) walk(item, depth + 1);
            return;
        }
        for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
            if ((key === 'blocks' || key === 'children') && Array.isArray(value)) {
                for (const block of value) if (block && typeof block === 'object' && typeof (block as { type?: unknown }).type === 'string') visit(block as { type: string });
            }
            walk(value, depth + 1);
        }
    };
    walk(documents, 0);
}

/** The types of the blocks in documents. */
export function blockTypesOf(documents: unknown): Set<string> {
    const out = new Set<string>();
    forEachBlock(documents, (b) => out.add(b.type));
    return out;
}

/** Whether a value of the document tree (a parsed document, never its text) satisfies `test`: a structural walk, so text that looks like JSON never matches. */
export function treeHas(node: unknown, test: (object: Record<string, unknown>) => boolean, depth = 0): boolean {
    if (depth > 200 || node === null || typeof node !== 'object') return false;
    if (Array.isArray(node)) return node.some((x) => treeHas(x, test, depth + 1));
    const o = node as Record<string, unknown>;
    return test(o) || Object.values(o).some((x) => treeHas(x, test, depth + 1));
}

/** A binding to the text `name` (`{ bind: { text: name } }`) anywhere in the tree. */
export const hasTextBinding = (node: unknown, name: string): boolean => treeHas(node, (o) => !!o.bind && typeof o.bind === 'object' && (o.bind as { text?: unknown }).text === name);
