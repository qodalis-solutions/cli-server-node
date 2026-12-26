/** What a description or error text in the health list says about a URL (contract 37): the scheme, host, port and path; never user info, the query or the fragment. */
export const REDACTED_URL = 'configured';

/**
 * `https://user:token@host:8080/a/b?key=v#x` shows `https://host:8080/a/b`. A value that is not a URL with a scheme (or an empty one) shows `configured`.
 * `unix:///var/run/docker.sock` and `ssh://user@host` work the same (`unix:///var/run/docker.sock`, `ssh://host`).
 */
export function redactUrl(value: unknown): string {
    if (typeof value !== 'string') return REDACTED_URL;
    const raw = value.trim();
    // `user:pw@host` parses as a URL whose scheme is `user`: only `scheme://` counts
    if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(raw)) return REDACTED_URL;
    let url: URL;
    try {
        url = new URL(raw);
    } catch {
        return REDACTED_URL;
    }
    const path = url.pathname === '/' ? '' : url.pathname;
    return `${url.protocol}//${url.host}${path}`;
}

const URL_IN_TEXT = /[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^\s"'<>`]+/g;

/** An error text with every `scheme://...` in it redacted by `redactUrl` (trailing sentence punctuation stays outside the URL). */
export function redactUrlsInText(text: string): string {
    return text.replace(URL_IN_TEXT, (match) => {
        const tail = /[.,;:)\]}]+$/.exec(match)?.[0] ?? '';
        const url = tail ? match.slice(0, -tail.length) : match;
        return redactUrl(url) + tail;
    });
}
