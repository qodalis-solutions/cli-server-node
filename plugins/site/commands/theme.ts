import { col, type ICliCommandProcessor } from '@qodalis/server-abstractions';
import { themePresets } from '@qodalis/site-engine';
import { SiteError, SitePermissions } from '../model';
import type { SiteService } from '../service';
import { command, group, jsonOutParam, need, printJson, requireStructured, resolveSite, revisionOf, revisionParam, type Json } from './helpers';

export function themeCommands(service: SiteService): ICliCommandProcessor[] {
    const show = command(service, {
        command: 'show',
        mark: 'read',
        description: 'Prints the theme of a site (colours, fonts, spacing) as JSON, what `theme set` accepts',
        usage: 'site theme show <site>',
        example: 'site theme show shop',
        permission: SitePermissions.Read,
        async run(c) {
            printJson(c, (await resolveSite(c, need(c, 0, 'site theme show <site>'))).theme);
        },
    });
    const set = command(service, {
        command: 'set',
        description: 'Replaces the theme of a site with a JSON theme (needs site:design); a theme that does not validate is refused with the reasons',
        usage: 'site theme set <site> --json <theme> | --file <path> [--revision n]',
        example: 'site theme set shop --file /data/theme.json',
        permission: SitePermissions.Read,
        input: true,
        parameters: [revisionParam],
        async run(c) {
            const site = await resolveSite(c, need(c, 0, 'site theme set <site> --json <theme> | --file <path>'));
            const theme = await requireStructured(c, 'site theme set <site> --json <theme> | --file <path>');
            const revision = revisionOf(c, {});
            const result = (await service.updateSite(site.id, { theme, ...(revision !== undefined ? { revision } : {}) }, c.caller)) as Json;
            if (result.revision === site.revision) return void c.out.info('No change.');
            c.out.success(`Theme of "${result.name}" saved (revision ${result.revision}); publish to put it live.`);
        },
    });
    const presets = command(service, {
        command: 'presets',
        mark: 'read',
        description: 'Lists the ready-made themes',
        usage: 'site theme presets [--json]',
        example: 'site theme presets',
        permission: SitePermissions.Read,
        parameters: [jsonOutParam],
        async run(c) {
            if (c.wantsJson) return void printJson(c, themePresets.map((p) => ({ id: p.id, name: p.name, description: p.description })));
            c.out.table(themePresets.map((p) => [p.id, p.name, p.description]), [col.code('Id'), col.text('Name'), col.text('Description')]);
        },
    });
    const apply = command(service, {
        command: 'apply-preset',
        description: 'Replaces the theme of a site with a preset (needs site:design); the site keeps its custom fonts only if the preset names them',
        usage: 'site theme apply-preset <site> <preset> [--revision n]',
        example: 'site theme apply-preset shop midnight',
        permission: SitePermissions.Read,
        parameters: [revisionParam],
        async run(c) {
            const site = await resolveSite(c, need(c, 0, 'site theme apply-preset <site> <preset>'));
            const id = need(c, 1, 'site theme apply-preset <site> <preset>');
            const preset = themePresets.find((p) => p.id === id);
            if (!preset) throw new SiteError(`preset not found: ${id}; the presets are: ${themePresets.map((p) => p.id).join(', ')}`, 404);
            const revision = revisionOf(c, {});
            const result = (await service.updateSite(site.id, { theme: preset.theme, ...(revision !== undefined ? { revision } : {}) }, c.caller)) as Json;
            if (result.revision === site.revision) return void c.out.info('No change.');
            c.out.success(`Theme "${preset.name}" applied to "${result.name}" (revision ${result.revision}); publish to put it live.`);
        },
    });
    return [show, set, presets, apply];
}

export const themeGroup = (service: SiteService): ICliCommandProcessor => group('theme', 'The theme of a site: show, set, presets, apply-preset', themeCommands(service), { example: 'site theme presets' });
