import { isIP } from 'net';
import { requestOrigin, type OriginCheckRequest } from './cli-server-auth';

/** The host name of a `Host` header value, a URL or an origin: lower case, no port, no brackets of an IPv6 literal. */
export function hostnameOf(value: string): string {
    let v = value.trim().toLowerCase();
    v = v.replace(/^[a-z][a-z0-9+.-]*:\/\//, '').replace(/[/?#].*$/, '');
    if (v.startsWith('[')) return v.slice(1, v.indexOf(']') === -1 ? undefined : v.indexOf(']'));
    return v.replace(/:\d*$/, '');
}

/** `localhost`, `*.localhost` or an IP literal: a name no other site can point at the server from a browser's point of view (contract 21.2). */
export function isLoopbackOrIpHost(hostname: string): boolean {
    return hostname === 'localhost' || hostname.endsWith('.localhost') || isIP(hostname) !== 0;
}

/** The entries of the option and of `QCLI_ALLOWED_HOSTS` (comma separated), as host names. */
export function parseAllowedHosts(option: readonly string[] | undefined, env: string | undefined): string[] {
    const entries = [...(option ?? []), ...(env ?? '').split(',')].map(hostnameOf).filter(Boolean);
    return [...new Set(entries)];
}

/**
 * Which `Host` an unprotected server answers (contract 21.2). DNS rebinding lets any page be "same origin" with a server it reaches by a name it
 * controls, so a server without sign-in (which treats every caller as its administrator) accepts a domain name only when it is listed (`allowedHosts`
 * / `QCLI_ALLOWED_HOSTS`, or the host of an allowed origin; `*` accepts every name, for a deployment that chose to). Loopback names and IP literals are always accepted. A protected server is not affected:
 * a page that rebinds a name has no session.
 */
export class HostPolicy {
    constructor(
        private readonly listed: () => readonly string[],
        private readonly enforced: () => boolean,
    ) {}

    get enforcing(): boolean {
        return this.enforced();
    }

    /** The names an unprotected server accepts besides loopback and IP literals. */
    names(): string[] {
        return [...new Set(this.listed().map(hostnameOf).filter(Boolean))];
    }

    /** Whether a host name may reach the server (always true on a protected one). */
    knows(hostname: string): boolean {
        if (!this.enforced()) return true;
        const name = hostnameOf(hostname);
        return isLoopbackOrIpHost(name) || this.names().some((entry) => entry === '*' || (entry.startsWith('*.') ? name.endsWith(entry.slice(1)) && name.length > entry.length - 1 : entry === name));
    }

    /** Whether the host this request was made to is accepted (no `Host` header: not a browser, accepted). */
    allowsRequest(req: OriginCheckRequest, trustProxy?: boolean | number): boolean {
        if (!this.enforced()) return true;
        // The `Host` the connection carries must be allowed; with `trustProxy` the forwarded host (used to build URLs) must be too (contract 23):
        // a page cannot name an allowed host in a header it sets itself
        const raw = req.headers.host;
        const rawHost = Array.isArray(raw) ? raw[0] : raw;
        if (rawHost && !this.knows(rawHost)) return false;
        const own = requestOrigin(req, trustProxy);
        return own ? this.knows(own) : true;
    }
}
