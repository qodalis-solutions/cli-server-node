/** `readOnly` and `destructive` on a command processor: the commands tool's annotations, inheritance, validation, and the blocks of a result. */
import { describe, it, expect, afterEach } from 'vitest';
import type { QdCaller } from '@qodalis/server-abstractions';
import { CliCommandProcessor, type CliProcessCommand, type ICliOutput, type ICliCommandProcessor } from '../abstractions';
import { createQdServer, type QdServerResult } from '../create-qd-server';
import { QD_TOOLS_SERVICE, type QdTools } from '../tools/qd-tools';

const running: QdServerResult[] = [];
afterEach(() => {
    for (const cli of running.splice(0)) {
        cli.eventSocketManager.dispose();
        cli.logSocketManager.dispose();
    }
});

const caller: QdCaller = { userId: 'u1', userName: 'ann', permissions: [] };

class Leaf extends CliCommandProcessor {
    description = 'a leaf';
    constructor(
        public command: string,
        marks: { readOnly?: boolean; destructive?: boolean } = {},
        children?: ICliCommandProcessor[],
    ) {
        super();
        Object.assign(this, marks);
        if (children) this.processors = children;
    }
    async handleAsync(): Promise<string> {
        return 'ok';
    }
}

async function annotationsOf(root: ICliCommandProcessor): Promise<Record<string, unknown>> {
    const cli = createQdServer({ allowAnonymousAdmin: true });
    running.push(cli);
    cli.builder.addProcessor(root);
    const tools = cli.builder.pluginServices.get<QdTools>(QD_TOOLS_SERVICE)!;
    const out: Record<string, unknown> = {};
    for (const t of await tools.list(caller)) if (t.name.startsWith(root.command)) out[t.name] = t.annotations;
    return out;
}

describe('command marks', () => {
    it('turns readOnly into readOnlyHint and destructive into destructiveHint, unmarked stays without', async () => {
        const got = await annotationsOf(new Leaf('mk1', {}, [new Leaf('look', { readOnly: true }), new Leaf('wipe', { destructive: true }), new Leaf('edit')]));
        expect(got).toEqual({ mk1_look: { readOnlyHint: true }, mk1_wipe: { destructiveHint: true }, mk1_edit: undefined });
    });

    it('lets a sub-command inherit its parent mark and override it with its own', async () => {
        const parent = new Leaf('mk2', { readOnly: true }, [new Leaf('a'), new Leaf('b', { destructive: true }, [new Leaf('c'), new Leaf('d', { readOnly: true })])]);
        const got = await annotationsOf(parent);
        expect(got).toEqual({
            mk2_a: { readOnlyHint: true },
            mk2_b_c: { destructiveHint: true },
            mk2_b_d: { readOnlyHint: true },
        });
    });

    it('ends the inheritance with a mark set to false: the sub-command changes something', async () => {
        const parent = new Leaf('mk6', { readOnly: true }, [new Leaf('look'), new Leaf('edit', { readOnly: false })]);
        expect(await annotationsOf(parent)).toEqual({ mk6_look: { readOnlyHint: true }, mk6_edit: undefined });
    });

    it('refuses a processor that is both readOnly and destructive, naming its path', () => {
        const cli = createQdServer({ allowAnonymousAdmin: true });
        running.push(cli);
        expect(() => cli.builder.addProcessor(new Leaf('mk3', {}, [new Leaf('both', { readOnly: true, destructive: true })]))).toThrow(
            'a command cannot be both readOnly and destructive: mk3 both',
        );
        expect(() => cli.builder.addProcessor(new Leaf('mk4', { readOnly: true, destructive: true }))).toThrow('a command cannot be both readOnly and destructive: mk4');
    });

    it('gives the result of a command the blocks next to the same text', async () => {
        class Tabled extends CliCommandProcessor {
            command = 'mk5';
            description = 'prints a table';
            async handleAsync(): Promise<string> {
                return '';
            }
            async handleOutputAsync(_c: CliProcessCommand, out: ICliOutput): Promise<void> {
                out.table([{ a: '1', b: '2' }], [{ key: 'a', header: 'A' }, { key: 'b', header: 'B' }]);
            }
        }
        const cli = createQdServer({ allowAnonymousAdmin: true });
        running.push(cli);
        cli.builder.addProcessor(new Tabled());
        const tools = cli.builder.pluginServices.get<QdTools>(QD_TOOLS_SERVICE)!;
        const result = await tools.call(caller, 'mk5', {});
        expect(result.isError).toBe(false);
        expect(result.text).toContain('1');
        expect(result.blocks).toHaveLength(1);
        expect(result.blocks![0].type).toBe('table');
    });
});
