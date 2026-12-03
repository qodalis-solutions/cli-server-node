import { CliCommandProcessor, CliProcessCommand, ICliCommandProcessor, ICliOutput, getPositionalText } from '@qodalis/cli-server-node';

/** Sub-processor that encodes text to Base64. */
class Base64EncodeProcessor extends CliCommandProcessor {
    command = 'encode';
    description = 'Encodes text to Base64';
    aliases = ['enc'];
    examples = [
        { command: 'base64 encode hello', description: 'Prints aGVsbG8=' },
    ];
    acceptsValue = true;

    /** Output v2: one text, the Base64; no text is an error (exit 1). */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        const text = getPositionalText(command);
        if (!text) {
            out.error('Error: usage: base64 encode <text>');
            return 1;
        }
        out.text(Buffer.from(text, 'utf8').toString('base64'));
        return 0;
    }
}

/** Sub-processor that decodes Base64 to text. */
class Base64DecodeProcessor extends CliCommandProcessor {
    command = 'decode';
    description = 'Decodes Base64 to text';
    aliases = ['dec'];
    examples = [
        { command: 'base64 decode aGVsbG8=', description: 'Prints hello' },
    ];
    acceptsValue = true;

    /** Output v2: one text, the decoded UTF-8; no text is an error (exit 1). */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        const text = getPositionalText(command);
        if (!text) {
            out.error('Error: usage: base64 decode <base64string>');
            return 1;
        }
        try {
            out.text(Buffer.from(text, 'base64').toString('utf8'));
            return 0;
        } catch {
            out.error('Error: Invalid Base64 input');
            return 1;
        }
    }
}

/** Command processor for Base64 encoding and decoding with `encode` and `decode` sub-commands. */
export class CliBase64CommandProcessor extends CliCommandProcessor {
    command = 'base64';
    description = 'Encodes or decodes Base64 text';
    aliases = ['b64'];
    examples = [
        { command: 'base64 encode hello', description: 'Prints aGVsbG8=' },
        { command: 'base64 decode aGVsbG8=', description: 'Prints hello' },
    ];
    documentation =
        'Encodes text to Base64 or decodes Base64 back to text (UTF-8), on the server.';
    allowUnlistedCommands = false;
    processors: ICliCommandProcessor[] = [new Base64EncodeProcessor(), new Base64DecodeProcessor()];

    /** `base64` alone: the usage as an error (exit 1). */
    async handleOutputAsync(_command: CliProcessCommand, out: ICliOutput): Promise<number> {
        out.error('Error: usage: base64 encode|decode <text>');
        return 1;
    }
}
