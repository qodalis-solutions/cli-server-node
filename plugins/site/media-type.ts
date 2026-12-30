/** The types a site accepts as uploads, recognised by their first bytes (the declared type and the extension are ignored). SVG is refused. */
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
const PDF: MediaType = { contentType: 'application/pdf', extension: 'pdf', image: false };

/** Every accepted content type (`GET /info` `mediaTypes`). */
export const MEDIA_TYPES = [PNG, JPEG, GIF, WEBP, AVIF, PDF].map((t) => t.contentType);

const startsWith = (bytes: Buffer, signature: number[], at = 0) => signature.every((b, i) => bytes[at + i] === b);

/** The type of the bytes, or undefined when they are none of the accepted ones. */
export function sniffMediaType(bytes: Buffer): MediaType | undefined {
    if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return PNG;
    if (startsWith(bytes, [0xff, 0xd8, 0xff])) return JPEG;
    if (startsWith(bytes, [0x47, 0x49, 0x46, 0x38, 0x37, 0x61]) || startsWith(bytes, [0x47, 0x49, 0x46, 0x38, 0x39, 0x61])) return GIF;
    if (startsWith(bytes, [0x52, 0x49, 0x46, 0x46]) && startsWith(bytes, [0x57, 0x45, 0x42, 0x50], 8)) return WEBP;
    if (startsWith(bytes, [0x25, 0x50, 0x44, 0x46, 0x2d])) return PDF;
    // ISO base media file: `....ftyp` then the major brand and the compatible brands; AVIF says `avif` or `avis` in one of them
    if (bytes.length >= 16 && startsWith(bytes, [0x66, 0x74, 0x79, 0x70], 4)) {
        const boxEnd = Math.min(bytes.readUInt32BE(0), bytes.length, 256);
        for (let at = 8; at + 4 <= boxEnd; at += 4) {
            if (at === 12) continue; // the minor version
            const brand = bytes.toString('latin1', at, at + 4);
            if (brand === 'avif' || brand === 'avis') return AVIF;
        }
    }
    return undefined;
}

/** `[A-Za-z0-9._-]`, at most 100 characters, with the extension of the recognised type. */
export function safeFileName(original: string, type: MediaType): string {
    const base = original.replace(/^.*[\\/]/, '').replace(/\.[A-Za-z0-9]{1,8}$/, '');
    const clean = base.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[-.]+|[-.]+$/g, '').replace(/-{2,}/g, '-');
    const room = 100 - type.extension.length - 1;
    return `${(clean || 'file').slice(0, room).replace(/[-.]+$/g, '') || 'file'}.${type.extension}`;
}
