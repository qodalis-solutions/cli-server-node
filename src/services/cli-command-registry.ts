import { ICliCommandProcessor, commandMatches } from '../abstractions';
import { createLogger } from '../utils/logger';

const logger = createLogger('CommandRegistry');

/** Registry that stores and looks up CLI command processors by command name. */
export interface ICliCommandRegistry {
    /** All registered top-level processors. */
    readonly processors: ReadonlyArray<ICliCommandProcessor>;
    /** Registers a command processor; `module` names the module that added it (see {@link moduleOf}). */
    register(processor: ICliCommandProcessor, module?: string): void;
    /**
     * The name of the module that registered `processor` (`addModule`), if any. `GET /commands` lists it as the
     * command's `module` when the processor names none itself.
     */
    moduleOf?(processor: ICliCommandProcessor): string | undefined;
    /**
     * Finds a processor by command name, optionally resolving a sub-command chain.
     * @param command - Top-level command name.
     * @param chainCommands - Optional sub-command chain to resolve.
     * @returns Matching processor, or undefined if not found.
     */
    findProcessor(command: string, chainCommands?: string[]): ICliCommandProcessor | undefined;
}

/** Throws when a processor of the tree is marked both `readOnly` and `destructive`. */
export function assertCommandMarks(processor: ICliCommandProcessor, path: string[]): void {
    if (processor.readOnly === true && processor.destructive === true) {
        throw new Error(`a command cannot be both readOnly and destructive: ${path.join(' ')}`);
    }
    for (const child of processor.processors ?? []) {
        if (child?.command) assertCommandMarks(child, [...path, child.command]);
    }
}

/** Default in-memory implementation of {@link ICliCommandRegistry}. */
export class CliCommandRegistry implements ICliCommandRegistry {
    private _processors: Map<string, ICliCommandProcessor> = new Map();
    private _modules = new WeakMap<ICliCommandProcessor, string>();

    get processors(): ReadonlyArray<ICliCommandProcessor> {
        return Array.from(this._processors.values());
    }

    register(processor: ICliCommandProcessor, module?: string): void {
        assertCommandMarks(processor, [processor.command]);
        this._processors.set(processor.command.toLowerCase(), processor);
        if (module?.trim()) this._modules.set(processor, module);
        else this._modules.delete(processor);
        logger.debug('Registered processor: %s', processor.command);
    }

    moduleOf(processor: ICliCommandProcessor): string | undefined {
        return this._modules.get(processor);
    }

    findProcessor(command: string, chainCommands?: string[]): ICliCommandProcessor | undefined {
        // A command name wins over another command's alias
        const processor =
            this._processors.get(command.toLowerCase()) ?? this.processors.find((p) => commandMatches(p, command));
        if (!processor || !chainCommands?.length) {
            return processor;
        }

        return this.resolveChain(processor, chainCommands);
    }

    /** Walks the sub-processor tree to resolve a chain of sub-commands. */
    private resolveChain(
        processor: ICliCommandProcessor,
        chainCommands: string[],
    ): ICliCommandProcessor | undefined {
        let current = processor;

        for (const sub of chainCommands) {
            const child =
                current.processors?.find((p) => p.command.toLowerCase() === sub.toLowerCase()) ??
                current.processors?.find((p) => commandMatches(p, sub));
            if (!child) {
                return current.allowUnlistedCommands ? current : undefined;
            }
            current = child;
        }

        return current;
    }
}
