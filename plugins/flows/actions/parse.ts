import * as yaml from 'yaml';
import { FlowsError } from '../errors';

const SNAKE: Record<string, string> = { continue_on_error: 'continueOnError', expect_status: 'expectStatus' };
const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

/**
 * The definition of an action written as YAML or JSON text (the terminal and MCP take text): the spec's YAML uses
 * `continue_on_error` and `expect_status` in `run`, the JSON of the API `continueOnError` and `expectStatus`; both are accepted.
 */
export function parseActionText(text: unknown): Record<string, unknown> {
    if (typeof text !== 'string' || !text.trim()) throw FlowsError.invalidField('definition', 'name the definition: YAML or JSON text');
    if (text.length > 256 * 1024) throw new FlowsError(413, 'too_large', 'the definition is at most 256 KB');
    let parsed: unknown;
    try {
        parsed = yaml.parse(text, { schema: 'core', maxAliasCount: 0 });
    } catch (err) {
        throw new FlowsError(400, 'invalid_yaml', `the definition is not valid YAML or JSON: ${err instanceof Error ? err.message.split('\n')[0] : String(err)}`);
    }
    if (!isObject(parsed)) throw FlowsError.invalidField('definition', 'the definition must be a map');
    if (isObject(parsed.run)) parsed.run = Object.fromEntries(Object.entries(parsed.run).map(([k, v]) => [SNAKE[k] ?? k, v]));
    return parsed;
}
