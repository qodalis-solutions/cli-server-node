/**
 * Turns the answer of MySQL's `EXPLAIN FORMAT=JSON` into a plan tree. MariaDB answers another shape; a shape this
 * reader does not know gives undefined, and the provider then shows the JSON as text.
 */
import type { DataExplorerPlanNode, DataExplorerProperty } from '@qodalis/cli-server-abstractions';

type Json = Record<string, unknown>;

/** Operations that wrap the rest of the block, with the label they get. */
const WRAPPERS: Record<string, string> = {
    ordering_operation: 'Order',
    grouping_operation: 'Group',
    duplicates_removal: 'Remove duplicates',
    buffer_result: 'Buffer result',
    windowing: 'Window',
};

function isJson(value: unknown): value is Json {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function numberOf(value: unknown): number | undefined {
    const n = typeof value === 'number' ? value : typeof value === 'string' ? Number.parseFloat(value) : Number.NaN;
    return Number.isFinite(n) ? n : undefined;
}

/** The scalar entries of an object (and the arrays of scalars, joined) as properties, minus the keys already shown. */
function propertiesOf(source: Json, skip: Set<string>): DataExplorerProperty[] {
    const properties: DataExplorerProperty[] = [];
    for (const [key, value] of Object.entries(source)) {
        if (skip.has(key) || value === null || value === undefined) continue;
        if (Array.isArray(value) && value.every((v) => typeof v !== 'object')) properties.push({ name: key, value: value.join(', ') });
        else if (typeof value !== 'object') properties.push({ name: key, value: String(value) });
    }
    return properties;
}

function withProperties(node: DataExplorerPlanNode, properties: DataExplorerProperty[]): DataExplorerPlanNode {
    if (properties.length > 0) node.properties = properties;
    return node;
}

/** The node of a `table` entry: the table, how it is read, its cost and rows. */
function tableNode(table: Json): DataExplorerPlanNode {
    const access = typeof table.access_type === 'string' ? table.access_type : undefined;
    const name = typeof table.table_name === 'string' ? table.table_name : 'table';
    let label = access ? `${access} on ${name}` : name;
    if (typeof table.key === 'string') label += ` using ${table.key}`;
    const cost = isJson(table.cost_info) ? numberOf(table.cost_info.prefix_cost) : undefined;
    const rows = numberOf(table.rows_examined_per_scan);
    const node: DataExplorerPlanNode = { label, children: [] };
    if (typeof table.attached_condition === 'string') node.detail = table.attached_condition;
    if (cost !== undefined) node.cost = cost;
    if (rows !== undefined) node.rows = rows;
    const skip = new Set(['table_name', 'access_type', 'key', 'attached_condition', 'rows_examined_per_scan']);
    withProperties(node, propertiesOf(table, skip));
    if (isJson(table.materialized_from_subquery) && isJson(table.materialized_from_subquery.query_block)) {
        node.children.push(blockNode(table.materialized_from_subquery.query_block, 'Materialized subquery'));
    }
    node.children.push(...subqueryNodes(table));
    return node;
}

/** Subqueries a block or table lists under `*_subqueries` keys. */
function subqueryNodes(source: Json): DataExplorerPlanNode[] {
    const nodes: DataExplorerPlanNode[] = [];
    for (const [key, value] of Object.entries(source)) {
        if (!key.endsWith('_subqueries') || !Array.isArray(value)) continue;
        for (const sub of value) {
            if (isJson(sub) && isJson(sub.query_block)) nodes.push(blockNode(sub.query_block, 'Subquery'));
        }
    }
    return nodes;
}

/** The nodes a block, or an operation inside one, holds. */
function childrenOf(container: Json): DataExplorerPlanNode[] {
    const nodes: DataExplorerPlanNode[] = [];
    if (Array.isArray(container.nested_loop)) {
        const loop: DataExplorerPlanNode = { label: 'Nested loop', children: [] };
        for (const item of container.nested_loop) {
            if (isJson(item)) loop.children.push(...childrenOf(item));
        }
        nodes.push(loop);
    }
    if (isJson(container.table)) nodes.push(tableNode(container.table));
    for (const [key, label] of Object.entries(WRAPPERS)) {
        const inner = container[key];
        if (!isJson(inner)) continue;
        const node: DataExplorerPlanNode = { label, children: childrenOf(inner) };
        withProperties(node, propertiesOf(inner, new Set()));
        nodes.push(node);
    }
    if (isJson(container.union_result)) {
        const union: DataExplorerPlanNode = { label: 'Union', children: [] };
        const specs = container.union_result.query_specifications;
        if (Array.isArray(specs)) {
            for (const spec of specs) {
                if (isJson(spec) && isJson(spec.query_block)) union.children.push(blockNode(spec.query_block, 'Query block'));
            }
        }
        withProperties(union, propertiesOf(container.union_result, new Set()));
        nodes.push(union);
    }
    nodes.push(...subqueryNodes(container));
    return nodes;
}

function blockNode(block: Json, fallbackLabel: string): DataExplorerPlanNode {
    const id = numberOf(block.select_id);
    const node: DataExplorerPlanNode = { label: id === undefined ? fallbackLabel : `${fallbackLabel} #${id}`, children: childrenOf(block) };
    if (typeof block.message === 'string') node.detail = block.message;
    const cost = isJson(block.cost_info) ? numberOf(block.cost_info.query_cost) : undefined;
    if (cost !== undefined) node.cost = cost;
    return node;
}

/** The tree of an `EXPLAIN FORMAT=JSON` answer (an object with `query_block`, or the same as text), or undefined. */
export function planTreeOf(answer: unknown): DataExplorerPlanNode | undefined {
    let value = answer;
    if (typeof value === 'string') {
        try {
            value = JSON.parse(value);
        } catch {
            return undefined;
        }
    }
    if (!isJson(value) || !isJson(value.query_block)) return undefined;
    const node = blockNode(value.query_block, 'Query block');
    return node.children.length > 0 || node.detail !== undefined ? node : undefined;
}
