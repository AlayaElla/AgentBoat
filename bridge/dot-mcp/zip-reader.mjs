import { createInflateRaw, crc32 } from 'node:zlib';
import { Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { BridgeError } from './media-store.mjs';

const maxEntry = 256 * 1024;
function requireZip(ok, message = 'ZIP 目录损坏或格式不受支持。') {
  if (!ok) throw new BridgeError(message);
}

export async function readRange(file, offset, length) {
  const data = Buffer.alloc(length);
  for (let p = 0; p < length;) {
    const { bytesRead } = await file.read(data, p, length - p, offset + p);
    if (!bytesRead) throw new BridgeError('文件不完整或读取时已变化。');
    p += bytesRead;
  }
  return data;
}

function u64(buf, pos) {
  const n = Number(buf.readBigUInt64LE(pos));
  requireZip(Number.isSafeInteger(n));
  return n;
}

async function directory(file, size) {
  const start = Math.max(0, size - 65557);
  const tail = await readRange(file, start, size - start);
  let p = tail.length - 22;
  while (p >= 0 && (tail.readUInt32LE(p) !== 0x06054b50 || p + 22 + tail.readUInt16LE(p + 20) !== tail.length)) p--;
  requireZip(p >= 0 && tail.readUInt32LE(p + 4) === 0 && tail.readUInt16LE(p + 8) === tail.readUInt16LE(p + 10));
  let count = tail.readUInt16LE(p + 10), bytes = tail.readUInt32LE(p + 12), at = tail.readUInt32LE(p + 16);
  let end = start + p;
  if (count === 65535 || bytes === 0xffffffff || at === 0xffffffff) {
    requireZip(end >= 20);
    const loc = await readRange(file, end - 20, 20);
    requireZip(loc.readUInt32LE() === 0x07064b50 && !loc.readUInt32LE(4) && loc.readUInt32LE(16) === 1);
    const pos = u64(loc, 8);
    requireZip(pos + 56 <= end - 20);
    const rec = await readRange(file, pos, 56);
    requireZip(rec.readUInt32LE() === 0x06064b50 && !rec.readUInt32LE(16) && !rec.readUInt32LE(20));
    count = u64(rec, 32);
    requireZip(count === u64(rec, 24));
    bytes = u64(rec, 40);
    at = u64(rec, 48);
    end = pos;
  }
  requireZip(count <= 10000, 'ZIP 条目超过 10000，拒绝扫描。');
  requireZip(at + bytes <= end && bytes >= count * 46);
  return { count, at, end: at + bytes };
}

function safeName(name) {
  return !!name && !/^[/\\]/.test(name) && !/[:\x00-\x1f]/.test(name) && !name.split(/[/\\]/).includes('..');
}

function parseEntry(rec) {
  const flags = rec.readUInt16LE(8), method = rec.readUInt16LE(10), crc = rec.readUInt32LE(16);
  let compressedBytes = rec.readUInt32LE(20), uncompressedBytes = rec.readUInt32LE(24), offset = rec.readUInt32LE(42);
  const end = 46 + rec.readUInt16LE(28);
  requireZip(end <= 46 + 4096 && rec.readUInt16LE(34) === 0);
  const entryPath = rec.toString('utf8', 46, end);
  if ([compressedBytes, uncompressedBytes, offset].includes(0xffffffff)) {
    const extra = rec.subarray(end, end + rec.readUInt16LE(30));
    let p = 0;
    while (p + 4 <= extra.length && extra.readUInt16LE(p) !== 1) p += 4 + extra.readUInt16LE(p + 2);
    requireZip(p + 4 <= extra.length);
    const field = extra.subarray(p + 4, p + 4 + extra.readUInt16LE(p + 2));
    let i = 0;
    const resolve = n => n === 0xffffffff ? u64(field, (i++) * 8) : n;
    uncompressedBytes = resolve(uncompressedBytes);
    compressedBytes = resolve(compressedBytes);
    offset = resolve(offset);
  }
  const isDirectory = /[/\\]$/.test(entryPath) || !!(rec.readUInt32LE(38) & 16);
  return { entryPath, compressedBytes, uncompressedBytes, isDirectory, method, offset, flags, crc };
}

async function readEntry(file, entry, boundary) {
  const { offset, entryPath, flags, method, compressedBytes, uncompressedBytes, crc } = entry;
  const limitError = 'ZIP 单条目解压上限为 256 KiB。';
  requireZip(!entry.isDirectory && !(flags & 1) && [0, 8].includes(method), '仅支持未加密的 STORE 或 DEFLATE 文本文件。');
  requireZip(uncompressedBytes <= maxEntry && (method !== 0 || compressedBytes <= maxEntry), limitError);
  requireZip(offset + 30 <= boundary);
  const local = await readRange(file, offset, 30);
  requireZip(local.readUInt32LE() === 0x04034b50 && local.readUInt16LE(6) === flags && local.readUInt16LE(8) === method);
  const len = local.readUInt16LE(26);
  const start = offset + 30 + len + local.readUInt16LE(28);
  requireZip(start + compressedBytes <= boundary && (await readRange(file, offset + 30, len)).toString() === entryPath);
  let data;
  if (method === 0) data = await readRange(file, start, compressedBytes);
  else {
    requireZip(compressedBytes > 0);
    let size = 0;
    const chunks = [];
    await pipeline(file.createReadStream({ start, end: start + compressedBytes - 1, autoClose: false }),
      createInflateRaw(), new Writable({ write(chunk, enc, done) {
        size += chunk.length;
        if (size > maxEntry) return done(new BridgeError(limitError));
        chunks.push(chunk);
        done();
      } }));
    data = Buffer.concat(chunks);
  }
  requireZip(data.length === uncompressedBytes && crc32(data) === crc, 'ZIP 条目大小或校验值不符。');
  return data;
}

export async function readZip(file, size, { mode, entryPath, offset = 0, limit = 100 }) {
  try {
    const dir = await directory(file, size);
    let cursor = dir.at, base = -1, window, totalCompressedBytes = 0, totalUncompressedBytes = 0, selected;
    const entries = [];
    let zipBombWarning = false;
    for (let i = 0; i < dir.count; i++) {
      // A fixed window fits the longest possible central record, including variable fields.
      if (!window || cursor + 196651 > base + window.length && base + window.length < dir.end) {
        base = cursor;
        window = await readRange(file, base, Math.min(512 * 1024, dir.end - base));
      }
      const rec = window.subarray(cursor - base);
      requireZip(rec.length >= 46 && rec.readUInt32LE() === 0x02014b50);
      cursor += 46 + rec.readUInt16LE(28) + rec.readUInt16LE(30) + rec.readUInt16LE(32);
      requireZip(cursor <= dir.end);
      const row = parseEntry(rec);
      const { compressedBytes, uncompressedBytes, isDirectory, method } = row;
      totalCompressedBytes += compressedBytes;
      totalUncompressedBytes += uncompressedBytes;
      requireZip(Number.isSafeInteger(totalCompressedBytes) && Number.isSafeInteger(totalUncompressedBytes));
      if (uncompressedBytes > 100 * compressedBytes) zipBombWarning = true;
      const safe = safeName(row.entryPath);
      if (i >= offset && entries.length < Math.min(limit, 500))
        entries.push({ entryPath: safe ? row.entryPath : '[不安全路径]', compressedBytes, uncompressedBytes, isDirectory, method });
      if (mode === 'zip_entry' && row.entryPath === entryPath) {
        requireZip(safe && !selected, '拒绝不安全或重复的条目名。');
        selected = row;
      }
    }
    if (mode === 'zip_entry') {
      requireZip(selected, '未找到对应 ZIP 文本条目。');
      return { data: await readEntry(file, selected, dir.at) };
    }
    const hasMore = offset + entries.length < dir.count;
    return { entries, totalEntries: dir.count, totalCompressedBytes, totalUncompressedBytes,
      compressionRatio: totalUncompressedBytes / Math.max(1, totalCompressedBytes),
      zipBombWarning: zipBombWarning || totalUncompressedBytes > 1024 ** 3,
      hasMore, nextOffset: hasMore ? offset + entries.length : null };
  } catch (e) {
    if (e instanceof BridgeError) throw e;
    throw new BridgeError('ZIP 结构或压缩数据无效。');
  }
}
