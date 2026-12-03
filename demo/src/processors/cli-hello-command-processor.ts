import { CliCommandProcessor, CliCommandParameterDescriptor, CliProcessCommand, ICliOutput, getPositionalText } from '@qodalis/cli-server-node';

export class CliHelloCommandProcessor extends CliCommandProcessor {
    command = 'hello';
    acceptsValue = true;
    description = 'Greets the user';

    parameters = [
        new CliCommandParameterDescriptor('name', 'Name to greet', false, 'string', ['-n'], 'World'),
    ];

    /** Output v2: one text `Hello, <name>!`. */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        const name = command.args?.name?.toString() ?? (getPositionalText(command) || 'World');
        out.text(`Hello, ${name}!`);
        return 0;
    }
}
