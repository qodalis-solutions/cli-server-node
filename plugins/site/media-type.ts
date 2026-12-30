/** The types a site accepts as uploads, recognised by their content (the declared type and the extension are ignored). SVG is decided by its root element (`isSvg`) and is checked with the engine's `svgProblem`; it is always served sandboxed. */
export interface MediaType {
    contentType: string;
    extension: string;
    image: boolean;
}

const PNG: MediaType = { contentType: 'image/png', extension: 'png', image: true };
const JPEG: MediaType = { contentType: 'image/jpeg', extension: 'jpg', image: true };
const GIF: MediaType = { contentType: 'image/gif', extension: 'gif', image: true };
const WEBP: MediaType = { contentType: 'image/webp', extension: 'webp', image: true };
const AVIF: MediaType = { contentType: 'image/avif', extension: 'avif', image: true };
const SVG: MediaType = { contentType: 'image/svg+xml', extension: 'svg', image: true };
const WOFF2: MediaType = { contentType: 'font/woff2', extension: 'woff2', image: false };
const PDF: MediaType = { contentType: 'application/pdf', extension: 'pdf', image: false };

/** Every accepted content type (`GET /info` `mediaTypes`). */
export const MEDIA_TYPES = [PNG, JPEG, GIF, WEBP, AVIF, SVG, PDF, WOFF2].map((t) => t.contentType);

const startsWith = (bytes: Buffer, signature: number[], at = 0) => signature.every((b, i) => bytes[at + i] === b);

/**
 * Whether the bytes are an SVG document: after an optional byte order mark, white space, an XML declaration, comments, processing instructions and a doctype, the root
 * element is `svg`. Decided by content only (never by the name or the declared type).
 */
export function isSvg(bytes: Buffer): boolean {
    let text = bytes.toString('utf8', 0, Math.min(bytes.length, 64 * 1024));
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    let at = 0;
    for (;;) {
        while (at < text.length && /\s/.test(text[at])) at++;
        if (text.startsWith('<?', at)) {
            const end = text.indexOf('?>', at);
            if (end < 0) return false;
            at = end + 2;
        } else if (text.startsWith('<!--', at)) {
            const end = text.indexOf('-->', at);
            if (end < 0) return false;
            at = end + 3;
        } else if (/^<!doctype/i.test(text.slice(at, at + 9))) {
            const open = text.indexOf('[', at);
            const close = text.indexOf('>', at);
            if (close < 0) return false;
            if (open >= 0 && open < close) {
                const end = text.indexOf(']', open);
                const after = end < 0 ? -1 : text.indexOf('>', end);
                if (after < 0) return false;
                at = after + 1;
            } else at = close + 1;
        } else break;
    }
    return /^<svg[\s>/]/.test(text.slice(at, at + 5)) || text.startsWith('<svg', at) && /[\s>/]/.test(text[at + 4] ?? '');
}

/** The type of the bytes, or undefined when they are none of the accepted ones. */
export function sniffMediaType(bytes: Buffer): MediaType | undefined {
    if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return PNG;
    if (startsWith(bytes, [0xff, 0xd8, 0xff])) return JPEG;
    if (startsWith(bytes, [0x47, 0x49, 0x46, 0x38, 0x37, 0x61]) || startsWith(bytes, [0x47, 0x49, 0x46, 0x38, 0x39, 0x61])) return GIF;
    if (startsWith(bytes, [0x52, 0x49, 0x46, 0x46]) && startsWith(bytes, [0x57, 0x45, 0x42, 0x50], 8)) return WEBP;
    if (startsWith(bytes, [0x25, 0x50, 0x44, 0x46, 0x2d])) return PDF;
    // `wOF2`: a WOFF2 font (a theme's custom font; at most 2 MB, checked at upload)
    if (startsWith(bytes, [0x77, 0x4f, 0x46, 0x32])) return WOFF2;
    // ISO base media file: `....ftyp` then the major brand and the compatible brands; AVIF says `avif` or `avis` in one of them
    if (bytes.length >= 16 && startsWith(bytes, [0x66, 0x74, 0x79, 0x70], 4)) {
        const boxEnd = Math.min(bytes.readUInt32BE(0), bytes.length, 256);
        for (let at = 8; at + 4 <= boxEnd; at += 4) {
            if (at === 12) continue; // the minor version
            const brand = bytes.toString('latin1', at, at + 4);
            if (brand === 'avif' || brand === 'avis') return AVIF;
        }
    }
    if (isSvg(bytes)) return SVG;
    return undefined;
}

/** A font is at most this big. */
export const MAX_FONT_BYTES = 2 * 1024 * 1024;

/** `[A-Za-z0-9._-]`, at most 100 characters, with the extension of the recognised type. */
export function safeFileName(original: string, type: MediaType): string {
    const base = original.replace(/^.*[\\/]/, '').replace(/\.[A-Za-z0-9]{1,8}$/, '');
    const clean = base.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[-.]+|[-.]+$/g, '').replace(/-{2,}/g, '-');
    const room = 100 - type.extension.length - 1;
    return `${(clean || 'file').slice(0, room).replace(/[-.]+$/g, '') || 'file'}.${type.extension}`;
}

/** The type with this content type (a link keeps the content type its file had when it was linked). */
export function typeOfContentType(contentType: string): MediaType | undefined {
    return [PNG, JPEG, GIF, WEBP, AVIF, SVG, PDF, WOFF2].find((t) => t.contentType === contentType);
}

/** The folder of the placeholder path migration step 6 gives a media row of before the media lived in Files: `/.unlinked/<id>/<FileName>`. Such a link has no file and always reads as `missing`. */
export const UNLINKED_MEDIA_FOLDER = '/.unlinked/';
