/**
 * Minimal zip reader for account exports (ChatGPT, DeepSeek, Claude): reads
 * the central directory and inflates the entries asked for. Stored and
 * deflated entries only; no zip64 (exports that big: unzip first and pass
 * the folder).
 */
import { readFileSync } from 'node:fs';
import { inflateRawSync } from 'node:zlib';
export function readZip(path) {
    const buf = readFileSync(path);
    let eocd = -1;
    for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65_557); i--) {
        if (buf.readUInt32LE(i) === 0x06054b50) {
            eocd = i;
            break;
        }
    }
    if (eocd < 0)
        throw new Error('不是 zip 文件');
    const count = buf.readUInt16LE(eocd + 10);
    let off = buf.readUInt32LE(eocd + 16);
    if (off === 0xffffffff || count === 0xffff)
        throw new Error('压缩包太大（zip64），请先解压，再把解压后的文件夹传进来');
    const out = [];
    for (let n = 0; n < count; n++) {
        if (buf.readUInt32LE(off) !== 0x02014b50)
            throw new Error('zip 目录损坏');
        const method = buf.readUInt16LE(off + 10);
        const compSize = buf.readUInt32LE(off + 20);
        const nameLen = buf.readUInt16LE(off + 28);
        const extraLen = buf.readUInt16LE(off + 30);
        const commentLen = buf.readUInt16LE(off + 32);
        const local = buf.readUInt32LE(off + 42);
        const flags = buf.readUInt16LE(off + 8);
        const name = buf.subarray(off + 46, off + 46 + nameLen).toString(flags & 0x800 ? 'utf8' : 'utf8');
        out.push({
            name,
            read() {
                if (buf.readUInt32LE(local) !== 0x04034b50)
                    throw new Error(`zip 条目损坏：${name}`);
                const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
                const data = buf.subarray(start, start + compSize);
                if (method === 0)
                    return Buffer.from(data);
                if (method === 8)
                    return inflateRawSync(data);
                throw new Error(`不支持的压缩方式 ${method}：${name}`);
            },
        });
        off += 46 + nameLen + extraLen + commentLen;
    }
    return out;
}
