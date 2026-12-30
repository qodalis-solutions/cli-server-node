import {
    CliCommandParameterDescriptor,
    CliCommandProcessor,
    QdConfigPermissions,
    CliProcessCommand,
    col,
    ICliCommandProcessor,
    type ICliOutput,
} from '@qodalis/server-abstractions';
import type { PortalLink, PortalThemeColors, PortalThemeMode } from './portal-options';
import { PORTAL_SITE_SOURCES, type PortalSiteSource } from './site-dir';

/** What `portal --json` prints: `portal.json` (docs with its page count) and where the site is. */
export interface PortalStatus {
    name: string;
    logo: string | null;
    theme: { mode: PortalThemeMode; dark: PortalThemeColors; light: PortalThemeColors };
    footerLinks: PortalLink[];
    docs: { title: string; pages: string; pageCount: number | null } | null;
    api: { title: string; openapi: string; swagger: string } | null;
    site: { path: string; found: boolean; source: PortalSiteSource | null; dir: string | null };
}

const jsonParam = new CliCommandParameterDescriptor('json', 'Print the status as JSON (portal.json and the site)', false, 'boolean');

export const PORTAL_BRANDING_HINT = 'Change the branding with config set portal.branding.<key> <value> (name, logoUrl, themeMode, footerLinks).';

/** A logo as shown: `(none)`, a data URL shortened to its header and length, else the URL. */
function describeLogo(logo: string | null): string {
    if (logo === null) return '(none)';
    return logo.startsWith('data:') ? `${logo.slice(0, logo.indexOf(',') + 1)}… (${logo.length} characters)` : logo;
}

/** Footer links as shown: `Terms (/terms), Blog (/blog)`, `(none)`. */
function describeLinks(links: PortalLink[]): string {
    return links.length ? links.map((l) => `${l.label} (${l.url})`).join(', ') : '(none)';
}

/**
 * The status as text (the v1 text of `portal status` before output v2): the mount, the site, the sections and the
 * branding. Kept for callers of the package; the command writes {@link writePortalStatus}.
 */
export function formatPortalStatus(status: PortalStatus): string {
    const lines = [`Portal: ${status.site.path}`];
    if (status.site.found && status.site.source) {
        lines.push(`Site: found, ${PORTAL_SITE_SOURCES[status.site.source]} (${status.site.dir})`);
    } else {
        lines.push('Site: not found, the portal is not served (install @qodalis/server-portal or call setSiteDir)');
    }
    if (!status.docs && !status.api) {
        lines.push('Sections: none (the site shows "Nothing published yet")');
    } else {
        lines.push('Sections:');
        if (status.docs) {
            const count = status.docs.pageCount === null ? '' : `, ${status.docs.pageCount} ${status.docs.pageCount === 1 ? 'page' : 'pages'}`;
            lines.push(`  docs  ${status.docs.title}${count} (${status.docs.pages})`);
        }
        if (status.api) lines.push(`  api   ${status.api.title} (${status.api.openapi})`);
    }
    const links = describeLinks(status.footerLinks);
    const logo = describeLogo(status.logo);
    lines.push(
        'Branding:',
        `  name         ${status.name}`,
        `  logoUrl      ${logo}`,
        `  themeMode    ${status.theme.mode}`,
        `  footerLinks  ${links}`,
        '',
        PORTAL_BRANDING_HINT,
    );
    return lines.join('\n');
}

/**
 * The status as output v2: a key-value Portal, Site (status found / not found), Source and Directory (when found);
 * a callout warning when the site is missing; a heading Sections and a table Section, Title, Pages, URL (or an info
 * when there are none); a heading Branding and a key-value name, logoUrl, themeMode, footerLinks; the branding hint
 * as an info callout; the action Branding -> `config get portal.branding`.
 */
function writePortalStatus(out: ICliOutput, status: PortalStatus): void {
    const found = status.site.found && !!status.site.source;
    out.keyValue([
        { key: 'Portal', value: status.site.path },
        { key: 'Site', value: found ? 'found' : 'not found', type: 'status', tones: { found: 'success', 'not found': 'error' } },
        ...(found ? [{ key: 'Source', value: PORTAL_SITE_SOURCES[status.site.source!] }, { key: 'Directory', value: status.site.dir }] : []),
    ]);
    if (!found) out.callout('warning', 'The portal is not served: install @qodalis/server-portal or call setSiteDir.');
    out.heading('Sections', { level: 2 });
    if (!status.docs && !status.api) {
        out.info('No sections: the site shows "Nothing published yet".');
    } else {
        const rows: unknown[][] = [];
        if (status.docs) rows.push(['docs', status.docs.title, status.docs.pageCount, status.docs.pages]);
        if (status.api) rows.push(['api', status.api.title, null, status.api.openapi]);
        out.table(rows, [col.code('Section'), col.text('Title'), col.number('Pages'), col.code('URL', 'url')]);
    }
    out.heading('Branding', { level: 2 });
    out.keyValue([
        { key: 'name', value: status.name },
        { key: 'logoUrl', value: describeLogo(status.logo) },
        { key: 'themeMode', value: status.theme.mode },
        { key: 'footerLinks', value: describeLinks(status.footerLinks) },
    ]);
    out.callout('info', PORTAL_BRANDING_HINT);
    out.actions([{ label: 'Branding', command: 'config get portal.branding' }]);
}

class PortalStatusProcessor extends CliCommandProcessor {
    command = 'status';
    readOnly = true;
    description = 'The portal: its path, the site, the sections and the branding';
    parameters = [jsonParam];
    examples = [
        { command: 'portal status', description: 'The portal at a glance' },
        { command: 'portal status --json', description: 'portal.json and the site as JSON' },
    ];

    constructor(private readonly status: () => PortalStatus) {
        super();
    }

    /** Output v2: see {@link writePortalStatus}; `--json` the status as before. */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        const status = this.status();
        if (command.args?.json) out.text(JSON.stringify(status, null, 2));
        else writePortalStatus(out, status);
        return 0;
    }
}

/**
 * `portal` (= `portal status`) `[--json]`: needs `config:read` (it shows the portal's settings, as
 * `config get portal` does); the portal itself stays public. Branding is changed with `config set`.
 */
export class CliPortalCommandProcessor extends CliCommandProcessor {
    command = 'portal';
    readOnly = true;
    description = `Documentation portal: path, site, sections and branding. ${PORTAL_BRANDING_HINT}`;
    module = 'portal';
    icon = '🌐';
    requiredPermissions = [QdConfigPermissions.Read];
    parameters = [jsonParam];
    examples = [
        { command: 'portal', description: 'The portal at a glance' },
        { command: 'portal --json', description: 'portal.json and the site as JSON' },
        { command: 'config set portal.branding.name "RateBell API"', description: 'Rename the site (no restart)' },
        { command: 'config set portal.branding.themeMode dark', description: 'Open the site in the dark theme' },
    ];
    processors: ICliCommandProcessor[];
    private readonly statusProcessor: PortalStatusProcessor;

    constructor(status: () => PortalStatus) {
        super();
        this.statusProcessor = new PortalStatusProcessor(status);
        this.processors = [this.statusProcessor];
    }

    handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return this.statusProcessor.handleOutputAsync(command, out);
    }
}
