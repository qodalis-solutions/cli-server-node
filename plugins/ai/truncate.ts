/** Cutting a long text in the middle (spec section 4.3: 20000 characters to the model, 1 MiB stored, 4000 in an event). */

/** The line between the kept parts. */
const cutLine = (cut: number): string => `\n[... ${cut} characters cut ...]\n`;

/**
 * A text of at most `limit` characters (UTF-16 code units) is returned as it is. A longer one keeps its first and last parts with a line between them that
 * says how many characters were cut; the result is exactly `limit` long (the first part is one longer than the last when the room is odd).
 */
export function truncateMiddle(text: string, limit: number): { text: string; truncated: boolean } {
    if (text.length <= limit) return { text, truncated: false };
    // The line holds the number it reports, so its size is found by settling the number
    let cut = text.length - limit;
    for (let i = 0; i < 4; i++) cut = text.length - Math.max(0, limit - cutLine(cut).length);
    const kept = Math.max(0, limit - cutLine(cut).length);
    const head = Math.ceil(kept / 2);
    const tail = kept - head;
    return { text: text.slice(0, head) + cutLine(text.length - kept) + (tail > 0 ? text.slice(text.length - tail) : ''), truncated: true };
}
