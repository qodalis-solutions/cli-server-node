import os from 'os';
import { CliCommandProcessor, CliProcessCommand, ICliOutput } from '@qodalis/cli-server-node';

const startTime = Date.now();

/** Command processor that displays detailed system information (hostname, OS, CPU, memory, uptime). */
export class CliSystemCommandProcessor extends CliCommandProcessor {
    command = 'system';
    description = 'Shows server system information';
    examples = [
        { command: 'system', description: 'Operating system, CPU and memory of the server' },
    ];
    documentation =
        'Shows the operating system, CPU, memory and runtime of the machine the server runs on.';

    /**
     * Output v2: a key-value Hostname, OS, Architecture, CPU cores (number), Memory free and Memory total (bytes),
     * Node.js, Server uptime (duration, ms since the module loaded).
     */
    async handleOutputAsync(_command: CliProcessCommand, out: ICliOutput): Promise<number> {
        out.keyValue([
            { key: 'Hostname', value: os.hostname() },
            { key: 'OS', value: `${os.type()} ${os.release()}` },
            { key: 'Architecture', value: os.arch() },
            { key: 'CPU cores', value: os.cpus().length, type: 'number' },
            { key: 'Memory free', value: os.freemem(), type: 'bytes' },
            { key: 'Memory total', value: os.totalmem(), type: 'bytes' },
            { key: 'Node.js', value: process.version },
            { key: 'Server uptime', value: Date.now() - startTime, type: 'duration' },
        ]);
        return 0;
    }
}
