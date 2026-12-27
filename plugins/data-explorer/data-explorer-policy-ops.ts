/**
 * The checks of one statement in the order every statement gets them, for the executor's execute, explain,
 * write confirmation and export. The checks themselves live in the policy file.
 */
import { DataExplorerErrorCode, DataExplorerProviderOptions } from '@qodalis/cli-server-abstractions';
import { maskTextChecksOn } from './policy/patterns';
import { maskedColumnError, objectsError, outsideAccessError, queryParseError, queryTextFunctionError, readOnlyError } from './data-explorer-policy';

/** A statement the checks refuse. */
export interface DataExplorerStatementRefusal {
    error: string;
    /** Absent for a text that cannot be parsed: that fails like any other failure of a query, with the parse message and no code. */
    errorCode?: Extract<DataExplorerErrorCode, 'read_only' | 'object_not_allowed' | 'masked_column'>;
}

/** What decides which checks a statement gets. */
export interface DataExplorerStatementCheckOptions {
    /** The run may only read (the source's `readOnly`, a trusted caller's, or an estimate's). */
    readOnly: boolean;
    /** The provider can only read, whatever the query: the read-only text check is skipped, the outside-access check is not. */
    providerOnlyReads?: boolean;
    /**
     * The names of the request's parameters. On PostgreSQL the binder rewrites `@name` to `$n` for exactly these names; any other `@name` is the prefix
     * operator `@` (absolute value) on a column, which the checks read as such.
     */
    parameterNames?: ReadonlySet<string>;
}

/** The names of a request's parameters, for {@link DataExplorerStatementCheckOptions.parameterNames}. */
export function parameterNamesOf(parameters: Record<string, unknown> | undefined | null): ReadonlySet<string> | undefined {
    const names = parameters ? Object.keys(parameters) : [];
    return names.length ? new Set(names) : undefined;
}

/**
 * The checks every statement passes on its own, in this order: on a read-only run the read-only check (for a
 * provider that only reads, the policy's `outsideAccessError` instead of the text check, which is the part of it
 * that does not depend on what the provider does), on a source with `allowedObjects`, `maskColumns` or
 * `dropColumns` the policy's `queryTextFunctionError`, then the allowed objects and the masked columns. Undefined
 * when the statement may be sent to the provider.
 */
export function statementRefusal(
    options: DataExplorerProviderOptions,
    statement: string,
    check: DataExplorerStatementCheckOptions,
): DataExplorerStatementRefusal | undefined {
    if (check.readOnly) {
        const error = check.providerOnlyReads
            ? outsideAccessError(options.language, statement, options.dialect)
            : readOnlyError(options.language, statement, options.dialect);
        if (error) {
            // A text that cannot be read is not a write (it could not run anywhere): the parse message, no `read_only`
            const parseError = queryParseError(options.language, statement);
            if (parseError) return { error: parseError };
            return { error, errorCode: 'read_only' };
        }
    }
    // Masks and drops add the query-text check only in `strict` masking (`results` and `off` never refuse text because of them)
    if (options.allowedObjects?.length || (maskTextChecksOn(options) && (options.maskColumns?.length || options.dropColumns?.length))) {
        const error = queryTextFunctionError(options.language, statement, options.dialect);
        if (error) return { error, errorCode: options.allowedObjects?.length ? 'object_not_allowed' : 'masked_column' };
    }
    const objects = objectsError(options, statement, check.parameterNames);
    if (objects) return { error: objects, errorCode: 'object_not_allowed' };
    const masked = maskedColumnError(options, statement, undefined, check.parameterNames);
    if (masked) return { error: masked, errorCode: 'masked_column' };
    return undefined;
}
