import {
    CliCommandParameterDescriptor,
    CliCommandProcessor,
    CliProcessCommand,
    col,
    getPositionals,
    ICliCommandProcessor,
    type ICliOutput,
} from '@qodalis/server-abstractions';
import { docsPageList, docsPageView, type DocsPage } from './docs-pages';

type Variables = () => ReadonlyMap<string, string>;

const jsonParam = new CliCommandParameterDescriptor('json', 'Print the result as JSON', false, 'boolean');
const groupParam = new CliCommandParameterDescriptor('group', 'Only the pages of this group', false, 'string');

class DocsListProcessor extends CliCommandProcessor {
    command = 'list';
    readOnly = true;
    aliases = ['ls'];
    description = 'Lists the documentation pages by group: slug and title';
    parameters = [groupParam, jsonParam];
    examples = [
        { command: 'docs list', description: 'Every page' },
        { command: 'docs list --group Guides --json', description: 'The pages of one group as JSON' },
    ];

    constructor(
        private readonly pages: readonly DocsPage[],
        private readonly variables: Variables,
    ) {
        super();
    }

    /**
     * Output v2: one table Group, Slug (code), Title, the groups in the order each first appears (the page order),
     * each row opening `docs read <slug>`; `--json` the list as before.
     */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        const group = command.args?.group;
        if (group === true || (group !== undefined && String(group).trim() === '')) {
            out.error('Error: --group needs a group name');
            return 1;
        }
        let list = docsPageList(this.pages, this.variables());
        if (group !== undefined) list = list.filter((p) => p.group.toLowerCase() === String(group).toLowerCase());
        if (command.args?.json) {
            out.text(JSON.stringify(list, null, 2));
            return 0;
        }
        if (list.length === 0) {
            out.info(group !== undefined ? `No documentation pages in the group ${group}.` : 'No documentation pages.');
            return 0;
        }
        // Grouped in the order each group first appears (the page order)
        const groups = new Map<string, typeof list>();
        for (const page of list) groups.set(page.group, [...(groups.get(page.group) ?? []), page]);
        const rows = [...groups.values()].flat();
        out.table(
            rows.map((p) => [p.group, p.slug, p.title]),
            [col.text('Group'), col.code('Slug'), col.text('Title')],
            { rowCommand: rows.map((p) => `docs read ${p.slug}`) },
        );
        return 0;
    }
}

class DocsReadProcessor extends CliCommandProcessor {
    command = 'read';
    readOnly = true;
    aliases = ['show', 'cat'];
    description = 'Prints a documentation page as markdown, variables replaced';
    acceptsValue = true;
    parameters = [jsonParam];
    examples = [{ command: 'docs read getting-started', description: 'The page getting-started' }];

    constructor(
        private readonly bySlug: ReadonlyMap<string, DocsPage>,
        private readonly variables: Variables,
    ) {
        super();
    }

    /** Output v2: the page as one `code` block (language `markdown`), the same text as before; `--json` the page view. */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        const words = getPositionals(command);
        const fail = (message: string) => {
            out.error(message);
            return 1;
        };
        if (words.length === 0) return fail('Error: name the page: docs read <slug> (docs list shows them)');
        if (words.length > 1) return fail('Error: one page at a time: docs read <slug>');
        const page = this.bySlug.get(words[0]);
        if (!page) return fail(`Error: page not found: ${words[0]} (docs list shows the pages)`);
        const view = docsPageView(page, this.variables());
        if (command.args?.json) {
            out.text(JSON.stringify(view, null, 2));
            return 0;
        }
        const markdown = view.markdown.trim();
        // The title lives in the front matter; shown as a heading unless the page starts with its own
        out.code(markdown.startsWith('#') ? markdown : `# ${view.title}${markdown ? `\n\n${markdown}` : ''}`, { language: 'markdown' });
        return 0;
    }
}

/** `docs` (= `docs list`), `docs list [--group <g>] [--json]`, `docs read <slug> [--json]`: public like the pages. */
export class CliDocsCommandProcessor extends CliCommandProcessor {
    command = 'docs';
    readOnly = true;
    description = 'Documentation pages: list them, read one as markdown';
    module = 'docs';
    icon = '📖';
    processors: ICliCommandProcessor[];
    private readonly list: DocsListProcessor;

    constructor(pages: readonly DocsPage[], bySlug: ReadonlyMap<string, DocsPage>, variables: Variables) {
        super();
        this.list = new DocsListProcessor(pages, variables);
        this.processors = [this.list, new DocsReadProcessor(bySlug, variables)];
    }

    handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return this.list.handleOutputAsync(command, out);
    }
}
