import {
    CliCommandProcessor,
    CliCommandParameterDescriptor,
    CliProcessCommand,
    ICliCommandProcessor,
    ICliOutput,
} from '@qodalis/cli-server-node';

/** `a <op> b = result` as one text, or the error (exit 1) when --a or --b is not a number. */
function writeResult(command: CliProcessCommand, out: ICliOutput, op: string, fn: (a: number, b: number) => number): number {
    const a = Number(command.args?.a);
    const b = Number(command.args?.b);

    if (isNaN(a) || isNaN(b)) {
        out.error('Error: --a and --b must be numbers');
        return 1;
    }

    out.text(`${a} ${op} ${b} = ${fn(a, b)}`);
    return 0;
}

class CliMathAddProcessor extends CliCommandProcessor {
    command = 'add';
    description = 'Adds two numbers';

    parameters = [
        new CliCommandParameterDescriptor('a', 'First number', true, 'number'),
        new CliCommandParameterDescriptor('b', 'Second number', true, 'number'),
    ];

    /** Output v2: one text `<a> + <b> = <sum>`. */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return writeResult(command, out, '+', (a, b) => a + b);
    }
}

class CliMathMultiplyProcessor extends CliCommandProcessor {
    command = 'multiply';
    description = 'Multiplies two numbers';

    parameters = [
        new CliCommandParameterDescriptor('a', 'First number', true, 'number'),
        new CliCommandParameterDescriptor('b', 'Second number', true, 'number'),
    ];

    /** Output v2: one text `<a> * <b> = <product>`. */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return writeResult(command, out, '*', (a, b) => a * b);
    }
}

export class CliMathCommandProcessor extends CliCommandProcessor {
    command = 'math';
    description = 'Performs basic math operations';
    allowUnlistedCommands = false;

    processors: ICliCommandProcessor[] = [
        new CliMathAddProcessor(),
        new CliMathMultiplyProcessor(),
    ];

    /** `math` alone: the usage as an error (exit 1). */
    async handleOutputAsync(_command: CliProcessCommand, out: ICliOutput): Promise<number> {
        out.error('Error: usage: math add|multiply --a <number> --b <number>');
        return 1;
    }
}
