/**
 * Removes credentials from an error message before it reaches a client, the audit log or a log line. One scrubber
 * serves every data explorer provider and the executor: a driver may put the connection string or an
 * `Authorization` header into its message (`user:pass@` in a URL, `Password=` in a connection string, a bearer token).
 */

const MASK = '***';

/** `scheme://user:password@host`: the whole user info goes, up to the last `@` before the path (a password may hold one). */
const URL_USER_INFO = /\b([a-z][a-z0-9+.-]*:\/\/)[^\/\s"']*@/gi;

/** `password=value`, `pwd: "value"`, `token=value` and the like, in connection strings, query strings and JSON text. */
const KEY_VALUE =
    /(["']?\b(?:password|passwd|pwd|pass|secret|client[_-]?secret|token|access[_-]?token|api[_-]?key|apikey|access[_-]?key|account[_-]?key|shared[_-]?access[_-]?signature|sas|authorization)\b["']?\s*[=:]\s*)("[^"]*"|'[^']*'|(?:Bearer|Basic|ApiKey)\s+[^\s;&,"'}]+|[^;&\n"'}]+)/gi;

/** `Bearer abc`, `Basic abc`, `ApiKey abc` outside a key. */
const SCHEME_TOKEN = /\b(Bearer|Basic|ApiKey)\s+[A-Za-z0-9._~+\/=-]{4,}/g;

/**
 * Masks credentials in a text. Host names, ports and the rest of the message are kept so the error stays useful.
 * @param text - A message that may carry a connection string or a header.
 * @returns The text with every credential replaced by `***`.
 */
export function scrubSecrets(text: string): string {
    if (typeof text !== 'string' || text === '') return text;
    return text
        .replace(URL_USER_INFO, `$1${MASK}@`)
        .replace(KEY_VALUE, (_all, key: string) => `${key}${MASK}`)
        .replace(SCHEME_TOKEN, `$1 ${MASK}`);
}
