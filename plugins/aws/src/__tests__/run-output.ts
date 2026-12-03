import {
    CliCollectingOutput,
    runCliOutputMethod,
    type CliProcessCommand,
    type CliStructuredOutput,
    type ICliCommandProcessor,
} from '@qodalis/cli-server-abstractions';

/** Runs a processor's output method as a v1 client (not interactive): its exit code and the v1 blocks. */
export async function runOutput(processor: ICliCommandProcessor, command: CliProcessCommand): Promise<{ exitCode: number; outputs: CliStructuredOutput[] }> {
    const out = new CliCollectingOutput({ version: 1, command });
    const exitCode = await runCliOutputMethod(() => processor.handleOutputAsync!(command, out), out);
    return { exitCode, outputs: out.blocks as CliStructuredOutput[] };
}
