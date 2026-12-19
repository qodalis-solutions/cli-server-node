/**
 * A small safe markdown subset for text blocks: headings, bold, italic, inline code, code fences, lists, links and
 * paragraphs. All text is escaped first; links are never anchors (the report must hold no external URL): `[text](url)`
 * shows as `text (url)`.
 */
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

function inline(text: string): string {
    const codes: string[] = [];
    let s = esc(text).replace(/`([^`]+)`/g, (_m, c: string) => {
        codes.push(`<code>${c}</code>`);
        return `\u0000${codes.length - 1}\u0000`;
    });
    s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_m, t: string, u: string) => `${t} (${u})`);
    s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>').replace(/__([^_]+)__/g, '<strong>$1</strong>');
    s = s.replace(/(^|[^*\w])\*([^*\s][^*]*)\*(?!\*)/g, '$1<em>$2</em>').replace(/(^|[^_\w])_([^_\s][^_]*)_(?!\w)/g, '$1<em>$2</em>');
    return s.replace(/\u0000(\d+)\u0000/g, (_m, i: string) => codes[Number(i)]);
}

export function renderMarkdown(markdown: string): string {
    const lines = markdown.replace(/\r\n?/g, '\n').split('\n');
    const out: string[] = [];
    let para: string[] = [];
    let list: { tag: 'ul' | 'ol'; items: string[] } | undefined;
    const flushPara = () => {
        if (para.length) out.push(`<p>${inline(para.join(' '))}</p>`);
        para = [];
    };
    const flushList = () => {
        if (list) out.push(`<${list.tag}>${list.items.map((i) => `<li>${inline(i)}</li>`).join('')}</${list.tag}>`);
        list = undefined;
    };
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (/^```/.test(line)) {
            flushPara();
            flushList();
            const code: string[] = [];
            while (++i < lines.length && !/^```/.test(lines[i])) code.push(lines[i]);
            out.push(`<pre><code>${esc(code.join('\n'))}</code></pre>`);
            continue;
        }
        const h = /^(#{1,6})\s+(.*)$/.exec(line);
        const ul = /^\s*[-*+]\s+(.*)$/.exec(line);
        const ol = /^\s*\d+[.)]\s+(.*)$/.exec(line);
        if (h) {
            flushPara();
            flushList();
            out.push(`<h${h[1].length}>${inline(h[2].trim())}</h${h[1].length}>`);
        } else if (ul || ol) {
            flushPara();
            const tag = ul ? 'ul' : 'ol';
            if (list && list.tag !== tag) flushList();
            list = list ?? { tag, items: [] };
            list.items.push((ul ?? ol)![1]);
        } else if (line.trim() === '') {
            flushPara();
            flushList();
        } else {
            flushList();
            para.push(line.trim());
        }
    }
    flushPara();
    flushList();
    return out.join('\n');
}
