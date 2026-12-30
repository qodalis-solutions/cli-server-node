import { Readable } from 'stream';

const CRC_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
        table[n] = c >>> 0;
    }
    return table;
})();

/** Running CRC-32 (the zip one). */
export function crc32Update(crc: number, chunk: Uint8Array): number {
    let c = crc ^ 0xffffffff;
    for (let i = 0; i < chunk.length; i++) c = CRC_TABLE[(c ^ chunk[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
}

/** One entry of a zip: `name` uses `/`; a name ending in `/` is a folder (no `open`). */
export interface ZipEntry {
    name: string;
    modified: Date;
    open?: () => Promise<Readable>;
    /** The size the plan counted; the zip stops (destroys the stream) when the bytes read exceed `limit`. */
    size?: number;
}

function dosTime(date: Date): { time: number; date: number } {
    const year = Math.max(date.getFullYear(), 1980);
    return {
        time: (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2),
        date: ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate(),
    };
}

/**
 * A zip as a stream, entries stored without compression, each followed by its data descriptor (so nothing is buffered). Limits of the
 * format: 65 535 entries and 4 GiB, far above the API's own limits. `maxBytes` ends the stream with an error when the files read
 * are larger than planned.
 */
export function zipStream(entries: ZipEntry[], maxBytes: number): Readable {
    async function* generate(): AsyncGenerator<Buffer> {
        const central: Buffer[] = [];
        let offset = 0;
        let total = 0;
        for (const entry of entries) {
            const name = Buffer.from(entry.name, 'utf-8');
            const { time, date } = dosTime(entry.modified);
            const isFolder = entry.name.endsWith('/');
            // 0x0808: bit 3 (sizes follow in a data descriptor; none for a folder) and bit 11 (UTF-8 names)
            const flags = isFolder ? 0x0800 : 0x0808;
            const local = Buffer.alloc(30);
            local.writeUInt32LE(0x04034b50, 0);
            local.writeUInt16LE(20, 4);
            local.writeUInt16LE(flags, 6);
            local.writeUInt16LE(0, 8);
            local.writeUInt16LE(time, 10);
            local.writeUInt16LE(date, 12);
            local.writeUInt16LE(name.length, 26);
            yield local;
            yield name;
            const localOffset = offset;
            offset += 30 + name.length;
            let crc = 0;
            let size = 0;
            if (!isFolder && entry.open) {
                const stream = await entry.open();
                try {
                    for await (const chunk of stream) {
                        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
                        total += buf.length;
                        if (total > maxBytes) throw new Error('the files are larger than planned');
                        crc = crc32Update(crc, buf);
                        size += buf.length;
                        offset += buf.length;
                        yield buf;
                    }
                } finally {
                    stream.destroy();
                }
            }
            if (!isFolder) {
                const descriptor = Buffer.alloc(16);
                descriptor.writeUInt32LE(0x08074b50, 0);
                descriptor.writeUInt32LE(crc, 4);
                descriptor.writeUInt32LE(size, 8);
                descriptor.writeUInt32LE(size, 12);
                yield descriptor;
                offset += 16;
            }
            const header = Buffer.alloc(46);
            header.writeUInt32LE(0x02014b50, 0);
            header.writeUInt16LE(20, 4);
            header.writeUInt16LE(20, 6);
            header.writeUInt16LE(flags, 8);
            header.writeUInt16LE(0, 10);
            header.writeUInt16LE(time, 12);
            header.writeUInt16LE(date, 14);
            header.writeUInt32LE(crc, 16);
            header.writeUInt32LE(size, 20);
            header.writeUInt32LE(size, 24);
            header.writeUInt16LE(name.length, 28);
            header.writeUInt32LE(isFolder ? 0x10 : 0, 38);
            header.writeUInt32LE(localOffset, 42);
            central.push(header, name);
        }
        const start = offset;
        let size = 0;
        for (const part of central) {
            size += part.length;
            yield part;
        }
        const end = Buffer.alloc(22);
        end.writeUInt32LE(0x06054b50, 0);
        end.writeUInt16LE(entries.length, 8);
        end.writeUInt16LE(entries.length, 10);
        end.writeUInt32LE(size, 12);
        end.writeUInt32LE(start, 16);
        yield end;
    }
    return Readable.from(generate(), { objectMode: false });
}
