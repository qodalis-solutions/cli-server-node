import { Router } from 'express';
import { version as PACKAGE_VERSION } from '../../package.json';
import * as os from 'os';
import { CliStructuredOutput, ICliCommandProcessor, isStreamCapable } from '../abstractions';
import {
    CLI_OUTPUT_VERSION,
    CliOutputBlock,
    CliStreamingOutput,
    hasOutputMethod,
    runCliOutputMethod,
} from '@qodalis/cli-server-abstractions';
import { CliPromptStreams, CliPromptStream } from '../services/cli-prompt-streams';
import { requestOutputVersion } from '../services/cli-command-executor-service';
import { CliServerCommandDescriptor, CliServerCommandParameterDescriptorDto } from '../models';
import { ICliCommandRegistry, ICliCommandExecutorService, CliOutputLimits, DEFAULT_MAX_TABLE_ROWS, CliCommandUsageStats } from '../services';
import { publishCommandExecuted } from '../services/cli-command-events';
import { matchesText, pageOf, readPaging, sendPagingError, type ICliEventBus } from '@qodalis/cli-server-abstractions';
import { createLogger } from '../utils/logger';
import { CapabilitiesOptions, resolveShellCapabilities } from './cli-version-controller';

const logger = createLogger('CliController');
/** The server's package version (every server package shares one). */
const SERVER_VERSION: string = PACKAGE_VERSION;

/** Options of {@link createCliController}. */
export interface CliControllerOptions extends CapabilitiesOptions {
    /** Publishes `command:executed` after each `/execute` and `/execute/stream`. */
    eventBus?: ICliEventBus;
    /**
     * The interactive streams (prompts) answered by `POST /execute/stream/answer`. Share one between the routers of
     * a server (`createCliServer` does); a new one (with {@link promptTimeoutSeconds}) when absent.
     */
    prompts?: CliPromptStreams;
    /** How long a prompt waits for its answer before it is cancelled (default 300). Ignored with {@link prompts}. */
    promptTimeoutSeconds?: number;
}

/**
 * Creates an Express router for the v1 CLI API with version, capabilities, commands, and execute endpoints.
 * @param registry - Command registry to list available processors.
 * @param executor - Service that dispatches commands to processors.
 * @returns Configured Express router.
 */
export function createCliController(
    registry: ICliCommandRegistry,
    executor: ICliCommandExecutorService,
    options?: CliControllerOptions,
): Router {
    const router = Router();
    // Executors without counters (custom implementations) get their own
    const usage = executor.usage ?? new CliCommandUsageStats();
    const prompts = options?.prompts ?? new CliPromptStreams(options?.promptTimeoutSeconds);

    router.get('/version', (_req, res) => {
        res.json({ version: SERVER_VERSION });
    });

    router.get('/capabilities', (_req, res) => {
        const detectedOs = os.platform() === 'win32'
            ? 'win32'
            : os.platform() === 'darwin'
                ? 'darwin'
                : 'linux';

        const shell = os.platform() === 'win32' ? 'powershell' : 'bash';
        const shellPath = os.platform() === 'win32'
            ? 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'
            : '/bin/bash';

        res.json({
            ...resolveShellCapabilities(options),
            ...(options?.extraCapabilities?.() ?? {}),
            os: detectedOs,
            shellPath,
            version: SERVER_VERSION,
            streaming: true,
            outputVersion: CLI_OUTPUT_VERSION,
            prompts: true,
            sessions: true,
        });
    });

    router.get('/commands', (req, res) => {
        // A command added by a module is listed under the module's name unless it names a module itself
        const descriptors = registry.processors.map((p) => {
            const descriptor = mapToDescriptor(p);
            const module = descriptor.module ?? registry.moduleOf?.(p);
            return module ? { ...descriptor, module } : descriptor;
        });
        let paging;
        try {
            paging = readPaging(req.query);
        } catch (err) {
            if (sendPagingError(err, res)) return;
            throw err;
        }
        const q = req.query.q;
        // Without `page` the answer is the array as before (the web CLI's plugins read it)
        const filtered = typeof q === 'string' && q ? descriptors.filter((d) => matchesText(q, d.command, d.description, d.module, ...(d.aliases ?? []), ...(d.requiredPermissions ?? []))) : descriptors;
        if (!paging) {
            res.json(filtered);
            return;
        }
        res.json(pageOf([...filtered].sort((a, b) => (a.command < b.command ? -1 : a.command > b.command ? 1 : 0)), paging));
    });

    // An exact path: never taken for a command named "stats"
    router.get('/commands/stats', (_req, res) => {
        res.json(usage.snapshot());
    });

    router.post('/execute', async (req, res) => {
        const command = req.body;
        if (typeof command?.command !== 'string') {
            res.status(400).json({ error: 'command is required' });
            return;
        }
        logger.debug('Executing command: %s', command.command);

        const abortController = new AbortController();
        // The response's close, not the request's: the request's fires once its body is read (Node 16+), which would abort
        // every command that awaits something (a database, a prompt) at once. A client that goes away ends the response early.
        res.on('close', () => {
            if (!res.writableEnded) abortController.abort();
        });

        const started = Date.now();
        let response: Awaited<ReturnType<ICliCommandExecutorService['executeAsync']>> | undefined;
        try {
            response = await executor.executeAsync(command, abortController.signal);
        } finally {
            await publishCommandExecuted(
                options?.eventBus,
                registry,
                command.command,
                !!response && response.exitCode === 0,
                Date.now() - started,
                req.qcliServerAuth?.userId,
            );
        }
        res.json(response);
    });

    router.post('/execute/stream', async (req, res) => {
        const command = req.body;
        logger.debug('Stream executing command: %s', command.command);

        const abortController = new AbortController();
        // The response's close: the request's fires once its body is read (Node 16+), which would cancel a prompt at once
        res.on('close', () => {
            if (!res.writableEnded) abortController.abort();
        });
        const signal = abortController.signal;

        // SSE headers
        res.setHeader('Content-Type', 'text/event-stream');
        res.setHeader('Cache-Control', 'no-cache');
        res.setHeader('Connection', 'keep-alive');
        res.setHeader('X-Accel-Buffering', 'no');
        res.flushHeaders();

        const maxTableRows = executor.maxTableRows ?? DEFAULT_MAX_TABLE_ROWS;
        const started = Date.now();
        let known = false;
        let failed = true;
        let promptStream: CliPromptStream | undefined;
        const write = (output: CliStructuredOutput | CliOutputBlock) => {
            if (!res.writableEnded) res.write(`event: output\ndata: ${JSON.stringify(output)}\n\n`);
        };
        const emit = (output: CliStructuredOutput) => write(CliOutputLimits.apply(output, maxTableRows));

        try {
            const processor = registry.findProcessor(
                command.command,
                command.chainCommands?.length ? command.chainCommands : undefined,
            );

            known = !!registry.findProcessor(command.command);
            if (!processor) {
                res.write(`event: error\ndata: ${JSON.stringify({ message: `Unknown command: ${command.command}` })}\n\n`);
                res.end();
                return;
            }

            if (executor.isBlocked(processor)) {
                res.write(`event: error\ndata: ${JSON.stringify({ message: `Command '${command.command}' is currently disabled.` })}\n\n`);
                res.end();
                return;
            }

            const refusal = executor.accessRefusal?.(command);
            if (refusal) {
                res.write(`event: error\ndata: ${JSON.stringify({ message: refusal })}\n\n`);
                res.end();
                return;
            }

            let exitCode: number;

            if (hasOutputMethod(processor)) {
                // Prompts only when the client said it can answer them; the stream is bound to the signed-in caller
                if (command.interactive === true) {
                    promptStream = prompts.open(req.qcliServerAuth?.userId);
                    signal.addEventListener('abort', () => promptStream?.close(), { once: true });
                }
                const stream = promptStream;
                const out = new CliStreamingOutput(write, {
                    version: requestOutputVersion(command),
                    command,
                    sessions: command.sessions === true,
                    transform: (block) => CliOutputLimits.apply(block, maxTableRows),
                    ...(stream
                        ? {
                              ask: (prompt) =>
                                  stream.ask(prompt, (data) => {
                                      if (!res.writableEnded) res.write(`event: prompt\ndata: ${JSON.stringify(data)}\n\n`);
                                  }, signal),
                          }
                        : {}),
                });
                exitCode = await runCliOutputMethod(() => processor.handleOutputAsync(command, out, signal), out);
            } else if (isStreamCapable(processor)) {
                exitCode = await processor.handleStreamAsync(command, emit, signal);
            } else if (processor.handleStructuredAsync) {
                const response = await processor.handleStructuredAsync(command, signal);
                for (const output of response.outputs) {
                    emit(output);
                }
                exitCode = response.exitCode;
            } else {
                const result = await processor.handleAsync(command, signal);
                emit({ type: 'text', value: result });
                exitCode = 0;
            }

            failed = exitCode !== 0;
            res.write(`event: done\ndata: ${JSON.stringify({ exitCode })}\n\n`);
        } catch (err: any) {
            if (signal.aborted) {
                logger.debug('Stream cancelled for command: %s', command.command);
            } else {
                logger.error('Stream execution failed: %s - %s', command.command, err.message ?? err);
                res.write(`event: error\ndata: ${JSON.stringify({ message: `Error executing command: ${err.message ?? err}` })}\n\n`);
            }
        } finally {
            promptStream?.close();
            usage.record(command?.command, known, Date.now() - started, failed);
            await publishCommandExecuted(options?.eventBus, registry, command?.command, !failed, Date.now() - started, req.qcliServerAuth?.userId);
        }

        res.end();
    });

    // The answer to a prompt of an interactive `/execute/stream` (same authentication as /execute)
    router.post('/execute/stream/answer', (req, res) => {
        const error = prompts.answer(req.body ?? {}, req.qcliServerAuth?.userId);
        if (error) {
            res.status(404).json({ error });
            return;
        }
        res.status(204).end();
    });

    return router;
}

/** Maps an {@link ICliCommandProcessor} to its serializable DTO representation. */
function mapToDescriptor(processor: ICliCommandProcessor): CliServerCommandDescriptor {
    const descriptor: CliServerCommandDescriptor = {
        command: processor.command,
        description: processor.description,
        version: processor.version,
    };
    if (processor.aliases?.length) descriptor.aliases = [...processor.aliases];
    if (processor.examples?.length) {
        descriptor.examples = processor.examples.map((e) => (e.description ? { command: e.command, description: e.description } : { command: e.command }));
    }
    if (processor.documentation) descriptor.documentation = processor.documentation;
    if (processor.module) descriptor.module = processor.module;
    if (processor.icon) descriptor.icon = processor.icon;
    // Only the command's own permissions (left out when it has none): the parents' and commands:execute are not repeated
    if (processor.requiredPermissions?.length) descriptor.requiredPermissions = [...processor.requiredPermissions];

    if (processor.parameters?.length) {
        descriptor.parameters = processor.parameters.map(
            (p): CliServerCommandParameterDescriptorDto => ({
                name: p.name,
                aliases: p.aliases,
                description: p.description,
                required: p.required,
                type: p.type,
                defaultValue: p.defaultValue,
                ...(p.allowedValues?.length ? { allowedValues: [...p.allowedValues] } : {}),
                ...(p.examples?.length ? { examples: [...p.examples] } : {}),
            }),
        );
    }

    if (processor.processors?.length) {
        descriptor.processors = processor.processors.map(mapToDescriptor);
    }

    return descriptor;
}
