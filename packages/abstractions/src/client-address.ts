/**
 * The address a rate limit counts, shared by the plugins that limit public requests (site actions, the weather route): an IPv6 address by its /56 (one person holds billions of
 * /64s), an IPv4-mapped one as IPv4. Behind a reverse proxy every visitor has the proxy's address unless the server trusts the proxy (`trust proxy`): a host behind a proxy
 * must configure that, or all visitors share one bucket.
 */
export function ipKey(ip: string | undefined): string | undefined {
    return v6Prefix(ip, 56);
}

/** The wider bucket of an IPv6 address (its /48, what a home or an office is given); undefined for IPv4 (no second bucket). */
export function ipWideKey(ip: string | undefined): string | undefined {
    return ip && ip.includes(':') && !/^::ffff:\d+\.\d+\.\d+\.\d+$/i.test(ip) ? v6Prefix(ip, 48) : undefined;
}

function v6Prefix(ip: string | undefined, bits: 48 | 56): string | undefined {
    if (!ip) return ip;
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
    if (mapped) return mapped[1];
    if (!ip.includes(':')) return ip;
    const [head] = ip.split('%');
    const [left, right = ''] = head.split('::');
    const groups = left ? left.split(':') : [];
    const tail = right ? right.split(':') : [];
    const full = (head.includes('::') ? [...groups, ...Array(Math.max(0, 8 - groups.length - tail.length)).fill('0'), ...tail] : groups).map((g) => parseInt(g || '0', 16) || 0);
    const keep = full.slice(0, bits === 48 ? 3 : 4).map((g, i) => (bits === 56 && i === 3 ? g & 0xff00 : g));
    return keep.map((g) => g.toString(16)).join(':') + `::/${bits}`;
}
