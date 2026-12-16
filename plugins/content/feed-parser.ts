/** A node of a parsed XML document: names are local names (prefixes dropped), attributes likewise. */
export interface XmlNode {
    name: string;
    attrs: Record<string, string>;
    children: XmlNode[];
    text: string;
}

const MAX_DEPTH = 64;
const NAMED_ENTITIES: Record<string, string> = {
    amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', copy: '©', reg: '®', hellip: '…', mdash: '—', ndash: '–',
    lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', euro: '€', pound: '£', laquo: '«', raquo: '»', middot: '·', bull: '•',
};

/** Decodes the standard, the common HTML and the numeric character references. */
export function decodeEntities(text: string): string {
    return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]*);/gi, (whole, ref: string) => {
        if (ref[0] === '#') {
            const code = ref[1].toLowerCase() === 'x' ? parseInt(ref.slice(2), 16) : parseInt(ref.slice(1), 10);
            if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return whole;
            try {
                return String.fromCodePoint(code);
            } catch {
                return whole;
            }
        }
        return NAMED_ENTITIES[ref.toLowerCase()] ?? whole;
    });
}

const localName = (name: string) => name.slice(name.indexOf(':') + 1);

/**
 * A small, tolerant XML parser for feeds: elements, attributes, text, CDATA, comments, processing instructions and a
 * DOCTYPE (skipped; entities are never defined or expanded beyond the standard ones, so no entity attacks). Throws on
 * a document without a root element or nested deeper than 64 levels.
 */
export function parseXml(xml: string): XmlNode {
    const root: XmlNode = { name: '#document', attrs: {}, children: [], text: '' };
    const stack: XmlNode[] = [root];
    let i = 0;
    const n = xml.length;
    if (xml.charCodeAt(0) === 0xfeff) i = 1;
    while (i < n) {
        const lt = xml.indexOf('<', i);
        const current = stack[stack.length - 1];
        if (lt === -1) {
            current.text += decodeEntities(xml.slice(i));
            break;
        }
        if (lt > i) current.text += decodeEntities(xml.slice(i, lt));
        if (xml.startsWith('<!--', lt)) {
            const end = xml.indexOf('-->', lt + 4);
            i = end === -1 ? n : end + 3;
        } else if (xml.startsWith('<![CDATA[', lt)) {
            const end = xml.indexOf(']]>', lt + 9);
            const stop = end === -1 ? n : end;
            current.text += xml.slice(lt + 9, stop);
            i = end === -1 ? n : end + 3;
        } else if (xml.startsWith('<?', lt)) {
            const end = xml.indexOf('?>', lt + 2);
            i = end === -1 ? n : end + 2;
        } else if (xml.startsWith('<!', lt)) {
            // DOCTYPE, possibly with an internal subset in brackets
            let depth = 0;
            let j = lt + 2;
            for (; j < n; j++) {
                const c = xml[j];
                if (c === '[') depth++;
                else if (c === ']') depth--;
                else if (c === '>' && depth <= 0) break;
            }
            i = j + 1;
        } else if (xml[lt + 1] === '/') {
            const end = xml.indexOf('>', lt + 2);
            if (end === -1) break;
            if (stack.length > 1) stack.pop();
            i = end + 1;
        } else {
            // A start tag; `>` inside quoted attribute values does not end it
            let j = lt + 1;
            let quote = '';
            for (; j < n; j++) {
                const c = xml[j];
                if (quote) {
                    if (c === quote) quote = '';
                } else if (c === '"' || c === "'") quote = c;
                else if (c === '>') break;
            }
            if (j >= n) break;
            let inner = xml.slice(lt + 1, j);
            const selfClosing = inner.endsWith('/');
            if (selfClosing) inner = inner.slice(0, -1);
            const nameMatch = /^[^\s/>]+/.exec(inner);
            if (!nameMatch) {
                i = j + 1;
                continue;
            }
            const node: XmlNode = { name: localName(nameMatch[0]), attrs: {}, children: [], text: '' };
            const attrRe = /([^\s=/>]+)\s*=\s*("([^"]*)"|'([^']*)')/g;
            const rest = inner.slice(nameMatch[0].length);
            for (let m = attrRe.exec(rest); m; m = attrRe.exec(rest)) {
                const key = m[1];
                // namespace declarations carry no data; the local name keeps `href` of `xlink:href`
                if (key === 'xmlns' || key.startsWith('xmlns:')) continue;
                node.attrs[localName(key)] = decodeEntities(m[3] ?? m[4] ?? '');
            }
            current.children.push(node);
            if (!selfClosing) {
                if (stack.length >= MAX_DEPTH) throw new Error('feed XML is nested too deeply');
                stack.push(node);
            }
            i = j + 1;
        }
    }
    if (root.children.length === 0) throw new Error('feed is not XML');
    return root.children[0];
}

const child = (node: XmlNode, name: string): XmlNode | undefined => node.children.find((c) => c.name === name);
const childrenNamed = (node: XmlNode, name: string): XmlNode[] => node.children.filter((c) => c.name === name);
const textOf = (node: XmlNode | undefined): string => (node ? node.text.trim() : '');

/** An item of a feed (RSS 2.0, RSS 1.0 or Atom 1.0), as read. */
export interface FeedItem {
    title: string;
    link: string;
    /** Summary or description: HTML as given. */
    summary: string;
    /** Date of the item (publication, else update), ISO 8601 UTC, when the feed gave a valid one. */
    date: string | null;
    /** The HTML bodies of the item (description, content:encoded, Atom content and summary), for the first-image fallback. */
    html: string;
    /** An image of the item (enclosure, media content or thumbnail), when there is one. */
    image: string | null;
}

const IMAGE_EXT = /\.(png|jpe?g|gif|webp|avif|svg)(\?|#|$)/i;

function isImage(url: string | undefined, type?: string, medium?: string): boolean {
    if (!url) return false;
    if (type && type.toLowerCase().startsWith('image/')) return true;
    if (medium && medium.toLowerCase() === 'image') return true;
    return !type && !medium && IMAGE_EXT.test(url);
}

function dateOf(...values: Array<string | undefined>): string | null {
    for (const v of values) {
        if (!v) continue;
        const d = new Date(v.trim());
        if (!Number.isNaN(d.getTime())) return d.toISOString();
    }
    return null;
}

function imageOf(item: XmlNode): string | null {
    const walk = (node: XmlNode): string | null => {
        for (const c of node.children) {
            if (c.name === 'enclosure' && isImage(c.attrs.url, c.attrs.type)) return c.attrs.url;
            if (c.name === 'link' && c.attrs.rel === 'enclosure' && isImage(c.attrs.href, c.attrs.type)) return c.attrs.href;
            if (c.name === 'content' && isImage(c.attrs.url, c.attrs.type, c.attrs.medium)) return c.attrs.url;
            if (c.name === 'thumbnail' && c.attrs.url) return c.attrs.url;
            if (c.name === 'group') {
                const inner = walk(c);
                if (inner) return inner;
            }
        }
        return null;
    };
    return walk(item);
}

/** The items of an RSS 2.0, RSS 1.0 (RDF) or Atom 1.0 document; throws when it is none of them. */
export function parseFeed(xml: string): FeedItem[] {
    const root = parseXml(xml);
    const entries: XmlNode[] = [];
    const collect = (node: XmlNode, depth: number) => {
        if (depth > 6) return;
        for (const c of node.children) {
            if (c.name === 'item' || c.name === 'entry') entries.push(c);
            else collect(c, depth + 1);
        }
    };
    if (!['rss', 'feed', 'RDF', 'rdf'].includes(root.name)) throw new Error(`not an RSS or Atom feed (root element ${root.name})`);
    collect(root, 0);
    const items: FeedItem[] = [];
    for (const e of entries) {
        let link = '';
        if (e.name === 'entry') {
            const links = childrenNamed(e, 'link');
            const alt = links.find((l) => (l.attrs.rel ?? 'alternate') === 'alternate' && l.attrs.href) ?? links.find((l) => l.attrs.href && l.attrs.rel !== 'enclosure' && l.attrs.rel !== 'self');
            link = alt?.attrs.href ?? '';
        } else {
            link = textOf(child(e, 'link'));
            if (!link) link = child(e, 'link')?.attrs.href ?? '';
            if (!link) {
                const guid = child(e, 'guid');
                if (guid && (guid.attrs.isPermaLink ?? 'true') !== 'false' && /^https?:\/\//i.test(textOf(guid))) link = textOf(guid);
            }
        }
        items.push({
            title: textOf(child(e, 'title')),
            link: link.trim(),
            summary: textOf(child(e, 'description')) || textOf(child(e, 'summary')) || textOf(child(e, 'encoded')) || textOf(child(e, 'content')),
            date: dateOf(textOf(child(e, 'pubDate')), textOf(child(e, 'published')), textOf(child(e, 'date')), textOf(child(e, 'updated'))),
            html: [textOf(child(e, 'description')), textOf(child(e, 'encoded')), textOf(child(e, 'content')), textOf(child(e, 'summary'))].filter(Boolean).join('\n'),
            image: imageOf(e),
        });
    }
    return items;
}

/** HTML as plain text: tags dropped (script and style with their content), entities decoded, whitespace collapsed. */
export function stripHtml(html: string): string {
    const withBreaks = html
        .replace(/<(script|style)[\s\S]*?<\/\1\s*>/gi, ' ')
        .replace(/<!--[\s\S]*?-->/g, ' ')
        .replace(/<\/?(p|div|br|li|ul|ol|h[1-6]|tr|blockquote)\b[^>]*>/gi, ' ')
        .replace(/<[^>]*>/g, '');
    return decodeEntities(decodeEntities(withBreaks)).replace(/\s+/g, ' ').trim();
}

/** `text` cut to `max` characters at a word boundary, with `…` when it was cut. */
export function cutAtWord(text: string, max: number): string {
    if (text.length <= max) return text;
    let cut = text.slice(0, max);
    // The cut falls inside a word: back to the last space (when that leaves something)
    if (!/\s/.test(text[max])) {
        const space = cut.search(/\s\S*$/);
        if (space > 0) cut = cut.slice(0, space);
    }
    return `${cut.replace(/[\s,;:.\-–—]+$/g, '')}…`;
}

/** The `src` of the first `<img>` in the HTML (entities decoded), or null. */
export function firstImageSrc(html: string): string | null {
    const tag = /<img\b[^>]*>/i.exec(html);
    if (!tag) return null;
    const src = /\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i.exec(tag[0]);
    const value = src ? (src[1] ?? src[2] ?? src[3] ?? '').trim() : '';
    return value ? decodeEntities(value) : null;
}
