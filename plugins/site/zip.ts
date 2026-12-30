/** A minimal ZIP writer: stored entries (no compression), UTF-8 names, CRC-32, a fixed timestamp so the same input gives the same bytes. */

const CRC_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
        table[n] = c >>> 0;
    }
    return table;
})();

/** CRC-32 (IEEE 802.3) of the bytes. */
export function crc32(bytes: Uint8Array): number {
    let c = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
}

export interface ZipEntry {
    /** Forward slashes, no leading slash. */
    name: string;
    data: Uint8Array;
}

/** DOS date and time of a moment (UTC); before 1980 the earliest value. */
function dosTime(date: Date): { time: number; date: number } {
    const y = Math.max(1980, date.getUTCFullYear());
    return {
        time: (date.getUTCHours() << 11) | (date.getUTCMinutes() << 5) | (date.getUTCSeconds() >> 1),
        date: ((y - 1980) << 9) | ((date.getUTCMonth() + 1) << 5) | date.getUTCDate(),
    };
}

/** The archive as bytes: local headers and data, then the central directory. */
export function zip(entries: ZipEntry[], modified: Date = new Date(0)): Buffer {
    const stamp = dosTime(modified);
    const parts: Buffer[] = [];
    const central: Buffer[] = [];
    let offset = 0;
    for (const entry of entries) {
        const name = Buffer.from(entry.name, 'utf8');
        const data = Buffer.from(entry.data);
        const crc = crc32(data);
        const local = Buffer.alloc(30);
        local.writeUInt32LE(0x04034b50, 0);
        local.writeUInt16LE(20, 4); // version needed
        local.writeUInt16LE(0x0800, 6); // flags: UTF-8 names
        local.writeUInt16LE(0, 8); // method: stored
        local.writeUInt16LE(stamp.time, 10);
        local.writeUInt16LE(stamp.date, 12);
        local.writeUInt32LE(crc, 14);
        local.writeUInt32LE(data.length, 18);
        local.writeUInt32LE(data.length, 22);
        local.writeUInt16LE(name.length, 26);
        local.writeUInt16LE(0, 28);
        parts.push(local, name, data);
        const dir = Buffer.alloc(46);
        dir.writeUInt32LE(0x02014b50, 0);
        dir.writeUInt16LE(20, 4); // version made by
        dir.writeUInt16LE(20, 6); // version needed
        dir.writeUInt16LE(0x0800, 8);
        dir.writeUInt16LE(0, 10);
        dir.writeUInt16LE(stamp.time, 12);
        dir.writeUInt16LE(stamp.date, 14);
        dir.writeUInt32LE(crc, 16);
        dir.writeUInt32LE(data.length, 20);
        dir.writeUInt32LE(data.length, 24);
        dir.writeUInt16LE(name.length, 28);
        dir.writeUInt32LE(offset, 42);
        central.push(dir, name);
        offset += local.length + name.length + data.length;
    }
    const centralBytes = Buffer.concat(central);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(entries.length, 8);
    end.writeUInt16LE(entries.length, 10);
    end.writeUInt32LE(centralBytes.length, 12);
    end.writeUInt32LE(offset, 16);
    return Buffer.concat([...parts, centralBytes, end]);
}

/** Reads a stored ZIP back (tests, and the check that the archive is well formed): name and bytes of every entry. */
export function unzip(archive: Buffer): ZipEntry[] {
    const eocd = archive.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
    if (eocd < 0) throw new Error('not a zip archive');
    const count = archive.readUInt16LE(eocd + 10);
    let p = archive.readUInt32LE(eocd + 16);
    const out: ZipEntry[] = [];
    for (let i = 0; i < count; i++) {
        if (archive.readUInt32LE(p) !== 0x02014b50) throw new Error('bad central directory');
        const method = archive.readUInt16LE(p + 10);
        const crc = archive.readUInt32LE(p + 16);
        const size = archive.readUInt32LE(p + 24);
        const nameLength = archive.readUInt16LE(p + 28);
        const extraLength = archive.readUInt16LE(p + 30);
        const commentLength = archive.readUInt16LE(p + 32);
        const local = archive.readUInt32LE(p + 42);
        const name = archive.subarray(p + 46, p + 46 + nameLength).toString('utf8');
        if (method !== 0) throw new Error('compressed entries are not supported');
        const start = local + 30 + archive.readUInt16LE(local + 26) + archive.readUInt16LE(local + 28);
        const data = archive.subarray(start, start + size);
        if (crc32(data) !== crc) throw new Error(`bad checksum: ${name}`);
        out.push({ name, data });
        p += 46 + nameLength + extraLength + commentLength;
    }
    return out;
}
