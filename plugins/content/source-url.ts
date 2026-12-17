/**
 * The one address an article is known by: https, lower-case host without the default port, runs of `/` in the path
 * collapsed (an empty path is `/`), query kept, fragment dropped. Anything that is not an absolute http(s) URL is
 * returned unchanged.
 */
export function canonicalSourceUrl(url: string): string {
    let u: URL;
    try {
        u = new URL(url);
    } catch {
        return url;
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return url;
    const port = u.port && u.port !== '443' ? `:${u.port}` : '';
    const path = u.pathname.replace(/\/{2,}/g, '/') || '/';
    return `https://${u.hostname}${port}${path}${u.search}`;
}

/** The stored forms an address may have: as given, canonical, and the canonical address's `http` twin (articles stored before canonical addresses). */
export function sourceUrlVariants(url: string): string[] {
    const canonical = canonicalSourceUrl(url);
    const out = [url, canonical];
    if (canonical.startsWith('https://')) out.push(`http://${canonical.slice(8)}`);
    return Array.from(new Set(out));
}
