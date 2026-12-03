import {
    CliCommandParameterDescriptor,
    CliProcessCommand,
    col,
    type CliOutputColumn,
    type CliOutputTone,
    type ICliCommandProcessor,
    type ICliOutput,
} from '@qodalis/cli-server-abstractions';

/** Supported output format identifiers. */
export type OutputFormat = 'table' | 'json' | 'text';

/**
 * Extracts the output format from a command's `--output` argument.
 * @param command - The parsed CLI command.
 * @returns The requested output format, defaulting to `'table'`.
 */
export function getOutputFormat(command: CliProcessCommand): OutputFormat {
    const format = command.args?.output;
    if (format === 'json' || format === 'table' || format === 'text') return format;
    return 'table';
}

/**
 * Checks whether the `--dry-run` flag is set on a command.
 * @param command - The parsed CLI command.
 * @returns `true` if dry-run mode is enabled.
 */
export function isDryRun(command: CliProcessCommand): boolean {
    return command.args?.['dry-run'] === true || command.args?.dryRun === true;
}

// ---------------------------------------------------------------------------------------------------------------
// Output v2 (handleOutputAsync)
// ---------------------------------------------------------------------------------------------------------------

/** The `--region` override of a command, for {@link AwsCredentialManager.getClient}. */
export function regionOf(command: CliProcessCommand): { region?: string } {
    return { region: command.args?.region ? String(command.args.region) : undefined };
}

/** The message of an AWS SDK error (as the v1 texts printed it). */
export function errorText(err: any): string {
    return `${err?.message ?? err}`;
}

/** Writes `Error: <message>` (error style); returns exit code 1. */
export function writeError(out: ICliOutput, message: string): number {
    out.error(`Error: ${message}`);
    return 1;
}

/**
 * Runs an AWS call under a progress `label` (done on success, failed before the error is written). Not for
 * `--output json` and `--output text`: they print exactly what they printed before (no progress line).
 */
export async function withProgress<T>(out: ICliOutput, command: CliProcessCommand, label: string, call: () => Promise<T>): Promise<T> {
    const progress = getOutputFormat(command) === 'table' ? out.progress(label) : undefined;
    try {
        const result = await call();
        progress?.done();
        return result;
    } catch (err) {
        progress?.fail();
        throw err;
    }
}

/** The `--yes` (`-y`) parameter of a destructive command. */
export function yesParameter(description: string): CliCommandParameterDescriptor {
    return new CliCommandParameterDescriptor('yes', description, false, 'boolean', ['y']);
}

/**
 * Asks `question` before a destructive action: `--yes` or `-y` answer yes without asking; not interactive without
 * them the prompt throws (the framework writes "This command needs an answer ..." and exits 1).
 */
export async function confirmDestructive(command: CliProcessCommand, out: ICliOutput, question: string): Promise<boolean> {
    const y = command.args?.y;
    if (y === true || y === 'true') return true;
    return out.confirm(question, { flag: 'yes' });
}

/** A list in the format of `--output`: what {@link writeList} writes. */
export interface AwsListOutput {
    /** `--output json`: the raw SDK objects, as before. */
    raw: unknown;
    /** `--output text` of a table command: the old string rows, joined with tabs (as before). */
    textRows?: string[][];
    /** `--output text` of a list command: the old list items (as before). */
    textItems?: string[];
    /** The default (`table`): typed rows in column order. */
    rows: unknown[][];
    columns: CliOutputColumn[];
    rowCommand?: (string | null)[];
}

/**
 * Writes a list as `--output` asks: `json` the raw objects (a json block, unchanged), `text` the old tab-separated
 * rows (or the old list), otherwise the typed table.
 */
export function writeList(out: ICliOutput, command: CliProcessCommand, list: AwsListOutput): number {
    const format = getOutputFormat(command);
    if (format === 'json') {
        out.json(list.raw);
    } else if (format === 'text' && list.textRows) {
        out.text(list.textRows.map((row) => row.join('\t')).join('\n'));
    } else if (format === 'text' && list.textItems) {
        out.list(list.textItems);
    } else {
        out.table(list.rows, list.columns, list.rowCommand ? { rowCommand: list.rowCommand } : {});
    }
    return 0;
}

/**
 * A parent command run alone (`aws`, `aws s3`, ...): a heading with its description and a table of its
 * sub-commands (Command code, Description); a row opens the sub-command when it runs without a value.
 */
export function writeSubCommands(out: ICliOutput, path: string, description: string, processors: ICliCommandProcessor[]): number {
    out.heading(description, { icon: 'server' });
    out.table(
        processors.map((p) => [p.command, p.description ?? '']),
        [col.code('Command'), col.text('Description')],
        { rowCommand: processors.map((p) => (p.valueRequired ? null : `${path} ${p.command}`)) },
    );
    return 0;
}

/** ISO 8601 of an SDK date (a Date, or a string such as Lambda's `2024-01-15T10:00:00.000+0000`); null when unknown. */
export function isoDate(value: Date | string | number | undefined | null): string | null {
    if (value === undefined || value === null || value === '') return null;
    const date = value instanceof Date ? value : new Date(typeof value === 'string' ? value.replace(/([+-]\d{2})(\d{2})$/, '$1:$2') : value);
    return isNaN(date.getTime()) ? (typeof value === 'string' ? value : null) : date.toISOString();
}

/** EC2 instance states: running success; pending, stopping, shutting-down warning; stopped muted; terminated error. */
export const EC2_STATE_TONES: Record<string, CliOutputTone> = {
    running: 'success',
    pending: 'warning',
    stopping: 'warning',
    'shutting-down': 'warning',
    stopped: 'muted',
    terminated: 'error',
};

/** ECS cluster statuses: ACTIVE success; PROVISIONING, DEPROVISIONING warning; FAILED error; INACTIVE muted. */
export const ECS_CLUSTER_TONES: Record<string, CliOutputTone> = {
    ACTIVE: 'success',
    PROVISIONING: 'warning',
    DEPROVISIONING: 'warning',
    FAILED: 'error',
    INACTIVE: 'muted',
};

/** ECS service statuses: ACTIVE success; DRAINING warning; INACTIVE muted. */
export const ECS_SERVICE_TONES: Record<string, CliOutputTone> = {
    ACTIVE: 'success',
    DRAINING: 'warning',
    INACTIVE: 'muted',
};

/** ECS task statuses: RUNNING success; the transitions warning; STOPPED muted. */
export const ECS_TASK_TONES: Record<string, CliOutputTone> = {
    RUNNING: 'success',
    PROVISIONING: 'warning',
    PENDING: 'warning',
    ACTIVATING: 'warning',
    DEACTIVATING: 'warning',
    STOPPING: 'warning',
    DEPROVISIONING: 'warning',
    STOPPED: 'muted',
};

/** CloudWatch alarm states: OK success; ALARM error; INSUFFICIENT_DATA muted. */
export const ALARM_STATE_TONES: Record<string, CliOutputTone> = {
    OK: 'success',
    ALARM: 'error',
    INSUFFICIENT_DATA: 'muted',
};

/** DynamoDB table statuses: ACTIVE success; CREATING, UPDATING, DELETING, ARCHIVING warning; INACCESSIBLE_ENCRYPTION_CREDENTIALS error; ARCHIVED muted. */
export const DYNAMODB_TABLE_TONES: Record<string, CliOutputTone> = {
    ACTIVE: 'success',
    CREATING: 'warning',
    UPDATING: 'warning',
    DELETING: 'warning',
    ARCHIVING: 'warning',
    INACCESSIBLE_ENCRYPTION_CREDENTIALS: 'error',
    ARCHIVED: 'muted',
};
