import crypto from 'crypto';
import { CliCommandProcessor, CliCommandParameterDescriptor, CliProcessCommand, ICliOutput, getPositionalText } from '@qodalis/cli-server-node';

const SUPPORTED_ALGORITHMS = ['md5', 'sha1', 'sha256', 'sha512'];

/** Command processor that computes cryptographic hashes (md5, sha1, sha256, sha512) of input text. */
export class CliHashCommandProcessor extends CliCommandProcessor {
    command = 'hash';
    description = 'Computes hash of the input text';
    examples = [
        { command: 'hash hello', description: 'SHA-256 digest of hello' },
        { command: 'hash hello --algorithm md5', description: 'MD5 digest of hello' },
    ];
    documentation =
        'Computes a digest of the text on the server and prints it in hexadecimal. The default algorithm is sha256.';
    acceptsValue = true;
    parameters = [
        new CliCommandParameterDescriptor(
            'algorithm',
            `Hash algorithm (${SUPPORTED_ALGORITHMS.join(', ')})`,
            false,
            'string',
            ['-a'],
            'sha256',
            SUPPORTED_ALGORITHMS,
        ),
    ];

    /** Output v2: one text `<algorithm>: <hex digest>`; usage and unknown algorithms are errors (exit 1). */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        const text = getPositionalText(command);
        if (!text) {
            out.error('Error: usage: hash <text> [--algorithm sha256]');
            return 1;
        }

        const algo = ((command.args?.algorithm as string) ?? 'sha256').toLowerCase();
        if (!SUPPORTED_ALGORITHMS.includes(algo)) {
            out.error(`Error: unsupported algorithm: ${algo}. Supported: ${SUPPORTED_ALGORITHMS.join(', ')}`);
            return 1;
        }

        const digest = crypto.createHash(algo).update(text, 'utf8').digest('hex');
        out.text(`${algo}: ${digest}`);
        return 0;
    }
}
