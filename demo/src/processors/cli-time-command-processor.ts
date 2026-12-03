import { CliCommandProcessor, CliCommandParameterDescriptor, CliProcessCommand, ICliOutput } from '@qodalis/cli-server-node';

export class CliTimeCommandProcessor extends CliCommandProcessor {
    command = 'time';
    description = 'Shows the current server date and time';

    parameters = [
        new CliCommandParameterDescriptor('utc', 'Show time in UTC', false, 'boolean'),
        new CliCommandParameterDescriptor('format', 'Date/time format string', false, 'string', ['-f'], 'yyyy-MM-dd HH:mm:ss'),
    ];

    /** Output v2: one text, `UTC: <ISO 8601>` with --utc, else `Local: <locale date and time>`. */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        const useUtc = 'utc' in (command.args ?? {});
        const now = new Date();
        out.text(useUtc ? `UTC: ${now.toISOString()}` : `Local: ${now.toLocaleString()}`);
        return 0;
    }
}
