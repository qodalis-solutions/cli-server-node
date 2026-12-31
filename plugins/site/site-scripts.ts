import { createHash } from 'crypto';
import { canonicalJson } from './bundle';
import { engineScripts, siteScriptFiles, siteScriptPresets, type SiteScript } from '@qodalis/site-engine';

/** The outside hosts the owner's scripts talk to: the host of an `external` address, what a preset always uses and the host of the address a preset is given (a self-hosted Matomo). */
export function scriptHostsOf(scripts: readonly SiteScript[]): Set<string> {
    const out = new Set<string>();
    const hostOf = (address: unknown): void => {
        if (typeof address !== 'string') return;
        try {
            const url = new URL(address);
            if (url.protocol === 'https:') out.add(url.host);
        } catch {
            // not an address: the engine's validation says so
        }
    };
    for (const s of scripts) {
        if (!s.enabled) continue;
        if (s.kind === 'external') hostOf(s.src);
        if (s.kind === 'preset') {
            const preset = (siteScriptPresets as Array<{ id: string; hosts: string[]; hostFrom?: string; values?: Array<{ name: string; default?: string }>; external?: { src: string } }>).find((p) => p.id === s.preset);
            for (const h of preset?.hosts ?? []) out.add(h);
            // the value that names the host, or the preset's own default when the value is left out (Umami without `scriptUrl` uses the engine's default host)
            if (preset?.hostFrom) hostOf(s.values?.[preset.hostFrom] ?? preset.values?.find((x) => x.name === preset.hostFrom)?.default);
        }
    }
    return out;
}

/**
 * What the engine's check lets through that `new URL` refuses (a port above 65535 in `https://a.example.com:99999/x`): the address of an external script and the address a preset is
 * given. Such a script could never be built into a page policy, so it is refused when it is saved. One entry per problem, as the engine's own.
 */
export function unreadableAddresses(scripts: readonly SiteScript[]): Array<{ code: string; message: string; field: string }> {
    const out: Array<{ code: string; message: string; field: string }> = [];
    const check = (address: unknown, field: string): void => {
        if (typeof address !== 'string' || !/^https:/i.test(address)) return;
        try {
            new URL(address);
        } catch {
            out.push({ code: 'invalid_address', message: `The address "${address.slice(0, 100)}" is not a usable address (check its port: 1 to 65535).`, field });
        }
    };
    scripts.forEach((s, i) => {
        if (s.kind === 'external') check(s.src, `scripts[${i}].src`);
        if (s.kind === 'preset') {
            const preset = (siteScriptPresets as Array<{ id: string; hostFrom?: string }>).find((p) => p.id === s.preset);
            if (preset?.hostFrom) check(s.values?.[preset.hostFrom], `scripts[${i}].values.${preset.hostFrom}`);
        }
    });
    return out;
}

/** The files a site's scripts may be built into, by address (without the site's prefix) with their exact body: the owner's own and the two files of the engine (consent, forms). */
export function siteScriptBodies(scripts: readonly SiteScript[] | undefined): Map<string, string> {
    const out = new Map<string, string>();
    for (const f of siteScriptFiles({ scripts: [...(scripts ?? [])] })) out.set(f.address, f.body);
    for (const e of Object.values(engineScripts)) out.set(e.address, e.body);
    return out;
}

/** What an audit entry says about a script: its name, kind, state and a hash of what it runs, never the code. */
export function scriptSummary(s: SiteScript): Record<string, unknown> {
    const what = s.kind === 'code' ? s.code ?? '' : s.kind === 'external' ? s.src ?? '' : JSON.stringify({ preset: s.preset, values: s.values ?? {} });
    return { id: s.id, name: s.name, kind: s.kind, enabled: s.enabled, placement: s.placement, consent: s.consent, hash: createHash('sha256').update(what).digest('hex').slice(0, 16) };
}

/**
 * The identity of a script: a hash of everything that makes it run differently (kind, address, integrity, crossorigin and other attributes, code, preset and values,
 * placement, pages, consent); not its label, id or whether it is on. A version records the identities of its scripts; activating it checks them against the site's now.
 */
export function scriptIdentity(s: SiteScript): string {
    const { kind, preset, values, src, attributes, code, placement, pages, consent } = s;
    return createHash('sha256').update(canonicalJson({ kind, preset, values, src, attributes, code, placement, pages, consent })).digest('hex').slice(0, 20);
}

/** The identities of the scripts that are on. */
export const enabledScriptIds = (scripts: readonly SiteScript[] | undefined): string[] => (scripts ?? []).filter((s) => s.enabled).map(scriptIdentity).sort();
