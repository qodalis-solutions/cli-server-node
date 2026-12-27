/** Turns the answer of PostgreSQL's `EXPLAIN (FORMAT JSON)` into a plan tree. */
import type { DataExplorerPlanNode, DataExplorerProperty } from '@qodalis/cli-server-abstractions';

/** Keys the label, cost, rows or children already say; every other scalar key becomes a property. */
const SHOWN_KEYS = new Set(['Node Type', 'Relation Name', 'Index Name', 'Alias', 'Total Cost', 'Plan Rows', 'Plans']);

/** The conditions a node can carry, shown as its detail in this order. */
const CONDITION_KEYS = ['Index Cond', 'Recheck Cond', 'Hash Cond', 'Merge Cond', 'Join Filter', 'Filter', 'Sort Key', 'Group Key'];
const DETAIL_KEYS = new Set(CONDITION_KEYS);

function text(value: unknown): string {
    return Array.isArray(value) ? value.join(', ') : String(value);
}

function nodeOf(plan: Record<string, unknown>): DataExplorerPlanNode {
    let label = String(plan['Node Type'] ?? 'Plan');
    if (typeof plan['Index Name'] === 'string') label += ` using ${plan['Index Name']}`;
    if (typeof plan['Relation Name'] === 'string') label += ` on ${plan['Relation Name']}`;
    const detail = CONDITION_KEYS.filter((key) => plan[key] !== undefined)
        .map((key) => `${key}: ${text(plan[key])}`)
        .join('; ');
    const properties: DataExplorerProperty[] = [];
    for (const [key, value] of Object.entries(plan)) {
        if (SHOWN_KEYS.has(key) || DETAIL_KEYS.has(key) || value === null || typeof value === 'object') continue;
        properties.push({ name: key, value: String(value) });
    }
    const node: DataExplorerPlanNode = { label, children: [] };
    if (detail) node.detail = detail;
    if (typeof plan['Total Cost'] === 'number') node.cost = plan['Total Cost'];
    if (typeof plan['Plan Rows'] === 'number') node.rows = plan['Plan Rows'];
    if (properties.length > 0) node.properties = properties;
    const children = plan['Plans'];
    if (Array.isArray(children)) {
        node.children = children.filter((c): c is Record<string, unknown> => typeof c === 'object' && c !== null).map(nodeOf);
    }
    return node;
}

/**
 * The tree of an `EXPLAIN (FORMAT JSON)` answer (an array with one object holding `Plan`, as the driver parses the
 * `json` column, or the same as text), or undefined when the answer has another shape.
 */
export function planTreeOf(answer: unknown): DataExplorerPlanNode | undefined {
    let value = answer;
    if (typeof value === 'string') {
        try {
            value = JSON.parse(value);
        } catch {
            return undefined;
        }
    }
    const first = Array.isArray(value) ? value[0] : value;
    const plan = first && typeof first === 'object' ? (first as Record<string, unknown>)['Plan'] : undefined;
    return plan && typeof plan === 'object' ? nodeOf(plan as Record<string, unknown>) : undefined;
}
