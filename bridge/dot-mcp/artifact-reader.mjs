import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import path from 'node:path';
import { BridgeError, imageInfo, mediaLimit, previewLimit } from './media-store.mjs';
import { readRange, readZip } from './zip-reader.mjs';

const textTypes = new Set('txt yaml yml csv xml log unity ini cfg conf config toml properties jsonl tsv shader cs js mjs css gradle manifest meta asset prefab'.split(' '));
const imageTypes = new Map(['png', 'jpeg', 'jpg', 'webp', 'gif'].map(ext => [ext, 'image/' + (ext === 'jpg' ? 'jpeg' : ext)]));
export const extOf = file => path.extname(file).slice(1).toLowerCase();
function classify(ext) {
  if (['html', 'htm'].includes(ext)) return 'html';
  if (['markdown', 'md'].includes(ext)) return 'markdown';
  if (['zip', 'json'].includes(ext)) return ext;
  if (textTypes.has(ext)) return 'text';
  if (imageTypes.has(ext)) return 'image';
  if (['mp4', 'webm', 'mov', 'mkv'].includes(ext)) return 'video';
  return 'other';
}

function requireRead(ok, reason = '仅支持安全、有效的本机登记成果。') {
  if (!ok) throw new BridgeError(reason);
}

// Redact before pagination so a split path never becomes visible on the next page.
export function redact(value = '') {
  return String(value).replace(/(?:file:\/+|[a-z]:[\\/]|\\\\|~[\\/]|(?<![\w./<])\/(?=[^/\s]))[^\r\n"'<>|，。；]*/gi, '[路径]');
}

function sensitivePart(part) {
  const name = part.trimEnd().replace(/[.]+$/, '');
  return /^(?:\.agentboat|\.ssh|\.gnupg|\.aws|\.kube|\.config|\.azure|\.docker|\.git|\.codex|\.env(?:\..*)?|\.npmrc|\.netrc)$/i.test(name) ||
    /^(?:dot-mcp-password|dot-mcp-subscriptions\.json|cli-endpoint\.json|credentials(?:\.json)?|id_(?:rsa|ed25519).*|.*\.(?:key|pem|p12|pfx))$/i.test(name) ||
    /^(?:con|prn|aux|nul|(?:com|lpt)\d)(?:\..*)?$/i.test(name);
}

function allowed(file) {
  return path.isAbsolute(file) && !/^[/\\]{2}|[\x00-\x1f]/.test(file) && !file.slice(2).includes(':') &&
    (process.platform !== 'win32' || /^[a-z]:[\\/][^:"<>|?*]*$/i.test(file)) &&
    !/^\/(?:proc|sys|dev)(?:\/|$)/.test(file) && !file.split(/[/\\]/).some(sensitivePart);
}

async function withFile(file, callback, root) {
  requireRead(allowed(file));
  let handle;
  try {
    const actual = await realpath(file);
    requireRead(allowed(actual));
    if (root) {
      const rel = path.relative(root, actual);
      requireRead(rel && !path.isAbsolute(rel) && !rel.split(path.sep).includes('..') && imageTypes.has(extOf(actual)));
    }
    const before = await lstat(actual);
    requireRead(before.isFile() && before.nlink === 1);
    handle = await open(actual, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const pinned = await handle.stat();
    const same = stat => stat.isFile() && stat.dev === pinned.dev && stat.ino === pinned.ino &&
      stat.size === pinned.size && stat.mtimeMs === pinned.mtimeMs && stat.nlink === 1;
    requireRead(same(before) && same(await lstat(actual)) && await realpath(file) === actual);
    const result = await callback(handle, pinned.size, actual);
    requireRead(same(await handle.stat()), '读取期间文件发生变化，请重试。');
    return result;
  } catch (e) {
    if (e instanceof BridgeError) throw e;
    throw new BridgeError('本机成果不可读或已变化，请核对登记与文件权限。');
  } finally { await handle?.close(); }
}

export async function artifactInfo(a, local) {
  const ext = extOf((a.url ?? '').split(/[?#]/)[0]);
  const info = { kind: classify(ext), ext: /^[a-z0-9]{1,20}$/.test(ext) ? ext : '' };
  if (local) {
    try { info.bytes = await withFile(a.url, (_, size) => size); } catch { /* no private path or error */ }
  }
  return info;
}

export async function registered(request, projectId, { taskId, artifactId }, callback) {
  requireRead(projectId && taskId && artifactId, '请指定本机项目、任务和成果编号。');
  const { project, runtimeError } = await request('project.agent.read', { projectId });
  requireRead(!runtimeError && project?.ref?.id === projectId && project.ref.hostId === 'local',
    '仅支持已确认的本机项目。');
  const detail = await request('project.agent.read', { projectId, taskId, full: true });
  requireRead(detail.revision === project.revision, '项目刚刚更新，请重新查询。');
  requireRead(detail.projectId === projectId && detail.task?.id === taskId);
  const a = detail.task.artifacts?.find(item => item.id === artifactId);
  requireRead(a && !a.expired && typeof a.url === 'string', '成果未登记或已过期。');
  const ext = extOf(a.url);
  requireRead(/^[a-z0-9]{1,20}$/.test(ext));
  return withFile(a.url, (file, bytes, actual) => callback({
    file, dir: path.dirname(actual), kind: classify(ext),
    info: { artifactId: redact(a.id), label: redact(a.label), fileName: redact(path.basename(a.url)), ext, bytes },
  }));
}

export async function registeredImage(request, projectId, args) {
  return registered(request, projectId, args, async ({ file, info, kind }) => {
    requireRead(kind === 'image' && info.bytes <= previewLimit, '请提供不超过 32 MiB 的登记图片。');
    return { data: await readRange(file, 0, info.bytes), type: imageTypes.get(info.ext), name: info.fileName };
  });
}

function page(text, { offset = 0, limit = 8000 }) {
  const value = text.slice(offset, offset + Math.min(24000, limit));
  const hasMore = offset + value.length < text.length;
  return { text: value, totalChars: text.length, returnedChars: value.length, hasMore,
    nextOffset: hasMore ? offset + value.length : null };
}

function decode(data) {
  requireRead(!data.includes(0), '文件含二进制数据，不能作为文本读取。');
  try { return new TextDecoder('utf-8', { fatal: true }).decode(data); }
  catch { throw new BridgeError('请提供 UTF-8 文本。'); }
}

function unescapeText(text) {
  const entities = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
  return text.replace(/&(amp|lt|gt|quot|apos|nbsp|#\d{1,7}|#x[\da-f]{1,6});/gi, (_, key) => {
    const n = key[1] === 'x' ? parseInt(key.slice(2), 16) : Number(key.slice(1));
    return entities[key] ?? (n <= 0x10ffff ? String.fromCodePoint(n) : ' ');
  });
}

const clean = value => redact(unescapeText(value).replace(/data:[^\s"'<>]+/gi, '').replace(/\s+/g, ' ').trim());
const utf8 = s => Buffer.from(s, 'latin1').toString('utf8');

// Keep source offsets in a one-byte string. Do not convert the entire HTML to
// UTF-16 or use nested patterns over arbitrarily long base64 attributes.
function scanHtml(data, add) {
  const s = data.toString('latin1');
  const text = [], headings = [];
  let title = '', capture = '', parts = [], visible = 0, tags = 0, p = 0;
  const attr = /([^\s=/>]+)\s*(?:=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/gy;
  const name = /<\/?([a-z][\w:-]*)/iy;
  const rawEnd = { script: /<\/script\s*>/ig, style: /<\/style\s*>/ig };
  while (p < s.length) {
    const lt = s.indexOf('<', p);
    const end = lt < 0 ? s.length : lt;
    if (end > p) {
      visible += end - p;
      requireRead(visible <= previewLimit, 'HTML 可见文本超过 32 MiB。');
      const value = clean(utf8(s.slice(p, end)));
      if (value) {
        if (capture) parts.push(value);
        if (capture !== 'title') text.push(value);
      }
    }
    if (lt < 0) break;
    requireRead(++tags <= 500000, 'HTML 标签过多。');
    if (s.startsWith('<!--', lt)) {
      const close = s.indexOf('-->', lt + 4);
      if (close < 0) break;
      p = close + 3;
      continue;
    }
    name.lastIndex = lt;
    const token = name.exec(s);
    if (!token) {
      if (s[lt + 1] === '!') {
        const close = s.indexOf('>', lt + 2);
        if (close < 0) break;
        p = close + 1;
      } else p = lt + 1;
      continue;
    }
    const tag = token[1].toLowerCase(), closing = s[lt + 1] === '/';
    p = name.lastIndex;
    let src, alt = '';
    while (p < s.length && s[p] !== '>') {
      if (/[\s/]/.test(s[p])) { p++; continue; }
      attr.lastIndex = p;
      const pair = attr.exec(s);
      if (!pair) { p++; continue; }
      p = attr.lastIndex;
      if (tag !== 'img') continue;
      const key = pair[1].toLowerCase(), value = pair[2] ?? pair[3] ?? pair[4] ?? '';
      if (key === 'src') src = value;
      if (key === 'alt') alt = clean(utf8(value.slice(0, 1024)));
    }
    p++;
    if (!closing && Object.hasOwn(rawEnd, tag)) {
      const re = rawEnd[tag];
      re.lastIndex = p;
      if (!re.exec(s)) break;
      p = re.lastIndex;
    } else if (tag === 'title' || /^h[1-4]$/.test(tag)) {
      if (closing && capture === tag) {
        const value = parts.join(' ').slice(0, 512);
        if (tag === 'title') title = value;
        else if (value) {
          requireRead(headings.length < 10000, '章节数量超过 10000。');
          headings.push(value);
        }
      }
      capture = closing ? '' : tag;
      parts = [];
    } else if (tag === 'img' && !closing && src) {
      const uri = /^data:image\/([a-z0-9.+-]+);base64,/i.exec(src.slice(0, 128));
      if (uri) add({ payload: src.slice(uri[0].length).replace(/[\r\n\t ]+/g, ''), ext: uri[1].toLowerCase(), alt, caption: headings.at(-1) });
      else if (src.length <= 4096) add({ relative: unescapeText(utf8(src)), alt, caption: headings.at(-1) });
    }
  }
  return { title, headings, text: text.join('\n') };
}

function scanMarkdown(text, add) {
  const headings = [];
  for (const match of text.matchAll(/^#{1,4}[ \t]+([^\r\n]+)|!\[([^\]\r\n]{0,512})\]\(([^)\r\n]{1,4096})\)/gm)) {
    if (match[1]) {
      requireRead(headings.length < 10000, '章节数量超过 10000。');
      headings.push(clean(match[1].slice(0, 512)));
    }
    else add({ relative: match[3].trim().replace(/\s+"[^"]*"$/, '').replace(/^<|>$/g, ''),
      alt: clean(match[2]), caption: headings.at(-1) });
  }
  return { headings, title: headings[0], text: redact(text) };
}

async function picture(row, dir, probe) {
  const { payload, relative, ext } = row;
  const type = imageTypes.get(ext);
  requireRead(type, '不支持此图片格式。');
  if (payload !== undefined) {
    const estimatedBytes = Math.floor(payload.length * 3 / 4) - (payload.endsWith('==') ? 2 : payload.endsWith('=') ? 1 : 0);
    if (probe) {
      const head = Buffer.from(payload.slice(0, ext === 'gif' && estimatedBytes <= previewLimit ? payload.length : 128), 'base64');
      return { estimatedBytes, ...imageInfo(head, type) };
    }
    requireRead(estimatedBytes <= previewLimit, '图片超过 32 MiB。');
    const data = Buffer.from(payload, 'base64');
    requireRead(data.length === estimatedBytes && data.toString('base64') === payload, '内嵌图片 Base64 损坏。');
    return data;
  }
  requireRead(!/^(?:[/\\]|[a-z]+:)/i.test(relative) && !relative.includes(':') && !relative.split(/[\\/]/).includes('..'),
    '相对图片路径越界。');
  return withFile(path.resolve(dir, relative), async (file, size) => {
    if (probe) {
      const head = await readRange(file, 0, Math.min(size, ext === 'gif' ? previewLimit : 128));
      return { estimatedBytes: size, ...imageInfo(head, type) };
    }
    requireRead(size <= previewLimit, '图片超过 32 MiB。');
    return readRange(file, 0, size);
  }, dir);
}

async function document({ file, info, kind, dir }) {
  requireRead(kind === 'html' || kind === 'markdown', '请选择 HTML 或 Markdown 成果。');
  requireRead(info.bytes <= (kind === 'html' ? mediaLimit : previewLimit), 'HTML 上限 200 MiB，Markdown 上限 32 MiB。');
  const rows = [];
  function add(row) {
    if (row.relative !== undefined) {
      if (/^(?:[a-z]+:|[/\\])/i.test(row.relative)) return;
      try { row.relative = decodeURIComponent(row.relative.split(/[?#]/)[0]); } catch { return; }
      row.ext = extOf(row.relative);
      if (!imageTypes.has(row.ext)) return;
    }
    requireRead(rows.length < 10000, '图片数量超过 10000。');
    rows.push(row);
  }
  const data = await readRange(file, 0, info.bytes);
  const doc = kind === 'html' ? scanHtml(data, add) : scanMarkdown(decode(data), add);
  async function extract(index) {
    const row = rows[index];
    requireRead(row, '图片索引不存在。');
    const bytes = await picture(row, dir, false);
    const meta = imageInfo(bytes, imageTypes.get(row.ext));
    requireRead(meta.width && meta.height, '图片头损坏或缺少尺寸。');
    return { data: bytes, type: meta.mimeType, name: row.alt || row.caption || '图片 ' + index, index };
  }
  return { rows, doc, extract };
}

export async function mediaSource(request, projectId, args) {
  return registered(request, projectId, args, async target => {
    const { file, kind, info } = target;
    if (args.imageIndex !== undefined) {
      const { extract } = await document(target);
      const { data, type } = await extract(args.imageIndex);
      requireRead(['image/webp', 'image/gif'].includes(type), '请选择 WebP 或 GIF 图片。');
      return { data, ext: type.slice(6) };
    }
    requireRead(kind === 'video' || ['webp', 'gif'].includes(info.ext), '请选择视频、WebP、GIF，展板需提供 imageIndex。');
    requireRead(info.bytes <= mediaLimit, '媒体超过 200 MiB。');
    return { data: await readRange(file, 0, info.bytes), ext: info.ext };
  });
}

export async function readArtifact(request, projectId, args, publish) {
  return registered(request, projectId, args, async target => {
    const { file, kind, info, dir } = target;
    const mode = args.imageIndexes ? 'images' : args.mode ?? (kind === 'zip' ? 'zip_list' : 'summary');
    if (args.kind === 'html_image') requireRead(kind === 'html', '请选择 HTML 展板。');
    if (kind === 'zip') {
      requireRead(['summary', 'zip_list', 'zip_entry'].includes(mode) && info.bytes <= 512 * 1024 ** 2,
        'ZIP 上限 512 MiB，请使用 zip_list 或 zip_entry。');
      if (mode === 'zip_entry') requireRead(args.entryPath && !args.entryPath.split(/[/\\]/).some(sensitivePart) &&
        ['markdown', 'json', 'text'].includes(classify(extOf(args.entryPath))),
        '请指定单个文本、Markdown、JSON 或配置条目。');
      const zip = await readZip(file, info.bytes, { ...args, mode });
      return zip.data ? { ...info, entryPath: args.entryPath, ...page(redact(decode(zip.data)), args) } : { ...info, ...zip };
    }
    requireRead(['summary', 'text', 'images'].includes(mode), '此模式仅支持 ZIP。');
    if (kind === 'text' || kind === 'json') {
      requireRead(mode !== 'images' && info.bytes <= previewLimit, '只支持不超过 32 MiB 的文本读取。');
      return { ...info, ...page(redact(decode(await readRange(file, 0, info.bytes))), args) };
    }
    const { rows, doc, extract } = await document(target);
    const images = [], warnings = [];
    if (mode === 'images') {
      const indexes = args.imageIndexes ?? rows.slice(0, 6).map((_, i) => i);
      for (const index of indexes) {
        try {
          const image = await publish(await extract(index));
          images.push({ ...image, index, ...(image.animated && { hint: '用 inspect_media 和 imageIndex 抽帧审片。' }) });
        } catch (e) { warnings.push('#' + index + ' 已跳过，' + (e instanceof BridgeError ? e.message : '图片无法读取。')); }
      }
      if (!args.imageIndexes && rows.length > 6) warnings.push('已取前六张，请用 imageIndexes 选择其余原图。');
      return { ...info, images, totalImages: rows.length, returnedImages: images.length, warnings };
    }
    for (const [index, row] of rows.entries()) {
      const item = { index, sourceType: row.relative === undefined ? 'data_uri' : 'relative',
        mimeType: imageTypes.get(row.ext) ?? 'image/unknown', alt: row.alt, caption: row.caption ?? '', animated: false };
      try { Object.assign(item, await picture(row, dir, true)); }
      catch (e) { item.warning = e instanceof BridgeError ? e.message : '图片不可读。'; }
      images.push(item);
    }
    return { ...info, title: doc.title, headings: doc.headings, images, ...page(doc.text, args) };
  });
}
