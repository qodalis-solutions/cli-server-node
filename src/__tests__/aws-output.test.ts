/**
 * The aws plugin on the output method (output v2): every command through POST /execute (v2 blocks, the v1 plain
 * text), `--output json` / `--output text` unchanged, the errors, and the confirm of the destructive commands
 * (declined on a stream, `--yes` / `-y`, not interactive). The AWS SDK clients never reach the network: the
 * credential manager hands out real client instances whose `send` answers from {@link handlers}.
 */
import { describe, it, expect, beforeEach, afterEach, beforeAll, afterAll, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { AwsCommandProcessor, AwsCredentialManager, AwsModule } from '@qodalis/cli-server-plugin-aws';
import {
    CliStreamingOutput,
    renderOutputText,
    runCliOutputMethod,
    type CliProcessCommand,
    type ICliCommandProcessor,
} from '@qodalis/cli-server-abstractions';
import { createCliServer, CliServerResult } from '../create-cli-server';
import { runCommand } from './command-test-helpers';

/** SDK command name -> answer (or a throw). */
let handlers: Record<string, (input: any) => any> = {};
/** The SDK commands sent, with their input. */
let sent: Array<{ name: string; input: any }> = [];

const disposables: Array<() => void> = [];
let cli: CliServerResult;

beforeEach(() => {
    handlers = {};
    sent = [];
    vi.spyOn(AwsCredentialManager.prototype, 'getClient').mockImplementation(function (ClientClass: any) {
        const client = new ClientClass({ region: 'us-east-1', credentials: { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'secretexample' } });
        client.send = async (cmd: any) => {
            const name = cmd.constructor.name;
            sent.push({ name, input: cmd.input });
            const handler = handlers[name];
            if (!handler) throw new Error(`unexpected ${name}`);
            return handler(cmd.input);
        };
        return client;
    } as any);
    cli = createCliServer({ configure: (b) => b.addModule(new AwsModule()) });
    disposables.push(() => {
        cli.eventSocketManager.dispose();
        cli.logSocketManager.dispose();
    });
});

afterEach(() => {
    vi.restoreAllMocks();
    while (disposables.length) disposables.pop()!();
});

const v2 = (line: string) => runCommand(cli, line, undefined, { outputVersion: 2 });
const v1 = (line: string) => runCommand(cli, line);

/** The blocks without the progress ones. */
const blocks = (res: { body: any }) => (res.body.outputs as any[]).filter((b) => b.type !== 'progress');
const progress = (res: { body: any }) => (res.body.outputs as any[]).filter((b) => b.type === 'progress');
const table = (res: { body: any }) => blocks(res).find((b) => b.type === 'table');
const columns = (res: { body: any }) => table(res).columns.map((c: any) => [c.title, c.key, c.type]);

/** Runs a processor under `aws` (by path) on a streaming, interactive output answering every prompt with `answer`. */
async function runStreaming(pathNames: string[], value: string | undefined, args: Record<string, unknown>, answer: { value: unknown } | { cancelled: true }) {
    let processor: ICliCommandProcessor = new AwsCommandProcessor();
    for (const name of pathNames) processor = processor.processors!.find((p) => p.command === name)!;
    const command: CliProcessCommand = {
        command: 'aws',
        chainCommands: pathNames,
        rawCommand: `aws ${pathNames.join(' ')}`,
        value,
        positionals: value ? [value] : [],
        args,
        outputVersion: 2,
    } as CliProcessCommand;
    const written: any[] = [];
    const prompts: any[] = [];
    const out = new CliStreamingOutput((b) => written.push(b), {
        version: 2,
        command,
        ask: async (p) => {
            prompts.push(p);
            return answer;
        },
    });
    const exitCode = await runCliOutputMethod(() => processor.handleOutputAsync!(command, out), out);
    return { exitCode, written, prompts };
}

describe('aws output: parents and configuration', () => {
    it('aws alone: a heading and a table of the sub-commands', async () => {
        const res = await v2('aws');
        expect(res.exitCode).toBe(0);
        const [heading, t] = blocks(res);
        expect(heading).toEqual({ type: 'heading', text: 'AWS cloud resource management', icon: 'server' });
        expect(t.columns.map((c: any) => [c.title, c.key, c.type])).toEqual([
            ['Command', 'command', 'code'],
            ['Description', 'description', 'text'],
        ]);
        expect(t.rows.map((r: any[]) => r[0])).toEqual(['configure', 'status', 's3', 'ec2', 'lambda', 'cloudwatch', 'sns', 'sqs', 'ecs', 'dynamodb', 'iam']);
        expect(t.rowCommands[0]).toBe('aws configure');
        expect(res.plain).toContain('Command | Description');
    });

    it.each([
        ['aws configure', 'Manage AWS credentials and configuration', ['set', 'get', 'profiles']],
        ['aws s3', 'Amazon S3 operations — list, copy, remove objects and buckets', ['ls', 'cp', 'rm', 'mb', 'rb', 'presign']],
        ['aws ec2', 'Amazon EC2 operations — manage instances and security groups', ['list', 'describe', 'start', 'stop', 'reboot', 'sg']],
        ['aws ec2 sg', 'EC2 security group operations', ['list']],
        ['aws lambda', 'AWS Lambda operations — list, invoke, and view logs', ['list', 'invoke', 'logs']],
        ['aws cloudwatch', 'Amazon CloudWatch — alarms, logs, and metrics', ['alarms', 'logs', 'metrics']],
        ['aws sns', 'AWS SNS operations — topics, publish, subscriptions', ['topics', 'publish', 'subscriptions']],
        ['aws sqs', 'AWS SQS operations — list, send, receive, purge', ['list', 'send', 'receive', 'purge']],
        ['aws ecs', 'AWS ECS operations — clusters, services, tasks', ['clusters', 'services', 'tasks']],
        ['aws dynamodb', 'AWS DynamoDB operations — tables, describe, scan, query', ['tables', 'describe', 'scan', 'query']],
        ['aws iam', 'AWS IAM operations — users, roles, policies', ['users', 'roles', 'policies']],
    ])('%s alone lists its sub-commands', async (line, description, subs) => {
        const res = await v2(line);
        expect(res.exitCode).toBe(0);
        expect(blocks(res)[0]).toMatchObject({ type: 'heading', text: description });
        expect(table(res).rows.map((r: any[]) => r[0])).toEqual(subs);
    });

    it('a row opens only the sub-commands that run without a value', async () => {
        const t = table(await v2('aws s3'));
        expect(t.rowCommands).toEqual(['aws s3 ls', null, null, null, null, null]);
    });

    it('configure set / get: success, action, masked key-value', async () => {
        const set = await v2('aws configure set --key AKIAIOSFODNN7EXAMPLE --secret abc --region eu-north-1 --profile dev');
        expect(set.exitCode).toBe(0);
        expect(blocks(set)).toEqual([
            { type: 'text', value: 'AWS configuration updated.', style: 'success' },
            { type: 'actions', items: [{ label: 'Test the connection', command: 'aws status' }] },
        ]);
        const get = await v2('aws configure get');
        expect(blocks(get)).toEqual([
            {
                type: 'key-value',
                entries: [
                    { key: 'Access Key ID', value: 'AKIA***AMPLE' },
                    { key: 'Secret Access Key', value: '****' },
                    { key: 'Region', value: 'eu-north-1' },
                    { key: 'Profile', value: 'dev' },
                ],
            },
        ]);
        expect(get.plain).toBe('Access Key ID: AKIA***AMPLE\nSecret Access Key: ****\nRegion: eu-north-1\nProfile: dev');
    });

    it('configure set: errors', async () => {
        const half = await v2('aws configure set --key AKIA');
        expect(half.exitCode).toBe(1);
        expect(half.body.outputs).toEqual([{ type: 'text', value: 'Error: Both --key and --secret must be provided together.', style: 'error' }]);
        const none = await v2('aws configure set');
        expect(none.exitCode).toBe(1);
        expect(none.plain).toBe('Error: Provide at least one of --key/--secret, --region, or --profile.');
    });

    describe('configure profiles', () => {
        const home = process.env.HOME;
        let dir: string;
        beforeAll(() => {
            dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aws-profiles-'));
        });
        afterAll(() => {
            process.env.HOME = home;
            fs.rmSync(dir, { recursive: true, force: true });
        });

        it('none: an info', async () => {
            process.env.HOME = dir;
            const res = await v2('aws configure profiles');
            expect(res.exitCode).toBe(0);
            expect(res.body.outputs).toEqual([{ type: 'text', value: 'No AWS profiles found in ~/.aws/credentials or ~/.aws/config.', style: 'info' }]);
        });

        it('a table Profile, sorted, from both files', async () => {
            process.env.HOME = dir;
            fs.mkdirSync(path.join(dir, '.aws'), { recursive: true });
            fs.writeFileSync(path.join(dir, '.aws', 'credentials'), '[default]\nx=1\n[prod]\n');
            fs.writeFileSync(path.join(dir, '.aws', 'config'), '[profile dev]\nregion=x\n');
            const res = await v2('aws configure profiles');
            expect(columns(res)).toEqual([['Profile', 'profile', 'text']]);
            expect(table(res).rows).toEqual([['default'], ['dev'], ['prod']]);
            expect(res.plain).toBe('Profile\ndefault\ndev\nprod');
        });
    });

    it('status: progress, success, key-value; errors', async () => {
        handlers.GetCallerIdentityCommand = () => ({ Account: '123456789012', Arn: 'arn:aws:iam::123456789012:user/ana', UserId: 'AIDA' });
        const res = await v2('aws status');
        expect(res.exitCode).toBe(0);
        expect(progress(res)).toEqual([{ type: 'progress', id: 'progress-1', label: 'Checking the AWS connection ...', done: true }]);
        expect(blocks(res)).toEqual([
            { type: 'text', value: 'AWS connection successful.', style: 'success' },
            {
                type: 'key-value',
                entries: [
                    { key: 'Account', value: '123456789012' },
                    { key: 'Arn', value: 'arn:aws:iam::123456789012:user/ana' },
                    { key: 'UserId', value: 'AIDA' },
                ],
            },
        ]);
        expect((await v1('aws status')).plain).toBe(
            'Checking the AWS connection ...\nAWS connection successful.\nAccount: 123456789012\nArn: arn:aws:iam::123456789012:user/ana\nUserId: AIDA',
        );

        handlers.GetCallerIdentityCommand = () => {
            throw Object.assign(new Error('Could not load credentials from any providers'), { name: 'CredentialsProviderError' });
        };
        const noCreds = await v2('aws status');
        expect(noCreds.exitCode).toBe(1);
        expect(progress(noCreds)[0]).toMatchObject({ done: true, tone: 'error' });
        expect(blocks(noCreds)[0].value).toBe(
            'Error: No AWS credentials configured. Run "aws configure set --key <key> --secret <secret>" or set AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY environment variables.',
        );

        handlers.GetCallerIdentityCommand = () => {
            throw new Error('denied');
        };
        expect(blocks(await v2('aws status'))[0]).toEqual({ type: 'text', value: 'Error: AWS status check failed: denied', style: 'error' });
    });
});

describe('aws output: s3', () => {
    const buckets = [
        { Name: 'bucket-a', CreationDate: new Date('2024-01-15T00:00:00Z') },
        { Name: 'bucket-b', CreationDate: new Date('2024-06-20T10:00:00Z') },
    ];

    it('ls: buckets as a table Name, Created (datetime); rows open the bucket', async () => {
        handlers.ListBucketsCommand = () => ({ Buckets: buckets });
        const res = await v2('aws s3 ls');
        expect(res.exitCode).toBe(0);
        expect(progress(res)[0]).toMatchObject({ label: 'Listing buckets ...', done: true });
        expect(columns(res)).toEqual([
            ['Name', 'name', 'text'],
            ['Created', 'created', 'datetime'],
        ]);
        expect(table(res).rows).toEqual([
            ['bucket-a', '2024-01-15T00:00:00.000Z'],
            ['bucket-b', '2024-06-20T10:00:00.000Z'],
        ]);
        expect(table(res).rowCommands).toEqual(['aws s3 ls s3://bucket-a', 'aws s3 ls s3://bucket-b']);
    });

    it('ls --output json / text: unchanged (json block of the SDK objects, the old list)', async () => {
        handlers.ListBucketsCommand = () => ({ Buckets: buckets });
        const json = await v2('aws s3 ls --output json');
        expect(json.body.outputs).toEqual([{ type: 'json', value: JSON.parse(JSON.stringify(buckets)) }]);
        expect(json.plain).toBe(JSON.stringify(buckets, null, 2));
        const text = await v2('aws s3 ls --output text');
        expect(text.body.outputs).toEqual([{ type: 'list', items: ['2024-01-15  bucket-a', '2024-06-20  bucket-b'] }]);
    });

    it('ls: empty is an info; an SDK error is an error', async () => {
        handlers.ListBucketsCommand = () => ({ Buckets: [] });
        expect(blocks(await v2('aws s3 ls'))).toEqual([{ type: 'text', value: 'No buckets found.', style: 'info' }]);
        handlers.ListBucketsCommand = () => {
            throw new Error('Access Denied');
        };
        const err = await v2('aws s3 ls');
        expect(err.exitCode).toBe(1);
        expect(blocks(err)).toEqual([{ type: 'text', value: 'Error: Failed to list buckets: Access Denied', style: 'error' }]);
    });

    it('ls s3://bucket: objects as a table Last Modified, Size (bytes), Key', async () => {
        handlers.ListObjectsV2Command = (input) => {
            expect(input).toMatchObject({ Bucket: 'b', Prefix: 'logs/' });
            return { Contents: [{ Key: 'logs/a.txt', Size: 1536, LastModified: new Date('2024-02-01T12:30:00Z') }] };
        };
        const res = await v2('aws s3 ls s3://b/logs/');
        expect(columns(res)).toEqual([
            ['Last Modified', 'lastModified', 'datetime'],
            ['Size', 'size', 'bytes'],
            ['Key', 'key', 'text'],
        ]);
        expect(table(res).rows).toEqual([['2024-02-01T12:30:00.000Z', 1536, 'logs/a.txt']]);
        expect(table(res).rowCommands).toEqual(['aws s3 presign s3://b/logs/a.txt']);
        expect(res.plain).toContain('Last Modified | Size | Key\n2024-02-01T12:30:00.000Z | 1.5 KB | logs/a.txt');
        const text = await v2('aws s3 ls s3://b/logs/ --output text');
        expect(text.body.outputs).toEqual([{ type: 'text', value: '2024-02-01 12:30:00\t1.5 KB\tlogs/a.txt' }]);
    });

    it('ls: an invalid URI, no objects', async () => {
        const bad = await v2('aws s3 ls nope');
        expect(bad.exitCode).toBe(1);
        expect(bad.plain).toBe('Error: Invalid S3 URI: "nope". Expected format: s3://bucket[/prefix]');
        handlers.ListObjectsV2Command = () => ({ Contents: [] });
        expect(blocks(await v2('aws s3 ls s3://b'))).toEqual([{ type: 'text', value: 'No objects found in s3://b/', style: 'info' }]);
    });

    it('cp: progress, success; validation errors', async () => {
        handlers.CopyObjectCommand = () => ({});
        const res = await v2('aws s3 cp s3://a/x.txt --dest s3://b/y.txt');
        expect(res.exitCode).toBe(0);
        expect(sent.at(-1)!.input).toEqual({ Bucket: 'b', Key: 'y.txt', CopySource: 'a/x.txt' });
        expect(progress(res)[0].label).toBe('Copying s3://a/x.txt to s3://b/y.txt ...');
        expect(blocks(res)).toEqual([{ type: 'text', value: 'Copied s3://a/x.txt to s3://b/y.txt', style: 'success' }]);
        expect((await v2('aws s3 cp s3://a/x.txt')).plain).toBe('Error: Destination is required. Use --dest <s3://bucket/key>.');
        handlers.CopyObjectCommand = () => {
            throw new Error('NoSuchKey');
        };
        expect((await v2('aws s3 cp s3://a/x.txt --dest s3://b/y.txt')).body.outputs.at(-1).value).toBe('Error: Failed to copy object: NoSuchKey');
    });

    it('rm: not interactive without --yes -> needs an answer, nothing deleted', async () => {
        handlers.DeleteObjectCommand = () => ({});
        const res = await v2('aws s3 rm s3://b/k.txt');
        expect(res.exitCode).toBe(1);
        expect(res.body.outputs).toEqual([
            { type: 'text', value: 'This command needs an answer (Delete s3://b/k.txt?). Run it in an interactive terminal, or pass --yes', style: 'error' },
        ]);
        expect(sent).toEqual([]);
    });

    it('rm --yes / -y: deletes; --dry-run: a warning, nothing deleted', async () => {
        handlers.DeleteObjectCommand = () => ({});
        const yes = await v2('aws s3 rm s3://b/k.txt --yes');
        expect(yes.exitCode).toBe(0);
        expect(blocks(yes)).toEqual([{ type: 'text', value: 'Deleted s3://b/k.txt', style: 'success' }]);
        expect(sent).toEqual([{ name: 'DeleteObjectCommand', input: { Bucket: 'b', Key: 'k.txt' } }]);
        expect((await v2('aws s3 rm s3://b/k.txt -y')).exitCode).toBe(0);
        sent = [];
        const dry = await v2('aws s3 rm s3://b/k.txt --dry-run');
        expect(dry.body.outputs).toEqual([{ type: 'text', value: '[DRY RUN] Would delete s3://b/k.txt', style: 'warning' }]);
        expect(sent).toEqual([]);
    });

    it('rm: declined on the stream -> Not deleted.', async () => {
        handlers.DeleteObjectCommand = () => ({});
        const res = await runStreaming(['s3', 'rm'], 's3://b/k.txt', {}, { value: false });
        expect(res.exitCode).toBe(0);
        expect(res.prompts).toEqual([{ id: 'p1', kind: 'confirm', message: 'Delete s3://b/k.txt?' }]);
        expect(res.written).toEqual([{ type: 'text', value: 'Not deleted.', style: 'info' }]);
        expect(sent).toEqual([]);
        const yes = await runStreaming(['s3', 'rm'], 's3://b/k.txt', {}, { value: true });
        expect(yes.written.at(-1)).toEqual({ type: 'text', value: 'Deleted s3://b/k.txt', style: 'success' });
    });

    it('mb: success and an action', async () => {
        handlers.CreateBucketCommand = () => ({});
        const res = await v2('aws s3 mb fresh');
        expect(blocks(res)).toEqual([
            { type: 'text', value: 'Bucket "fresh" created successfully.', style: 'success' },
            { type: 'actions', items: [{ label: 'List', command: 'aws s3 ls s3://fresh' }] },
        ]);
        expect((await v2('aws s3 mb')).plain).toBe('Error: Bucket name is required. Usage: s3 mb <bucket-name>');
    });

    it('rb: confirm (declined, --yes, not interactive), dry run', async () => {
        handlers.DeleteBucketCommand = () => ({});
        const declined = await runStreaming(['s3', 'rb'], 'old', {}, { value: false });
        expect(declined.prompts[0].message).toBe('Delete bucket old?');
        expect(declined.written).toEqual([{ type: 'text', value: 'Not deleted.', style: 'info' }]);
        const noAnswer = await v2('aws s3 rb old');
        expect(noAnswer.exitCode).toBe(1);
        expect(noAnswer.plain).toBe('This command needs an answer (Delete bucket old?). Run it in an interactive terminal, or pass --yes');
        expect(sent).toEqual([]);
        const yes = await v2('aws s3 rb old --yes');
        expect(blocks(yes)).toEqual([{ type: 'text', value: 'Bucket "old" deleted successfully.', style: 'success' }]);
        expect((await v2('aws s3 rb old --dry-run')).plain).toBe('[DRY RUN] Would delete bucket "old"');
        handlers.DeleteBucketCommand = () => {
            throw new Error('BucketNotEmpty');
        };
        expect((await v2('aws s3 rb old --yes')).body.outputs.at(-1)).toEqual({ type: 'text', value: 'Error: Failed to delete bucket: BucketNotEmpty', style: 'error' });
    });

    it('presign: the URL and an info; bad --expires', async () => {
        const res = await v2('aws s3 presign s3://b/k.txt --expires 60');
        expect(res.exitCode).toBe(0);
        const [url, info] = res.body.outputs;
        expect(url.type).toBe('text');
        expect(url.value).toMatch(/^https:\/\/s3\.us-east-1\.amazonaws\.com\/b\/k\.txt\?.*X-Amz-Expires=60/);
        expect(info).toEqual({ type: 'text', value: 'Expires in 60 seconds.', style: 'info' });
        expect((await v2('aws s3 presign s3://b/k.txt --expires abc')).plain).toBe('Error: --expires must be a positive number of seconds.');
    });
});

describe('aws output: ec2', () => {
    const instance = {
        InstanceId: 'i-1',
        Tags: [{ Key: 'Name', Value: 'web' }],
        State: { Name: 'running' },
        InstanceType: 't3.micro',
        PublicIpAddress: '1.2.3.4',
        PrivateIpAddress: '10.0.0.1',
        Placement: { AvailabilityZone: 'us-east-1a' },
        LaunchTime: new Date('2024-03-01T08:00:00Z'),
        SecurityGroups: [{ GroupId: 'sg-1', GroupName: 'default' }],
    };

    it('list: a table with a State status column; json and text unchanged', async () => {
        handlers.DescribeInstancesCommand = () => ({ Reservations: [{ Instances: [instance, { InstanceId: 'i-2', State: { Name: 'stopped' } }] }] });
        const res = await v2('aws ec2 list');
        expect(columns(res)).toEqual([
            ['Instance ID', 'instanceId', 'code'],
            ['Name', 'name', 'text'],
            ['State', 'state', 'status'],
            ['Type', 'type', 'text'],
            ['Public IP', 'publicIp', 'text'],
        ]);
        expect(table(res).columns[2].tones).toEqual({ running: 'success', pending: 'warning', stopping: 'warning', 'shutting-down': 'warning', stopped: 'muted', terminated: 'error' });
        expect(table(res).rows).toEqual([
            ['i-1', 'web', 'running', 't3.micro', '1.2.3.4'],
            ['i-2', null, 'stopped', null, null],
        ]);
        expect(table(res).rowCommands).toEqual(['aws ec2 describe i-1', 'aws ec2 describe i-2']);
        expect(res.plain).toContain('Instance ID | Name | State | Type | Public IP\ni-1 | web | running | t3.micro | 1.2.3.4\ni-2 |  | stopped |  | ');
        const json = await v2('aws ec2 list --output json');
        expect(json.plain).toBe(JSON.stringify([instance, { InstanceId: 'i-2', State: { Name: 'stopped' } }], null, 2));
        const text = await v2('aws ec2 list --output text');
        expect(text.body.outputs).toEqual([{ type: 'text', value: 'i-1\tweb\trunning\tt3.micro\t1.2.3.4\ni-2\t(none)\tstopped\t(unknown)\t(none)' }]);
    });

    it('list: empty, error', async () => {
        handlers.DescribeInstancesCommand = () => ({ Reservations: [] });
        expect(blocks(await v2('aws ec2 list'))).toEqual([{ type: 'text', value: 'No instances found.', style: 'info' }]);
        handlers.DescribeInstancesCommand = () => {
            throw new Error('UnauthorizedOperation');
        };
        expect(blocks(await v2('aws ec2 list'))).toEqual([{ type: 'text', value: 'Error: Failed to list instances: UnauthorizedOperation', style: 'error' }]);
    });

    it('describe: heading, typed key-value, actions by state; not found', async () => {
        handlers.DescribeInstancesCommand = () => ({ Reservations: [{ Instances: [instance] }] });
        const res = await v2('aws ec2 describe i-1');
        expect(blocks(res)).toEqual([
            { type: 'heading', text: 'web', icon: 'server' },
            {
                type: 'key-value',
                entries: [
                    { key: 'Instance ID', value: 'i-1' },
                    { key: 'Name', value: 'web' },
                    { key: 'State', value: 'running', type: 'status', tones: expect.objectContaining({ running: 'success' }) },
                    { key: 'Type', value: 't3.micro' },
                    { key: 'Availability Zone', value: 'us-east-1a' },
                    { key: 'Public IP', value: '1.2.3.4' },
                    { key: 'Private IP', value: '10.0.0.1' },
                    { key: 'Launch Time', value: '2024-03-01T08:00:00.000Z', type: 'datetime' },
                    { key: 'Security Groups', value: 'sg-1 (default)' },
                ],
            },
            {
                type: 'actions',
                items: [
                    { label: 'Stop', command: 'aws ec2 stop i-1', tone: 'error' },
                    { label: 'Reboot', command: 'aws ec2 reboot i-1' },
                ],
            },
        ]);
        handlers.DescribeInstancesCommand = () => ({ Reservations: [] });
        const missing = await v2('aws ec2 describe i-9');
        expect(missing.exitCode).toBe(1);
        expect(blocks(missing)).toEqual([{ type: 'text', value: 'Error: Instance "i-9" not found.', style: 'error' }]);
    });

    it('start and reboot: no confirm; reboot --dry-run', async () => {
        handlers.StartInstancesCommand = () => ({});
        handlers.RebootInstancesCommand = () => ({});
        const start = await v2('aws ec2 start i-1');
        expect(start.exitCode).toBe(0);
        expect(progress(start)[0].label).toBe('Starting instance i-1 ...');
        expect(blocks(start)).toEqual([{ type: 'text', value: 'Starting instance i-1... done', style: 'success' }]);
        expect(blocks(await v2('aws ec2 reboot i-1'))).toEqual([{ type: 'text', value: 'Rebooting instance i-1... done', style: 'success' }]);
        expect((await v2('aws ec2 reboot i-1 --dry-run')).plain).toBe('[DRY RUN] Would reboot instance i-1');
        handlers.StartInstancesCommand = () => {
            throw new Error('IncorrectInstanceState');
        };
        expect((await v2('aws ec2 start i-1')).plain).toBe('Starting instance i-1 ...\nError: Failed to start instance: IncorrectInstanceState');
    });

    it('stop: confirm (declined, --yes, not interactive), dry run', async () => {
        handlers.StopInstancesCommand = () => ({});
        const declined = await runStreaming(['ec2', 'stop'], 'i-1', {}, { value: false });
        expect(declined.prompts[0]).toEqual({ id: 'p1', kind: 'confirm', message: 'Stop instance i-1?' });
        expect(declined.written).toEqual([{ type: 'text', value: 'Not stopped.', style: 'info' }]);
        const noAnswer = await v2('aws ec2 stop i-1');
        expect(noAnswer.exitCode).toBe(1);
        expect(noAnswer.plain).toBe('This command needs an answer (Stop instance i-1?). Run it in an interactive terminal, or pass --yes');
        expect(sent).toEqual([]);
        const yes = await v2('aws ec2 stop i-1 --yes');
        expect(blocks(yes)).toEqual([{ type: 'text', value: 'Stopping instance i-1... done', style: 'success' }]);
        expect((await v2('aws ec2 stop i-1 --dry-run')).plain).toBe('[DRY RUN] Would stop instance i-1');
    });

    it('sg list: a table', async () => {
        handlers.DescribeSecurityGroupsCommand = () => ({ SecurityGroups: [{ GroupId: 'sg-1', GroupName: 'default', VpcId: 'vpc-1', Description: 'd' }] });
        const res = await v2('aws ec2 sg list');
        expect(columns(res)).toEqual([
            ['Group ID', 'groupId', 'code'],
            ['Group Name', 'groupName', 'text'],
            ['VPC ID', 'vpcId', 'code'],
            ['Description', 'description', 'text'],
        ]);
        expect(table(res).rows).toEqual([['sg-1', 'default', 'vpc-1', 'd']]);
        handlers.DescribeSecurityGroupsCommand = () => ({ SecurityGroups: [] });
        expect((await v2('aws ec2 sg list')).plain).toBe('Listing security groups ...\nNo security groups found.');
    });
});

describe('aws output: lambda', () => {
    it('list: Memory in bytes, Last Modified ISO; json unchanged', async () => {
        const functions = [{ FunctionName: 'fn', Runtime: 'nodejs20.x', MemorySize: 128, LastModified: '2024-01-15T10:00:00.000+0000' }];
        handlers.ListFunctionsCommand = () => ({ Functions: functions });
        const res = await v2('aws lambda list');
        expect(columns(res)).toEqual([
            ['Name', 'name', 'text'],
            ['Runtime', 'runtime', 'text'],
            ['Memory', 'memory', 'bytes'],
            ['Last Modified', 'lastModified', 'datetime'],
        ]);
        expect(table(res).rows).toEqual([['fn', 'nodejs20.x', 134217728, '2024-01-15T10:00:00.000Z']]);
        expect(table(res).rowCommands).toEqual(['aws lambda logs fn']);
        expect(res.plain).toContain('fn | nodejs20.x | 128.0 MB | 2024-01-15T10:00:00.000Z');
        expect((await v2('aws lambda list --output json')).body.outputs).toEqual([{ type: 'json', value: functions }]);
        expect((await v2('aws lambda list --output text')).plain).toBe('fn\tnodejs20.x\t128\t2024-01-15T10:00:00.000+0000');
    });

    it('invoke: the json result; a function error', async () => {
        handlers.InvokeCommand = (input) => {
            expect(new TextDecoder().decode(input.Payload)).toBe('{"a":1}');
            return { StatusCode: 200, ExecutedVersion: '$LATEST', Payload: new TextEncoder().encode('{"ok":true}') };
        };
        const res = await v2(`aws lambda invoke fn --payload '{"a":1}'`);
        expect(res.exitCode).toBe(0);
        expect(blocks(res)).toEqual([{ type: 'json', value: { StatusCode: 200, ExecutedVersion: '$LATEST', Result: { ok: true } } }]);
        handlers.InvokeCommand = () => ({ StatusCode: 200, FunctionError: 'Unhandled', Payload: new TextEncoder().encode('boom') });
        const failed = await v2('aws lambda invoke fn');
        expect(failed.exitCode).toBe(1);
        expect(blocks(failed)).toEqual([{ type: 'text', value: 'Error: Function error (Unhandled): boom', style: 'error' }]);
    });

    it('logs: a table Time, Message; bad --limit; empty', async () => {
        handlers.FilterLogEventsCommand = (input) => {
            expect(input).toEqual({ logGroupName: '/aws/lambda/fn', limit: 50 });
            return { events: [{ timestamp: Date.UTC(2024, 0, 1, 12), message: 'START\n' }] };
        };
        const res = await v2('aws lambda logs fn');
        expect(columns(res)).toEqual([
            ['Time', 'time', 'datetime'],
            ['Message', 'message', 'text'],
        ]);
        expect(table(res).rows).toEqual([['2024-01-01T12:00:00.000Z', 'START']]);
        expect((await v2('aws lambda logs fn --limit 0')).plain).toBe('Error: --limit must be a positive number.');
        handlers.FilterLogEventsCommand = () => ({ events: [] });
        expect(blocks(await v2('aws lambda logs fn'))).toEqual([{ type: 'text', value: 'No log events found for /aws/lambda/fn.', style: 'info' }]);
    });
});

describe('aws output: cloudwatch', () => {
    it('alarms: State status (OK success, ALARM error, INSUFFICIENT_DATA muted)', async () => {
        handlers.DescribeAlarmsCommand = () => ({ MetricAlarms: [{ AlarmName: 'cpu', StateValue: 'ALARM', MetricName: 'CPUUtilization', Namespace: 'AWS/EC2' }] });
        const res = await v2('aws cloudwatch alarms');
        expect(columns(res)).toEqual([
            ['Name', 'name', 'text'],
            ['State', 'state', 'status'],
            ['Metric', 'metric', 'text'],
            ['Namespace', 'namespace', 'text'],
        ]);
        expect(table(res).columns[1].tones).toEqual({ OK: 'success', ALARM: 'error', INSUFFICIENT_DATA: 'muted' });
        expect(table(res).rowCommands).toEqual(['aws cloudwatch metrics AWS/EC2']);
        expect((await v2('aws cloudwatch alarms --output text')).plain).toBe('cpu\tALARM\tCPUUtilization\tAWS/EC2');
    });

    it('logs: a table; --filter and --limit reach the SDK', async () => {
        handlers.FilterLogEventsCommand = (input) => {
            expect(input).toEqual({ logGroupName: 'app', filterPattern: 'ERROR', limit: 5 });
            return { events: [{ timestamp: Date.UTC(2024, 0, 1), message: 'ERROR x' }] };
        };
        const res = await v2('aws cloudwatch logs app --filter ERROR --limit 5');
        expect(table(res).rows).toEqual([['2024-01-01T00:00:00.000Z', 'ERROR x']]);
        handlers.FilterLogEventsCommand = () => ({ events: [] });
        expect(blocks(await v2('aws cloudwatch logs app'))).toEqual([{ type: 'text', value: 'No log events found.', style: 'info' }]);
    });

    it('metrics: Dimensions as tags; error', async () => {
        handlers.ListMetricsCommand = () => ({ Metrics: [{ MetricName: 'CPUUtilization', Dimensions: [{ Name: 'InstanceId', Value: 'i-1' }] }] });
        const res = await v2('aws cloudwatch metrics AWS/EC2');
        expect(columns(res)).toEqual([
            ['Metric', 'metric', 'text'],
            ['Dimensions', 'dimensions', 'tags'],
        ]);
        expect(table(res).rows).toEqual([['CPUUtilization', ['InstanceId=i-1']]]);
        expect((await v2('aws cloudwatch metrics AWS/EC2 --output text')).plain).toBe('CPUUtilization\tInstanceId=i-1');
        handlers.ListMetricsCommand = () => {
            throw new Error('Throttling');
        };
        expect(blocks(await v2('aws cloudwatch metrics AWS/EC2'))).toEqual([{ type: 'text', value: 'Error: Failed to list metrics: Throttling', style: 'error' }]);
    });
});

describe('aws output: sns', () => {
    const arn = 'arn:aws:sns:us-east-1:123:orders';

    it('topics: Name, Topic ARN; rows open the subscriptions; json and text unchanged', async () => {
        handlers.ListTopicsCommand = () => ({ Topics: [{ TopicArn: arn }] });
        const res = await v2('aws sns topics');
        expect(columns(res)).toEqual([
            ['Name', 'name', 'text'],
            ['Topic ARN', 'topicArn', 'code'],
        ]);
        expect(table(res).rows).toEqual([['orders', arn]]);
        expect(table(res).rowCommands).toEqual([`aws sns subscriptions ${arn}`]);
        expect((await v2('aws sns topics --output json')).body.outputs).toEqual([{ type: 'json', value: [{ TopicArn: arn }] }]);
        expect((await v2('aws sns topics --output text')).body.outputs).toEqual([{ type: 'list', items: [arn] }]);
    });

    it('publish: success, no confirm; --message required', async () => {
        handlers.PublishCommand = () => ({ MessageId: 'm-1' });
        expect(blocks(await v2(`aws sns publish ${arn} --message hi`))).toEqual([
            { type: 'text', value: 'Message published successfully. MessageId: m-1', style: 'success' },
        ]);
        expect((await v2(`aws sns publish ${arn}`)).plain).toBe('Error: --message is required. Usage: sns publish <topic-arn> --message <message>');
    });

    it('subscriptions: all, or by topic', async () => {
        const subs = [{ SubscriptionArn: `${arn}:1`, Protocol: 'email', Endpoint: 'a@x.io', TopicArn: arn }];
        handlers.ListSubscriptionsCommand = () => ({ Subscriptions: subs });
        handlers.ListSubscriptionsByTopicCommand = () => ({ Subscriptions: [] });
        const res = await v2('aws sns subscriptions');
        expect(columns(res)).toEqual([
            ['Subscription ARN', 'subscriptionArn', 'code'],
            ['Protocol', 'protocol', 'text'],
            ['Endpoint', 'endpoint', 'text'],
            ['Topic ARN', 'topicArn', 'code'],
        ]);
        expect(table(res).rows).toEqual([[`${arn}:1`, 'email', 'a@x.io', arn]]);
        expect(blocks(await v2(`aws sns subscriptions ${arn}`))).toEqual([{ type: 'text', value: 'No SNS subscriptions found.', style: 'info' }]);
    });
});

describe('aws output: sqs', () => {
    const url = 'https://sqs.us-east-1.amazonaws.com/123/jobs';

    it('list: Name, URL; text and json unchanged', async () => {
        handlers.ListQueuesCommand = () => ({ QueueUrls: [url] });
        const res = await v2('aws sqs list');
        expect(columns(res)).toEqual([
            ['Name', 'name', 'text'],
            ['URL', 'url', 'code'],
        ]);
        expect(table(res).rows).toEqual([['jobs', url]]);
        expect((await v2('aws sqs list --output json')).body.outputs).toEqual([{ type: 'json', value: [url] }]);
        expect((await v2('aws sqs list --output text')).body.outputs).toEqual([{ type: 'list', items: [url] }]);
    });

    it('send: success, no confirm', async () => {
        handlers.SendMessageCommand = () => ({ MessageId: 'id-1' });
        expect(blocks(await v2(`aws sqs send ${url} --message hello`))).toEqual([
            { type: 'text', value: 'Message sent successfully. MessageId: id-1', style: 'success' },
        ]);
    });

    it('receive: a table Message ID, Body; --output json the messages as before', async () => {
        const messages = [{ MessageId: 'm1', Body: 'hello', ReceiptHandle: 'r' }];
        handlers.ReceiveMessageCommand = (input) => {
            expect(input).toEqual({ QueueUrl: url, MaxNumberOfMessages: 3 });
            return { Messages: messages };
        };
        const res = await v2(`aws sqs receive ${url} --max 3`);
        expect(columns(res)).toEqual([
            ['Message ID', 'messageId', 'code'],
            ['Body', 'body', 'text'],
        ]);
        expect(table(res).rows).toEqual([['m1', 'hello']]);
        expect((await v2(`aws sqs receive ${url} --max 3 --output json`)).body.outputs).toEqual([{ type: 'json', value: messages }]);
        handlers.ReceiveMessageCommand = () => ({ Messages: [] });
        expect(blocks(await v2(`aws sqs receive ${url}`))).toEqual([{ type: 'text', value: 'No messages available in the queue.', style: 'info' }]);
    });

    it('purge: confirm (declined, --yes, -y, not interactive), dry run', async () => {
        handlers.PurgeQueueCommand = () => ({});
        const declined = await runStreaming(['sqs', 'purge'], url, {}, { value: false });
        expect(declined.prompts[0].message).toBe(`Purge all messages from ${url}?`);
        expect(declined.written).toEqual([{ type: 'text', value: 'Not purged.', style: 'info' }]);
        const noAnswer = await v2(`aws sqs purge ${url}`);
        expect(noAnswer.exitCode).toBe(1);
        expect(noAnswer.plain).toBe(`This command needs an answer (Purge all messages from ${url}?). Run it in an interactive terminal, or pass --yes`);
        expect(sent).toEqual([]);
        expect(blocks(await v2(`aws sqs purge ${url} --yes`))).toEqual([{ type: 'text', value: `Queue purged successfully: ${url}`, style: 'success' }]);
        expect((await v2(`aws sqs purge ${url} -y`)).exitCode).toBe(0);
        expect((await v2(`aws sqs purge ${url} --dry-run`)).plain).toBe(`[dry-run] Would purge all messages from queue: ${url}`);
    });
});

describe('aws output: ecs', () => {
    it('clusters: Status status, counts as numbers, rows open the services', async () => {
        handlers.ListClustersCommand = () => ({ clusterArns: ['arn:c1'] });
        handlers.DescribeClustersCommand = () => ({ clusters: [{ clusterName: 'c1', status: 'ACTIVE', runningTasksCount: 2, pendingTasksCount: 0 }] });
        const res = await v2('aws ecs clusters');
        expect(progress(res)).toHaveLength(1);
        expect(columns(res)).toEqual([
            ['Cluster Name', 'clusterName', 'text'],
            ['Status', 'status', 'status'],
            ['Running Tasks', 'runningTasks', 'number'],
            ['Pending Tasks', 'pendingTasks', 'number'],
        ]);
        expect(table(res).rows).toEqual([['c1', 'ACTIVE', 2, 0]]);
        expect(table(res).rowCommands).toEqual(['aws ecs services c1']);
        expect((await v2('aws ecs clusters --output text')).plain).toBe('c1\tACTIVE\t2\t0');
        handlers.ListClustersCommand = () => ({ clusterArns: [] });
        expect(blocks(await v2('aws ecs clusters'))).toEqual([{ type: 'text', value: 'No ECS clusters found.', style: 'info' }]);
    });

    it('services: a table and an action Tasks', async () => {
        handlers.ListServicesCommand = () => ({ serviceArns: ['arn:s1'] });
        handlers.DescribeServicesCommand = () => ({ services: [{ serviceName: 'api', status: 'ACTIVE', desiredCount: 2, runningCount: 1, pendingCount: 1 }] });
        const res = await v2('aws ecs services c1');
        expect(columns(res)).toEqual([
            ['Service Name', 'serviceName', 'text'],
            ['Status', 'status', 'status'],
            ['Desired', 'desired', 'number'],
            ['Running', 'running', 'number'],
            ['Pending', 'pending', 'number'],
        ]);
        expect(blocks(res).at(-1)).toEqual({ type: 'actions', items: [{ label: 'Tasks', command: 'aws ecs tasks c1' }] });
        expect((await v2('aws ecs services c1 --output json')).body.outputs).toEqual([
            { type: 'json', value: [{ serviceName: 'api', status: 'ACTIVE', desiredCount: 2, runningCount: 1, pendingCount: 1 }] },
        ]);
    });

    it('tasks: Task ID, Status, Definition, Started (datetime); error', async () => {
        handlers.ListTasksCommand = () => ({ taskArns: ['arn:aws:ecs:x:task/c1/abc'] });
        handlers.DescribeTasksCommand = () => ({
            tasks: [{ taskArn: 'arn:aws:ecs:x:task/c1/abc', lastStatus: 'RUNNING', taskDefinitionArn: 'arn:td/api:3', startedAt: new Date('2024-05-01T00:00:00Z') }],
        });
        const res = await v2('aws ecs tasks c1');
        expect(columns(res)).toEqual([
            ['Task ID', 'taskId', 'code'],
            ['Status', 'status', 'status'],
            ['Definition', 'definition', 'text'],
            ['Started', 'started', 'datetime'],
        ]);
        expect(table(res).rows).toEqual([['abc', 'RUNNING', 'api:3', '2024-05-01T00:00:00.000Z']]);
        handlers.ListTasksCommand = () => {
            throw new Error('ClusterNotFoundException');
        };
        expect(blocks(await v2('aws ecs tasks c1'))).toEqual([{ type: 'text', value: 'Error: Failed to list ECS tasks: ClusterNotFoundException', style: 'error' }]);
    });
});

describe('aws output: dynamodb', () => {
    it('tables: a table Table, rows open describe; text and json unchanged', async () => {
        handlers.ListTablesCommand = () => ({ TableNames: ['users'] });
        const res = await v2('aws dynamodb tables');
        expect(columns(res)).toEqual([['Table', 'table', 'text']]);
        expect(table(res).rowCommands).toEqual(['aws dynamodb describe users']);
        expect((await v2('aws dynamodb tables --output json')).body.outputs).toEqual([{ type: 'json', value: ['users'] }]);
        expect((await v2('aws dynamodb tables --output text')).body.outputs).toEqual([{ type: 'list', items: ['users'] }]);
    });

    it('describe: heading, typed key-value, action Scan', async () => {
        handlers.DescribeTableCommand = () => ({
            Table: {
                TableName: 'users',
                TableStatus: 'ACTIVE',
                ItemCount: 10,
                TableSizeBytes: 2048,
                KeySchema: [{ AttributeName: 'id', KeyType: 'HASH' }],
                CreationDateTime: new Date('2024-01-01T00:00:00Z'),
            },
        });
        const res = await v2('aws dynamodb describe users');
        expect(blocks(res)).toEqual([
            { type: 'heading', text: 'users', icon: 'db' },
            {
                type: 'key-value',
                entries: [
                    { key: 'TableName', value: 'users' },
                    { key: 'TableStatus', value: 'ACTIVE', type: 'status', tones: expect.objectContaining({ ACTIVE: 'success', CREATING: 'warning' }) },
                    { key: 'ItemCount', value: 10, type: 'number' },
                    { key: 'TableSizeBytes', value: 2048, type: 'bytes' },
                    { key: 'KeySchema', value: 'id (HASH)' },
                    { key: 'CreationDateTime', value: '2024-01-01T00:00:00.000Z', type: 'datetime' },
                ],
            },
            { type: 'actions', items: [{ label: 'Scan', command: 'aws dynamodb scan users' }] },
        ]);
        expect(res.plain).toContain('ItemCount: 10\nTableSizeBytes: 2.0 KB');
    });

    it('scan and query: the items as a json block', async () => {
        const items = [{ id: { S: '1' } }];
        handlers.ScanCommand = (input) => {
            expect(input).toEqual({ TableName: 'users', Limit: 25 });
            return { Items: items };
        };
        handlers.QueryCommand = () => ({ Items: items });
        expect(blocks(await v2('aws dynamodb scan users'))).toEqual([{ type: 'json', value: items }]);
        expect(blocks(await v2(`aws dynamodb query users --key "id = :id"`))).toEqual([{ type: 'json', value: items }]);
        expect((await v2('aws dynamodb query users')).plain).toBe(
            'Error: --key (KeyConditionExpression) is required. Usage: dynamodb query <table-name> --key <expression>',
        );
        handlers.ScanCommand = () => {
            throw new Error('ResourceNotFoundException');
        };
        expect(blocks(await v2('aws dynamodb scan users'))).toEqual([
            { type: 'text', value: 'Error: Failed to scan DynamoDB table: ResourceNotFoundException', style: 'error' },
        ]);
    });
});

describe('aws output: iam', () => {
    it('users, roles, policies: typed tables', async () => {
        const created = new Date('2023-07-01T09:00:00Z');
        handlers.ListUsersCommand = () => ({ Users: [{ UserName: 'ana', UserId: 'AID1', Arn: 'arn:u', CreateDate: created }] });
        handlers.ListRolesCommand = () => ({ Roles: [{ RoleName: 'r', RoleId: 'ARO1', Arn: 'arn:r', CreateDate: created }] });
        handlers.ListPoliciesCommand = (input) => {
            expect(input).toEqual({ Scope: 'Local' });
            return { Policies: [{ PolicyName: 'p', Arn: 'arn:p', AttachmentCount: 3 }] };
        };
        const users = await v2('aws iam users');
        expect(columns(users)).toEqual([
            ['User Name', 'userName', 'text'],
            ['User ID', 'userId', 'code'],
            ['ARN', 'arn', 'code'],
            ['Created', 'created', 'datetime'],
        ]);
        expect(table(users).rows).toEqual([['ana', 'AID1', 'arn:u', '2023-07-01T09:00:00.000Z']]);
        expect((await v2('aws iam users --output text')).plain).toBe('ana\tAID1\tarn:u\t2023-07-01');
        const roles = await v2('aws iam roles');
        expect(columns(roles)).toEqual([
            ['Role Name', 'roleName', 'text'],
            ['Role ID', 'roleId', 'code'],
            ['ARN', 'arn', 'code'],
            ['Created', 'created', 'datetime'],
        ]);
        const policies = await v2('aws iam policies');
        expect(columns(policies)).toEqual([
            ['Policy Name', 'policyName', 'text'],
            ['ARN', 'arn', 'code'],
            ['Attachments', 'attachments', 'number'],
        ]);
        expect(table(policies).rows).toEqual([['p', 'arn:p', 3]]);
        expect((await v2('aws iam policies --output json')).plain).toBe(JSON.stringify([{ PolicyName: 'p', Arn: 'arn:p', AttachmentCount: 3 }], null, 2));
    });

    it('empty lists and errors', async () => {
        handlers.ListUsersCommand = () => ({ Users: [] });
        handlers.ListRolesCommand = () => {
            throw new Error('AccessDenied');
        };
        expect(blocks(await v2('aws iam users'))).toEqual([{ type: 'text', value: 'No IAM users found.', style: 'info' }]);
        const err = await v2('aws iam roles');
        expect(err.exitCode).toBe(1);
        expect(renderOutputText(blocks(err))).toBe('Error: Failed to list IAM roles: AccessDenied');
    });
});
