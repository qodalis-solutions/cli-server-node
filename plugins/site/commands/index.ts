import { CliCommandProcessor, col, type CliProcessCommand, type ICliCommandProcessor, type ICliOutput } from '@qodalis/server-abstractions';
import type { SiteService } from '../service';
import { formsGroup } from './forms';
import { dataGroup } from './data';
import { mediaGroup } from './media';
import { menusGroup } from './menus';
import { pagesGroup } from './pages';
import { partsGroup } from './parts';
import { exportCommand, flowsGroup, publishCommand, redirectsGroup, versionsGroup } from './publish';
import { addressCommand, infoCommands, sitesGroup } from './sites';
import { blocksGroup } from './blocks';
import { textsGroup } from './texts';
import { scriptsGroup } from './scripts';
import { actionsGroup, automationsGroup } from './actions';
import { themeGroup } from './theme';
import { themesGroup } from './themes';

export { terminalCaller } from './helpers';

/**
 * `site`: everything the Console does to a site, from the terminal (the commands call the service as the routes do, with the calling user):
 * `info`, `stats`, `sites`, `pages`, `parts`, `menus`, `media`, `forms`, `data`, `theme`, `themes`, `publish`, `versions`, `redirects`, `export`, `flows`.
 * Every list is paged (`--page`/`--size`, or `--skip`/`--take`) and prints JSON with `--json`; a target is an id, or a site's name or address, or `<site>:<path>` for a page.
 */
export class CliSiteCommandProcessor extends CliCommandProcessor {
    command = 'site';
    description = 'Site builder: sites, pages, parts, menus, media, forms, data, theme, publishing, versions and redirects';
    module = 'site';
    icon = '🌐';
    processors: ICliCommandProcessor[];

    constructor(service: SiteService) {
        super();
        this.examples = [{ command: 'site pages list shop', description: 'A site is named by its id, name or address' }];
        this.processors = [
            ...infoCommands(service),
            sitesGroup(service),
            addressCommand(service),
            pagesGroup(service),
            partsGroup(service),
            menusGroup(service),
            mediaGroup(service),
            formsGroup(service),
            dataGroup(service),
            textsGroup(service),
            blocksGroup(service),
            scriptsGroup(service),
            actionsGroup(service),
            automationsGroup(service),
            themeGroup(service),
            themesGroup(service),
            publishCommand(service),
            versionsGroup(service),
            redirectsGroup(service),
            exportCommand(service),
            flowsGroup(service),
        ];
    }

    async handleOutputAsync(_command: CliProcessCommand, out: ICliOutput): Promise<number> {
        out.text('Everything the Console does to a site; a site is named by its id, name or address. `site <group>` lists a group, `help site <group>` shows its commands.');
        out.table(
            this.processors.map((p) => [p.command, p.description]),
            [col.code('Command'), col.text('What it does')],
        );
        return 0;
    }
}
