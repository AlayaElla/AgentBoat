import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { checkAddresses, localFakeIp, pinnedOptions, publicHost } from './outbound.mjs';
import { lookup } from 'node:dns/promises';
import { constants } from 'node:fs';
import { chmod, lstat, mkdir, open, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';

export const root = path.join(os.homedir(), '.agentboat');
export const previewLimit = 32 * 1024 ** 2;
export const mediaLimit = 200 * 1024 ** 2;
const inboundLimit = 15 * 1024 ** 2, lifetime = 15 * 60_000;
const types = { png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif' };
const mediaName = /^[a-f0-9]{32}\.(?:png|jpg|webp|gif)$/;
const inboxName = /^\d{13}-[a-f0-9-]{36}\.(?:png|jpg|webp|gif)$/;
const outboxName = /^[^/\\:\x00-\x1f]+\.(?:png|jpe?g|webp|gif)$/i;
const day = 24 * 60 * 60_000;
export function mediaSettings(env = process.env, home = root) {
  return {
    mediaDir: env.DOT_MCP_MEDIA_DIR || path.join(home, 'dot-mcp-media'),
    inboxDir: path.join(home, 'dot-mcp-inbox'),
    outboxDir: env.DOT_MCP_OUTBOX_DIR || path.join(home, 'dot-mcp-outbox'),
    origin: env.DOT_MCP_EXTERNAL_URL, key: env.DOT_MCP_MEDIA_KEY,
  };
}

export class BridgeError extends Error {}
function check(ok, message = '图片无效或过大，仅支持 PNG、JPEG、WebP、GIF。') {
  if (!ok) throw new BridgeError(message);
}

function extension(data, declared) {
  const head = data.subarray(0, 12).toString('hex');
  const ext = head.startsWith('89504e470d0a1a0a') ? 'png' :
    head.startsWith('ffd8ff') ? 'jpg' :
    /^47494638(?:37|39)61/.test(head) ? 'gif' :
    /^52494646.{8}57454250/.test(head) ? 'webp' : null;
  check(ext && (!declared || declared.toLowerCase() === types[ext]));
  return ext;
}

// Header-only probes also accept a bounded prefix. GIF sub-blocks can be skipped
// without decompressing image data (including animations without a loop block).
export function imageInfo(b, declared) {
  const ext = extension(b, declared);
  let width, height, animated = false;
  if (ext === 'png' && b.length >= 24 && b.toString('ascii', 12, 16) === 'IHDR') {
    width = b.readUInt32BE(16);
    height = b.readUInt32BE(20);
  } else if (ext === 'gif' && b.length >= 13) {
    width = b.readUInt16LE(6);
    height = b.readUInt16LE(8);
    const palette = flags => flags & 128 ? 6 << (flags & 7) : 0;
    let frames = 0, p = 13 + palette(b[10]);
    while (p < b.length) {
      const tag = b[p++];
      if (tag === 0x2c) {
        if (++frames > 1) { animated = true; break; }
        p += 10 + palette(b[p + 8]);
      } else if (tag === 0x21) {
        if (b[p++] === 255 && b.toString('ascii', p + 1, p + 12) === 'NETSCAPE2.0') {
          animated = true; break;
        }
      } else break;
      while (b[p]) p += b[p] + 1;
      p++;
    }
  } else if (ext === 'webp' && b.length >= 30) {
    const tag = b.toString('ascii', 12, 16);
    if (tag === 'VP8X') {
      animated = !!(b[20] & 2) || b.subarray(30, 96).includes('ANIM');
      width = 1 + b.readUIntLE(24, 3);
      height = 1 + b.readUIntLE(27, 3);
    } else if (tag === 'VP8L') {
      const bits = b.readUInt32LE(21);
      width = 1 + (bits & 16383);
      height = 1 + ((bits >>> 14) & 16383);
    } else if (tag === 'VP8 ') {
      width = b.readUInt16LE(26) & 16383;
      height = b.readUInt16LE(28) & 16383;
    }
  } else if (ext === 'jpg') {
    for (let p = 2; p + 8 < b.length && b[p++] === 255;) {
      while (b[p] === 255) p++;
      const tag = b[p++];
      if (tag === 0xda || tag === 0xd9 || p + 7 > b.length) break;
      if (tag >= 0xc0 && tag <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(tag)) {
        height = b.readUInt16BE(p + 3);
        width = b.readUInt16BE(p + 5);
        break;
      }
      const size = b.readUInt16BE(p);
      if (size < 2) break;
      p += size;
    }
  }
  return { mimeType: types[ext], animated, ...(width && height && { width, height }) };
}

export function decodeImagePart(value, maxBytes) {
  check(typeof value === 'string' && value.length && value.length <= 4 * Math.ceil(maxBytes / 3));
  const data = Buffer.from(value, 'base64');
  check(data.length && data.length <= maxBytes && data.toString('base64') === value);
  return data;
}

async function prepare(dir) {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  check((await lstat(dir)).isDirectory(), '图片目录不可用。');
  if (process.platform !== 'win32') await chmod(dir, 0o700);
}

async function prune(dir, pattern, age, count = Infinity, verify) {
  const stat = await lstat(dir).catch(e => { if (e.code !== 'ENOENT') throw e; });
  if (!stat?.isDirectory()) return;
  const names = await readdir(dir);
  const entries = [];
  for (const name of names.filter(n => pattern.test(n))) {
    const file = path.join(dir, name);
    const stat = await lstat(file).catch(() => null);
    if (!stat?.isFile() || stat.isSymbolicLink()) continue;
    if (verify && !await verify(file, stat)) continue;
    entries.push({ file, time: stat.mtimeMs });
  }
  entries.sort((a, b) => b.time - a.time);
  for (const [i, entry] of entries.entries())
    if (i >= count || entry.time <= Date.now() - age) await rm(entry.file, { force: true });
}

async function readOutboxFile(file, stat, headerOnly = false, limit = previewLimit) {
  check(stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1 && stat.size > 0);
  if (!headerOnly) check(stat.size <= limit && stat.mtimeMs > Date.now() - day);
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const pinned = await handle.stat();
    check(pinned.isFile() && pinned.dev === stat.dev && pinned.ino === stat.ino &&
      pinned.size === stat.size && pinned.mtimeMs === stat.mtimeMs && pinned.nlink === 1);
    const data = Buffer.alloc(headerOnly ? Math.min(12, pinned.size) : pinned.size);
    const { bytesRead } = await handle.read(data, 0, data.length, 0);
    check(bytesRead === data.length);
    return data;
  } finally { await handle.close(); }
}

async function pruneOutbox(outboxDir) {
  if (!outboxDir) return;
  // Strip trailing separators before lstat so a directory link is never dereferenced.
  const dir = path.resolve(outboxDir);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await prune(dir, outboxName, day, 100, async (file, stat) => {
    // A filename alone is never enough to delete an unrelated file.
    try { return !!extension(await readOutboxFile(file, stat, true)); }
    catch { return false; }
  });
}

export async function cleanupMedia({ mediaDir, inboxDir, outboxDir }) {
  await Promise.all([prune(mediaDir, mediaName, lifetime), prune(inboxDir, inboxName, day, 100), pruneOutbox(outboxDir)]);
}

function trustedCdn(host) {
  return host === 'oaiusercontent.com' || host.endsWith('.oaiusercontent.com') ||
    host === 'files.openai.com' || host === 'cdn.openai.com' ||
    /^oaidalleapiprod[a-z0-9]*\.blob\.core\.windows\.net$/.test(host);
}

function pinnedGet(url, address, signal) {
  // Keep the original hostname for TLS and Host, bind this connection to the verified IP.
  return new Promise((resolve, reject) => {
    https.get(url, pinnedOptions(url, address, signal), resolve).once('error', reject);
  });
}

async function download(input, { resolve = lookup, request = pinnedGet, detectFakeIp = localFakeIp }) {
  const signal = AbortSignal.timeout(20_000);
  let url = new URL(input);
  for (let hop = 0; hop <= 3; hop++) {
    check(url.protocol === 'https:' && !url.username && !url.password, '仅接受无凭据的 HTTPS 图片地址。');
    const host = url.hostname.replace(/^\[|\]$/g, '');
    check(publicHost(host),
      '请使用有效的公网图片域名，不接受 IP 地址或内部域名。');
    signal.throwIfAborted();
    const addresses = await Promise.race([resolve(host, { all: true }),
      new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))]);
    await checkAddresses(host, addresses, detectFakeIp, trustedCdn, check);
    const res = await request(url, addresses[0], signal);
    try {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
        url = new URL(res.headers.location, url);
        continue;
      }
      check(res.statusCode === 200, '图片下载失败，请重新附图。');
      check(Number(res.headers['content-length'] || 0) <= inboundLimit);
      const chunks = [];
      let size = 0;
      for await (const chunk of res) {
        size += chunk.length;
        check(size <= inboundLimit);
        chunks.push(chunk);
      }
      return Buffer.concat(chunks);
    } finally { res.destroy(); }
  }
  throw new BridgeError('图片重定向过多。');
}

export function validateAttachment({ image, imageBase64, imageMimeType, imageFileName }) {
  check(image === undefined || imageBase64 === undefined, '请只传 image 或 imageBase64 之一，不要同时提供两种图片来源。');
  const hasImage = image !== undefined || imageBase64 !== undefined;
  check(hasImage || (imageMimeType === undefined && imageFileName === undefined), '缺少图片内容，请提供 image 或 imageBase64。');
  check(!image?.mime_type || !imageMimeType || image.mime_type.toLowerCase() === imageMimeType.toLowerCase(),
    'image.mime_type 与 imageMimeType 不一致。');
  return hasImage;
}

export async function ingestInboundImage(args, settings = mediaSettings()) {
  check(validateAttachment(args), '缺少图片内容，请提供 image 或 imageBase64。');
  const { image, imageBase64, imageMimeType } = args;
  let data;
  try {
    data = image ? await download(image.download_url, settings) : decodeImagePart(imageBase64, inboundLimit);
  } catch (e) {
    if (e instanceof BridgeError) throw e;
    throw new BridgeError('图片下载失败，请检查 HTTPS 地址或重新附图。');
  }
  const ext = extension(data, image?.mime_type ?? imageMimeType);
  const dir = settings.inboxDir;
  await prepare(dir);
  await prune(dir, inboxName, day, 99);
  const file = path.resolve(dir, Date.now() + '-' + randomUUID() + '.' + ext);
  await writeFile(file, data, { flag: 'wx', mode: 0o600 });
  return file;
}

function sign(key, file, exp) {
  check(/^[a-f0-9]{64}$/.test(key), '请通过 Bridge 启动图片服务。');
  return createHmac('sha256', Buffer.from(key, 'hex')).update(file + '\n' + exp).digest();
}

export async function publishImage(data, { type, name }, { mediaDir, origin, key }) {
  check(data.length <= previewLimit);
  const ext = extension(data, type);
  check(origin && new URL(origin).origin === origin && origin.startsWith('https://'), '未配置 HTTPS 图片服务。');
  const file = randomBytes(16).toString('hex') + '.' + ext;
  const exp = Date.now() + lifetime, sig = sign(key, file, exp).toString('hex');
  await prepare(mediaDir);
  await writeFile(path.join(mediaDir, file), data, { flag: 'wx', mode: 0o600 });
  return { imageUrl: origin + '/media/' + file + '?exp=' + exp + '&sig=' + sig,
    expiresAt: new Date(exp).toISOString(), ...imageInfo(data), bytes: data.length, label: name };
}

export async function publishOutboxImage(entry, settings = mediaSettings()) {
  const { data, name } = await readOutboxImage(entry, settings, true);
  return publishImage(data, { name }, settings);
}

export async function readOutboxImage(entry, settings, allowAbsolute = false) {
  const { file, label } = typeof entry === 'string' ? { file: entry } : entry ?? {};
  check(typeof file === 'string' && !file.includes('..') && !file.includes('\0'));
  check(label === undefined || typeof label === 'string');
  const data = await readDirectChild(file, settings, outboxName, previewLimit, allowAbsolute);
  return { data, name: label?.trim().slice(0, 100) || path.basename(file), outboxFile: path.basename(file) };
}

export async function resolveOutboxMedia(fileName, settings = mediaSettings()) {
  try {
    check(typeof fileName === 'string' && !fileName.includes('..'));
    return await readDirectChild(fileName, settings, /^[^/\\:\x00-\x1f]+\.(?:mp4|webm|mov|mkv|webp|gif)$/i, mediaLimit, false);
  } catch { throw new BridgeError('请提供发图目录直属的有效媒体文件名，文件须在 24 小时内且不超过 200 MiB。'); }
}

async function readDirectChild(file, settings, pattern, limit, allowAbsolute) {
  const dir = path.resolve(settings.outboxDir);
  const name = path.basename(file);
  // Only direct children. Never resolve a caller-supplied subdirectory, junction or alternate stream.
  check(pattern.test(name) && (file === name || (allowAbsolute && path.isAbsolute(file) && path.normalize(file) === path.join(dir, name))));
  const folder = await lstat(dir);
  check(folder.isDirectory() && !folder.isSymbolicLink());
  const source = path.join(dir, name);
  const stat = await lstat(source);
  check(stat.isFile() && !stat.isSymbolicLink());
  const [actualDir, actualFile] = await Promise.all([realpath(dir), realpath(source)]);
  check(path.dirname(actualFile) === actualDir);
  return readOutboxFile(actualFile, stat, false, limit);
}

export async function serveMedia(req, res, { mediaDir, key }) {
  const match = /^\/media\/([^/?]+)\?exp=(\d{13})&sig=([a-f0-9]{64})$/.exec(req.url);
  if (req.method !== 'GET' || !match || !mediaName.test(match[1]) || Number(match[2]) <= Date.now() ||
      !key || !timingSafeEqual(sign(key, match[1], match[2]), Buffer.from(match[3], 'hex')))
    return res.writeHead(403).end();
  const file = path.join(mediaDir, match[1]);
  let handle;
  try {
    if (!(await lstat(mediaDir)).isDirectory() || !(await lstat(file)).isFile()) return res.writeHead(404).end();
    handle = await open(file, 'r');
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > previewLimit) return res.writeHead(404).end();
    res.writeHead(200, { 'Content-Type': types[path.extname(file).slice(1)], 'Content-Length': stat.size,
      'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, max-age=300' });
    await pipeline(handle.createReadStream(), res);
  } catch {
    if (!res.headersSent) res.writeHead(404).end();
    else res.destroy();
  } finally { await handle?.close(); }
}
