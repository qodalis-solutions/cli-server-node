/**
 * Turns the XML plan SQL Server answers under `SET SHOWPLAN_XML ON` into a plan tree. Only the `RelOp` elements
 * (the operators) matter, so a small tolerant scanner reads the tags instead of a full XML parser: the operators nest
 * in the XML as they nest in the plan, and the operator's own `Object` element names the table or index it reads.
 */
import type { DataExplorerPlanNode, DataExplorerProperty } from '@qodalis/cli-server-abstractions';

const TAG = /<(\/?)([A-Za-z_][\w:.-]*)((?:[^>"']|"[^"]*"|'[^']*')*?)(\/?)>/g;
const ATTRIBUTE = /([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;

const ENTITIES: Record<string, string> = { '&lt;': '<', '&gt;': '>', '&amp;': '&', '&quot;': '"', '&apos;': "'" };

function decode(value: string): string {
    return value.replace(/&(?:lt|gt|amp|quot|apos);/g, (entity) => ENTITIES[entity]);
}

function attributesOf(text: string): Record<string, string> {
    const attributes: Record<string, string> = {};
    for (const match of text.matchAll(ATTRIBUTE)) attributes[match[1]] = decode(match[2] ?? match[3] ?? '');
    return attributes;
}

function numberOf(value: string | undefined): number | undefined {
    if (value === undefined) return undefined;
    const n = Number(value);
    return Number.isFinite(n) ? n : undefined;
}

/** An object name from the plan (`[dbo]`, `[Orders]`) without its brackets. */
function unbracket(name: string | undefined): string | undefined {
    return name === undefined ? undefined : name.replace(/^\[|\]$/g, '');
}

/** The attributes of a `RelOp` that become properties. */
const PROPERTY_ATTRIBUTES = ['EstimateIO', 'EstimateCPU', 'AvgRowSize', 'TableCardinality', 'Parallel', 'EstimatedExecutionMode'];

function nodeOf(attributes: Record<string, string>): DataExplorerPlanNode {
    const physical = attributes['PhysicalOp'] ?? 'Operator';
    const logical = attributes['LogicalOp'];
    const node: DataExplorerPlanNode = { label: logical && logical !== physical ? `${physical} (${logical})` : physical, children: [] };
    const cost = numberOf(attributes['EstimatedTotalSubtreeCost']);
    const rows = numberOf(attributes['EstimateRows']);
    if (cost !== undefined) node.cost = cost;
    if (rows !== undefined) node.rows = rows;
    const properties: DataExplorerProperty[] = [];
    for (const key of PROPERTY_ATTRIBUTES) {
        if (attributes[key] !== undefined) properties.push({ name: key, value: attributes[key] });
    }
    if (properties.length > 0) node.properties = properties;
    return node;
}

/** The detail an `Object` element gives its operator: `schema.table (index)`. */
function objectDetail(attributes: Record<string, string>): string | undefined {
    const table = unbracket(attributes['Table']);
    if (!table) return undefined;
    const schema = unbracket(attributes['Schema']);
    const index = unbracket(attributes['Index']);
    return `${schema ? `${schema}.` : ''}${table}${index ? ` (${index})` : ''}`;
}

/**
 * The operators of a showplan XML as a tree: one root when the plan has one top operator, else a `Query plan` node
 * holding each top operator. Undefined when the text holds no `RelOp` (the provider then answers the XML as text).
 */
export function planTreeOf(xml: string): DataExplorerPlanNode | undefined {
    const roots: DataExplorerPlanNode[] = [];
    const stack: DataExplorerPlanNode[] = [];
    // The element names open at each point, so a closing `RelOp` pops the stack and nothing else does
    const open: (DataExplorerPlanNode | null)[] = [];
    for (const match of xml.matchAll(TAG)) {
        const [, closing, name, rest, selfClosing] = match;
        if (closing) {
            const node = open.pop();
            if (node) stack.pop();
            continue;
        }
        if (name === 'RelOp') {
            const node = nodeOf(attributesOf(rest));
            const parent = stack[stack.length - 1];
            if (parent) parent.children.push(node);
            else roots.push(node);
            if (!selfClosing) {
                stack.push(node);
                open.push(node);
            }
            continue;
        }
        if (name === 'Object' && stack.length > 0) {
            const current = stack[stack.length - 1];
            if (current.detail === undefined) current.detail = objectDetail(attributesOf(rest));
        }
        if (!selfClosing) open.push(null);
    }
    if (roots.length === 0) return undefined;
    return roots.length === 1 ? roots[0] : { label: 'Query plan', children: roots };
}
