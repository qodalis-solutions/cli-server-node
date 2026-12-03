import { CliCommandProcessor, CliProcessCommand, ICliOutput } from '@qodalis/cli-server-node';
import os from 'os';

export class CliStatusCommandProcessor extends CliCommandProcessor {
    command = 'status';
    description = 'Shows server status information';

    /** Output v2: a key-value Server (status Running), Uptime (duration, ms of the process), OS, Node. */
    async handleOutputAsync(_command: CliProcessCommand, out: ICliOutput): Promise<number> {
        out.keyValue([
            { key: 'Server', value: 'Running', type: 'status', tones: { Running: 'success' } },
            { key: 'Uptime', value: Math.floor(process.uptime() * 1000), type: 'duration' },
            { key: 'OS', value: `${os.type()} ${os.release()}` },
            { key: 'Node', value: process.version },
        ]);
        return 0;
    }
}
