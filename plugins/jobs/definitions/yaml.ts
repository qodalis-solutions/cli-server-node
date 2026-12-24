/**
 * Job definitions as YAML (contract section 17, rules of section 8): the reader, the writer and their keys. The scalar
 * rules, positions, error shape and byte-exact writer are the shared core of the abstractions; this file knows the
 * document of a job (snake_case keys, the order below).
 */
import * as yamlLib from 'yaml';
import { isMap, isScalar, isSeq } from 'yaml';
import { YamlTreeReader, camelToSnake, snakeToCamel, writeYamlDocuments, type YamlOrdered, type YamlProblem } from '@qodalis/cli-server-abstractions';
import { JOB_DEFINITION_KEYS, canonicalizeJob, hasErrors, runKeys, validateJob, type JobDefinition, type JobIssue, type JobValidationContext } from './model';

export type JobYamlError = YamlProblem;
export const MAX_YAML_BYTES = 256 * 1024;

export interface JobYamlDocument {
    name: string;
    definition: JobDefinition;
    line: number;
    /** The warnings of validation (errors make the document unreadable). */
    issues: JobIssue[];
}

/** The keys of a document, in the order they are written. */
export const DOCUMENT_ORDER = ['name', 'title', 'description', 'enabled', 'schedule', 'timeZone', 'interval', 'onEvent', 'filter', 'permissions', 'params', 'run', 'retry', 'timeout', 'overlap', 'notifyOnFailure', 'group', 'tags'] as const;
const RUN_ORDER: Record<string, readonly string[]> = {
    command: ['type', 'commands', 'continueOnError'],
    http: ['type', 'method', 'url', 'headers', 'body', 'expectStatus'],
    flow: ['type', 'flow', 'input', 'wait'],
};
const RETRY_KEYS = ['times', 'delay', 'strategy'] as const;
/** Values below these keys of `run` are data: they keep their keys as written. */
const RAW_RUN_KEYS = new Set(['input', 'headers', 'with', 'body']);

type YNode = any;
type Pos = { line: number; column: number };

class Reader extends YamlTreeReader {
    constructor(private readonly context: JobValidationContext) {
        super(yamlLib);
    }

    read(source: string): JobYamlDocument[] {
        return this.readDocuments(source, MAX_YAML_BYTES, (contents) => this.readDocument(contents));
    }

    private positionOf(positions: Map<string, Pos>, field: string, fallback: Pos): Pos {
        for (let path = field; path; path = path.includes('.') ? path.slice(0, path.lastIndexOf('.')) : '') {
            const found = positions.get(path);
            if (found) return found;
        }
        return fallback;
    }

    private readDocument(root: YNode): JobYamlDocument | undefined {
        if (!isMap(root)) {
            this.error(this.at(root), 'invalid_type', 'a job is a map');
            return undefined;
        }
        const start = this.errors.length;
        const docStart = this.firstKey(root);
        const positions = new Map<string, Pos>();
        const definition: Record<string, unknown> = {};
        for (const entry of this.entries(root)) {
            const key = snakeToCamel(entry.key);
            if (!(JOB_DEFINITION_KEYS as readonly string[]).includes(key) || camelToSnake(key) !== entry.key) {
                this.error(this.at(entry.keyNode), 'unknown_key', `${entry.key} is not a key of a job`);
                continue;
            }
            positions.set(key, this.at(entry.value ?? entry.keyNode));
            if (key === 'run') definition.run = this.readRun(entry.value, positions);
            else if (key === 'retry') definition.retry = this.readRetry(entry.value, positions);
            else {
                const value = this.toJs(entry.value);
                if (value !== undefined) definition[key] = value;
            }
        }
        if (this.errors.length > start) return undefined;
        const canonical = canonicalizeJob(definition);
        const warnings: JobIssue[] = [];
        for (const issue of validateJob(canonical, this.context)) {
            if (issue.severity === 'error') this.error(this.positionOf(positions, issue.field, docStart), issue.code, issue.message, issue.field);
            else warnings.push(issue);
        }
        if (this.errors.length > start) return undefined;
        return { name: canonical.name, definition: canonical, line: docStart.line, issues: warnings };
    }

    private readRetry(node: YNode, positions: Map<string, Pos>): unknown {
        if (!isMap(node)) return this.toJs(node);
        const out: Record<string, unknown> = {};
        for (const entry of this.entries(node)) {
            if (!(RETRY_KEYS as readonly string[]).includes(entry.key)) {
                this.error(this.at(entry.keyNode), 'unknown_key', `${entry.key} is not a key of retry`);
                continue;
            }
            positions.set(`retry.${entry.key}`, this.at(entry.value ?? entry.keyNode));
            const value = this.toJs(entry.value);
            if (value !== undefined) out[entry.key] = value;
        }
        return out;
    }

    private readRun(node: YNode, positions: Map<string, Pos>): unknown {
        if (!isMap(node)) return this.toJs(node);
        const entries = this.entries(node);
        const typeEntry = entries.find((e) => e.key === 'type');
        const type = typeEntry && isScalar(typeEntry.value) ? String(typeEntry.value.value) : undefined;
        const allowed = type ? runKeys(type).map(camelToSnake) : undefined;
        const out: Record<string, unknown> = {};
        for (const entry of entries) {
            const key = snakeToCamel(entry.key);
            if (allowed && !allowed.includes(entry.key)) {
                this.error(this.at(entry.keyNode), 'unknown_key', `${entry.key} is not a setting of a ${type} job`);
                continue;
            }
            positions.set(`run.${key}`, this.at(entry.value ?? entry.keyNode));
            // The settings of a step type (`with`), the input of a flow, headers and the body are data
            const value = RAW_RUN_KEYS.has(key) ? this.toJs(entry.value) : this.plain(entry.value);
            if (value !== undefined) out[key] = value;
        }
        return out;
    }

    /** A scalar or a list of scalars (no maps below it). */
    private plain(node: YNode): unknown {
        if (isSeq(node) || isScalar(node) || node === null || node === undefined) return this.toJs(node);
        return this.toJs(node);
    }
}

/**
 * Reads YAML (or JSON) into job definitions: `jobs` in canonical form and `errors` with line and column. A document with
 * errors has no entry in `jobs`.
 */
export function readJobYaml(text: string, context: JobValidationContext = {}): { jobs: JobYamlDocument[]; errors: JobYamlError[] } {
    const reader = new Reader(context);
    const jobs = reader.read(text);
    return { jobs, errors: reader.errors };
}

function runMap(run: JobDefinition['run']): YamlOrdered {
    const m: YamlOrdered = new Map();
    const order = RUN_ORDER[run.type] ?? ['type', 'with'];
    const source = run as unknown as Record<string, unknown>;
    for (const key of order) {
        const value = source[key];
        if (value === undefined) continue;
        m.set(camelToSnake(key), value);
    }
    // Keys the order does not know are kept (a definition from an older or newer server), after the known ones
    for (const key of Object.keys(source).sort()) if (!order.includes(key) && source[key] !== undefined) m.set(camelToSnake(key), source[key]);
    return m;
}

function documentMap(definition: JobDefinition): YamlOrdered {
    const doc: YamlOrdered = new Map();
    const source = definition as unknown as Record<string, unknown>;
    for (const key of DOCUMENT_ORDER) {
        const value = source[key];
        if (value === undefined || value === null) continue;
        if (key === 'run') doc.set('run', runMap(definition.run));
        else if (key === 'retry') {
            const retry = new Map<string, unknown>();
            for (const k of RETRY_KEYS) if (definition.retry?.[k] !== undefined) retry.set(k, definition.retry[k]);
            if (retry.size > 0) doc.set('retry', retry);
        } else if (Array.isArray(value) && value.length === 0) continue;
        else doc.set(camelToSnake(key), value);
    }
    return doc;
}

/** Writes definitions as YAML text, byte for byte the same on every server (several jobs are several documents separated by `---`). */
export function writeJobYaml(definitions: JobDefinition[]): string {
    return writeYamlDocuments(definitions.map((d) => documentMap(canonicalizeJob(d))));
}

export { hasErrors };
