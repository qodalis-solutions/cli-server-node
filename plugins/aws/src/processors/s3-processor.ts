import { AwsPermissions } from '../permissions';
import {
    CliCommandProcessor,
    CliCommandParameterDescriptor,
    CliProcessCommand,
    col,
    getPositionalText,
    ICliCommandProcessor,
    type ICliOutput,
} from '@qodalis/server-abstractions';
import {
    S3Client,
    ListBucketsCommand,
    CreateBucketCommand,
    DeleteBucketCommand,
    DeleteObjectCommand,
    CopyObjectCommand,
    GetObjectCommand,
    paginateListObjectsV2,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { AwsCredentialManager } from '../services/aws-credential-manager';
import {
    confirmDestructive,
    errorText,
    isDryRun,
    isoDate,
    regionOf,
    withProgress,
    writeError,
    writeList,
    writeSubCommands,
    yesParameter,
} from '../utils/output-helpers';
import { paginateAll } from '../utils/pagination';

/**
 * Parses an S3 URI (s3://bucket/key) into its bucket and key components.
 * @param uri - The S3 URI to parse.
 * @returns An object with `bucket` and `key` properties, or `null` if the URI is invalid.
 */
export function parseS3Uri(uri: string): { bucket: string; key: string } | null {
    const match = uri.match(/^s3:\/\/([^/]+)\/?(.*)$/);
    if (!match) return null;
    return { bucket: match[1], key: match[2] };
}

/**
 * Formats a byte count into a human-readable string (e.g., '1.5 MB').
 * @param bytes - The number of bytes.
 * @returns A formatted string with the appropriate unit.
 */
export function formatBytes(bytes: number): string {
    if (bytes === 0) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.floor(Math.log(bytes) / Math.log(1024));
    return `${(bytes / Math.pow(1024, i)).toFixed(1)} ${units[i]}`;
}

/** Sub-processor that lists S3 buckets or objects within a bucket. */
class S3LsProcessor extends CliCommandProcessor {
    command = 'ls';
    readOnly = true;
    description = 'List S3 buckets or objects in a bucket';
    valueRequired = false;
    acceptsValue = true;
    parameters = [
        new CliCommandParameterDescriptor('region', 'AWS region override', false, 'string', ['-r']),
        new CliCommandParameterDescriptor('output', 'Output format (table|json|text)', false, 'string', ['-o'], 'table'),
    ];

    constructor(private readonly credentialManager: AwsCredentialManager) {
        super();
    }

    /**
     * Output v2: buckets a table Name (text), Created (datetime), a row opens `aws s3 ls s3://<name>`; objects a
     * table Last Modified (datetime), Size (bytes), Key (text), a row opens `aws s3 presign s3://<bucket>/<key>`.
     */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        const client = this.credentialManager.getClient(S3Client, regionOf(command));

        const value = getPositionalText(command);

        if (!value) {
            try {
                const response = await withProgress(out, command, 'Listing buckets ...', () => client.send(new ListBucketsCommand({})));
                const buckets = response.Buckets ?? [];

                if (buckets.length === 0) {
                    out.info('No buckets found.');
                    return 0;
                }

                return writeList(out, command, {
                    raw: buckets,
                    textItems: buckets.map((b) => {
                        const date = b.CreationDate ? b.CreationDate.toISOString().slice(0, 10) : '(unknown)';
                        return `${date}  ${b.Name}`;
                    }),
                    rows: buckets.map((b) => [b.Name ?? null, isoDate(b.CreationDate)]),
                    columns: [col.text('Name'), col.datetime('Created')],
                    rowCommand: buckets.map((b) => (b.Name ? `aws s3 ls s3://${b.Name}` : null)),
                });
            } catch (err: any) {
                return writeError(out, `Failed to list buckets: ${errorText(err)}`);
            }
        }

        const parsed = parseS3Uri(value);
        if (!parsed) {
            return writeError(out, `Invalid S3 URI: "${value}". Expected format: s3://bucket[/prefix]`);
        }

        try {
            const objects = await withProgress(out, command, `Listing objects in s3://${parsed.bucket}/${parsed.key || ''} ...`, () =>
                paginateAll(paginateListObjectsV2({ client }, { Bucket: parsed.bucket, Prefix: parsed.key || undefined }), (page) => page.Contents ?? []),
            );

            if (objects.length === 0) {
                out.info(`No objects found in s3://${parsed.bucket}/${parsed.key || ''}`);
                return 0;
            }

            return writeList(out, command, {
                raw: objects,
                textRows: objects.map((obj: any) => {
                    const date = obj.LastModified ? obj.LastModified.toISOString().slice(0, 19).replace('T', ' ') : '(unknown)';
                    const size = obj.Size !== undefined ? formatBytes(obj.Size) : '0 B';
                    return [date, size, obj.Key ?? ''];
                }),
                rows: objects.map((obj: any) => [isoDate(obj.LastModified), obj.Size ?? null, obj.Key ?? null]),
                columns: [col.datetime('Last Modified'), col.bytes('Size'), col.text('Key')],
                rowCommand: objects.map((obj: any) => (obj.Key ? `aws s3 presign s3://${parsed.bucket}/${obj.Key}` : null)),
            });
        } catch (err: any) {
            return writeError(out, `Failed to list objects: ${errorText(err)}`);
        }
    }
}

/** Sub-processor that copies objects between S3 locations (S3-to-S3 only). */
class S3CpProcessor extends CliCommandProcessor {
    command = 'cp';
    destructive = true;
    requiredPermissions = [AwsPermissions.Write];
    description = 'Copy objects between S3 locations (S3-to-S3 only)';
    valueRequired = true;
    parameters = [
        new CliCommandParameterDescriptor('dest', 'Destination S3 URI (s3://bucket/key)', true, 'string', ['-d']),
        new CliCommandParameterDescriptor('region', 'AWS region override', false, 'string', ['-r']),
    ];

    constructor(private readonly credentialManager: AwsCredentialManager) {
        super();
    }

    /** Output v2: a progress, then a success text `Copied <source> to <dest>`. */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        const source = getPositionalText(command);
        const dest = command.args?.dest as string | undefined;

        if (!source) {
            return writeError(out, 'Source S3 URI is required. Usage: s3 cp <s3://bucket/key> --dest <s3://bucket/key>');
        }

        if (!dest) {
            return writeError(out, 'Destination is required. Use --dest <s3://bucket/key>.');
        }

        const srcParsed = parseS3Uri(source);
        if (!srcParsed || !srcParsed.key) {
            return writeError(out, `Invalid source S3 URI: "${source}". Expected format: s3://bucket/key`);
        }

        const dstParsed = parseS3Uri(dest);
        if (!dstParsed || !dstParsed.key) {
            return writeError(out, `Invalid destination S3 URI: "${dest}". Expected format: s3://bucket/key`);
        }

        const client = this.credentialManager.getClient(S3Client, regionOf(command));

        try {
            await withProgress(out, command, `Copying ${source} to ${dest} ...`, () =>
                client.send(
                    new CopyObjectCommand({
                        Bucket: dstParsed.bucket,
                        Key: dstParsed.key,
                        // CopySource is a URL path: encode each key segment (a `?` would be read as `?versionId=`)
                        CopySource: `${srcParsed.bucket}/${srcParsed.key.split('/').map(encodeURIComponent).join('/')}`,
                    }),
                ),
            );
            out.success(`Copied ${source} to ${dest}`);
            return 0;
        } catch (err: any) {
            return writeError(out, `Failed to copy object: ${errorText(err)}`);
        }
    }
}

/** Sub-processor that deletes an S3 object, with optional dry-run support. */
class S3RmProcessor extends CliCommandProcessor {
    command = 'rm';
    destructive = true;
    requiredPermissions = [AwsPermissions.Write];
    description = 'Delete an S3 object';
    valueRequired = true;
    parameters = [
        new CliCommandParameterDescriptor('dry-run', 'Preview without deleting', false, 'boolean'),
        new CliCommandParameterDescriptor('region', 'AWS region override', false, 'string', ['-r']),
        yesParameter('Delete without asking'),
    ];

    constructor(private readonly credentialManager: AwsCredentialManager) {
        super();
    }

    /** Output v2: `--dry-run` a warning; otherwise asks `Delete <uri>?` (flag `yes`), a progress, a success text. */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        const value = getPositionalText(command);
        if (!value) {
            return writeError(out, 'S3 URI is required. Usage: s3 rm <s3://bucket/key>');
        }

        const parsed = parseS3Uri(value);
        if (!parsed || !parsed.key) {
            return writeError(out, `Invalid S3 URI: "${value}". Expected format: s3://bucket/key`);
        }

        if (isDryRun(command)) {
            out.warning(`[DRY RUN] Would delete ${value}`);
            return 0;
        }

        if (!(await confirmDestructive(command, out, `Delete ${value}?`))) {
            out.info('Not deleted.');
            return 0;
        }

        const client = this.credentialManager.getClient(S3Client, regionOf(command));

        try {
            await withProgress(out, command, `Deleting ${value} ...`, () =>
                client.send(new DeleteObjectCommand({ Bucket: parsed.bucket, Key: parsed.key })),
            );
            out.success(`Deleted ${value}`);
            return 0;
        } catch (err: any) {
            return writeError(out, `Failed to delete object: ${errorText(err)}`);
        }
    }
}

/** Sub-processor that creates a new S3 bucket. */
class S3MbProcessor extends CliCommandProcessor {
    command = 'mb';
    requiredPermissions = [AwsPermissions.Write];
    description = 'Create an S3 bucket';
    valueRequired = true;
    parameters = [
        new CliCommandParameterDescriptor('region', 'AWS region override', false, 'string', ['-r']),
    ];

    constructor(private readonly credentialManager: AwsCredentialManager) {
        super();
    }

    /** Output v2: a progress, a success text, an action List -> `aws s3 ls s3://<bucket>`. */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        const bucketName = getPositionalText(command);
        if (!bucketName) {
            return writeError(out, 'Bucket name is required. Usage: s3 mb <bucket-name>');
        }

        const client = this.credentialManager.getClient(S3Client, regionOf(command));

        try {
            await withProgress(out, command, `Creating bucket ${bucketName} ...`, () => client.send(new CreateBucketCommand({ Bucket: bucketName })));
            out.success(`Bucket "${bucketName}" created successfully.`);
            out.actions([{ label: 'List', command: `aws s3 ls s3://${bucketName}` }]);
            return 0;
        } catch (err: any) {
            return writeError(out, `Failed to create bucket: ${errorText(err)}`);
        }
    }
}

/** Sub-processor that deletes an S3 bucket, with optional dry-run support. */
class S3RbProcessor extends CliCommandProcessor {
    command = 'rb';
    destructive = true;
    requiredPermissions = [AwsPermissions.Write];
    description = 'Delete an S3 bucket';
    valueRequired = true;
    parameters = [
        new CliCommandParameterDescriptor('dry-run', 'Preview without deleting', false, 'boolean'),
        new CliCommandParameterDescriptor('region', 'AWS region override', false, 'string', ['-r']),
        yesParameter('Delete the bucket without asking'),
    ];

    constructor(private readonly credentialManager: AwsCredentialManager) {
        super();
    }

    /** Output v2: `--dry-run` a warning; otherwise asks `Delete bucket <name>?` (flag `yes`), a progress, a success text. */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        const bucketName = getPositionalText(command);
        if (!bucketName) {
            return writeError(out, 'Bucket name is required. Usage: s3 rb <bucket-name>');
        }

        if (isDryRun(command)) {
            out.warning(`[DRY RUN] Would delete bucket "${bucketName}"`);
            return 0;
        }

        if (!(await confirmDestructive(command, out, `Delete bucket ${bucketName}?`))) {
            out.info('Not deleted.');
            return 0;
        }

        const client = this.credentialManager.getClient(S3Client, regionOf(command));

        try {
            await withProgress(out, command, `Deleting bucket ${bucketName} ...`, () => client.send(new DeleteBucketCommand({ Bucket: bucketName })));
            out.success(`Bucket "${bucketName}" deleted successfully.`);
            return 0;
        } catch (err: any) {
            return writeError(out, `Failed to delete bucket: ${errorText(err)}`);
        }
    }
}

/** Sub-processor that generates a pre-signed URL for an S3 object. */
class S3PresignProcessor extends CliCommandProcessor {
    command = 'presign';
    description = 'Generate a pre-signed URL for an S3 object';
    valueRequired = true;
    parameters = [
        new CliCommandParameterDescriptor('expires', 'URL expiration in seconds (default: 3600)', false, 'number', ['-e'], '3600'),
        new CliCommandParameterDescriptor('region', 'AWS region override', false, 'string', ['-r']),
    ];

    constructor(private readonly credentialManager: AwsCredentialManager) {
        super();
    }

    /** Output v2: the URL as one text, then an info `Expires in <n> seconds.` (signed locally: no progress). */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        const value = getPositionalText(command);
        if (!value) {
            return writeError(out, 'S3 URI is required. Usage: s3 presign <s3://bucket/key>');
        }

        const parsed = parseS3Uri(value);
        if (!parsed || !parsed.key) {
            return writeError(out, `Invalid S3 URI: "${value}". Expected format: s3://bucket/key`);
        }

        const expiresIn = command.args?.expires ? Number(command.args.expires) : 3600;
        if (isNaN(expiresIn) || expiresIn <= 0) {
            return writeError(out, '--expires must be a positive number of seconds.');
        }

        const client = this.credentialManager.getClient(S3Client, regionOf(command));

        try {
            const url = await getSignedUrl(client, new GetObjectCommand({ Bucket: parsed.bucket, Key: parsed.key }), { expiresIn });
            out.text(url);
            out.info(`Expires in ${expiresIn} seconds.`);
            return 0;
        } catch (err: any) {
            return writeError(out, `Failed to generate pre-signed URL: ${errorText(err)}`);
        }
    }
}

/** Parent processor for S3 sub-commands (ls, cp, rm, mb, rb, presign). */
export class AwsS3Processor extends CliCommandProcessor {
    command = 's3';
    description = 'Amazon S3 operations — list, copy, remove objects and buckets';
    processors: ICliCommandProcessor[];

    constructor(credentialManager: AwsCredentialManager) {
        super();
        this.processors = [
            new S3LsProcessor(credentialManager),
            new S3CpProcessor(credentialManager),
            new S3RmProcessor(credentialManager),
            new S3MbProcessor(credentialManager),
            new S3RbProcessor(credentialManager),
            new S3PresignProcessor(credentialManager),
        ];
    }

    /** Output v2: the sub-commands. */
    async handleOutputAsync(_command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return writeSubCommands(out, 'aws s3', this.description, this.processors);
    }
}
