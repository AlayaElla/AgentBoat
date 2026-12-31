/** Opt-in, local-only verification of the three review fixtures. No live plugin calls. */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHandler } from './stdio-server.mjs';
import { imageInfo } from './media-store.mjs';
import { inlineLimit, totalInlineLimit } from './inline-images.mjs';

const files = process.argv.slice(2);
assert.equal(files.length, 3, '请按顺序提供大型 HTML、JPEG 展板、小游戏 ZIP 的绝对路径');
const home = await mkdtemp(path.join(tmpdir(), 'dot-samples-'));
const ids = { projectId: 'sample', taskId: 'review' };
const artifacts = files.map((url, i) => ({ id: String(i), url, label: '样本' }));
const handle = createHandler({ home, env: { ...process.env, DOT_MCP_AUDIT_FILE: '', DOT_MCP_MEDIA_DIR: '',
  DOT_MCP_EXTERNAL_URL: 'https://review.invalid', DOT_MCP_MEDIA_KEY: randomBytes(32).toString('hex') },
  requestBridge(name, args) {
    assert.equal(name, 'project.agent.read');
    return args.taskId ? { projectId: ids.projectId, task: { id: ids.taskId, artifacts } }
      : { project: { ref: { hostId: 'local', id: ids.projectId } } };
  } });
async function call(name, id, options = {}) {
  const start = performance.now();
  const response = await handle({ jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name, arguments: { ...ids, artifactId: String(id), ...options } } });
  assert.ok(response.result && !response.result.isError, response.error?.message ?? response.result?.content[0].text);
  const data = response.result.structuredContent;
  for (const file of files) assert.ok(!JSON.stringify(data).includes(JSON.stringify(file).slice(1, -1)));
  const images = data.image ? [data.image] : data.images?.filter(i => i.imageUrl) ?? [];
  const blocks = response.result.content.filter(b => b.type === 'image');
  assert.equal(images.length, blocks.length);
  let total = 0;
  for (const image of images) {
    const url = new URL(image.imageUrl);
    assert.match(url.pathname, /^\/media\//);
    const bytes = await readFile(path.join(home, 'dot-mcp-media', path.basename(url.pathname)));
    assert.equal(bytes.length, image.bytes);
    assert.equal(imageInfo(bytes).width, image.width);
    assert.equal(image.inlineDelivered, true);
    const block = blocks[image.inlineIndex];
    const inline = Buffer.from(block.data, 'base64');
    assert.equal(imageInfo(inline, block.mimeType).height, image.inlineHeight);
    assert.equal(inline.length, image.inlineBytes);
    assert.ok(inline.length <= inlineLimit);
    total += inline.length;
  }
  assert.ok(total <= totalInlineLimit);
  console.log(name, id, options, Math.round(performance.now() - start) + 'ms');
  return data;
}

try {
  const html = await call('read_artifact', 0, { limit: 120 });
  assert.equal(html.images.length, 12);
  assert.ok(html.hasMore);
  const second = await call('read_artifact', 0, { offset: html.nextOffset });
  assert.equal(second.totalChars, html.totalChars);
  const largest = html.images.reduce((a, b) => a.estimatedBytes > b.estimatedBytes ? a : b);
  const anim = html.images.find(i => i.animated);
  console.log({ bytes: html.bytes, chars: html.totalChars, headings: html.headings.length,
    images: html.images.length, largest: largest.estimatedBytes, animation: anim?.estimatedBytes });
  const png = await call('get_image', 0, { kind: 'html_image', imageIndex: largest.index, includeBase64: true });
  assert.equal(png.images[0]?.bytes, largest.estimatedBytes);
  assert.equal(png.images[0].inlineTranscoded, true);
  const { width, height, inlineWidth, inlineHeight, inlineBytes, inlineMimeType } = png.images[0];
  console.log('PNG', { width, height, inlineWidth, inlineHeight, inlineBytes, inlineMimeType });
  for (const options of [{ mode: 'metadata' }, {}, { mode: 'frame', frameIndex: 152 }]) {
    const data = await call('inspect_media', 0, { imageIndex: anim.index, ...options });
    assert.equal(data.frameCount, 304);
    if (!options.mode) assert.deepEqual([data.samples.length, data.samples[0].frameIndex, data.samples.at(-1).frameIndex], [9, 0, 303]);
    if (options.mode === 'frame') assert.deepEqual([data.image.width, data.image.height], [data.width, data.height]);
    console.log(data.frameCount, data.durationSec, data.fps, data.width, data.height, data.image?.width, data.image?.height);
  }
  const jpeg = await call('read_artifact', 1);
  assert.equal(jpeg.images.length, 12);
  const batch = await call('get_image', 1, { kind: 'html_image', imageIndexes: [0, 2, 4, 6, 8, 11] });
  assert.equal(batch.returnedImages, 6);
  console.log({ bytes: jpeg.bytes, chars: jpeg.totalChars, headings: jpeg.headings.length, images: jpeg.images.length, returned: batch.returnedImages });
  const zip = await call('read_artifact', 2, { limit: 5 });
  console.log({ bytes: zip.bytes, entries: zip.totalEntries, compressed: zip.totalCompressedBytes,
    uncompressed: zip.totalUncompressedBytes, ratio: zip.compressionRatio, zipBombWarning: zip.zipBombWarning, next: zip.nextOffset });
  let page = zip;
  for (;;) {
    const item = page.entries.find(e => e.entryPath.endsWith('.json') && e.uncompressedBytes <= 256 * 1024);
    if (item) {
      const entry = await call('read_artifact', 2, { mode: 'zip_entry', entryPath: item.entryPath });
      assert.ok(entry.returnedChars);
      console.log('JSON', entry.totalChars, entry.returnedChars);
      break;
    }
    assert.ok(page.hasMore);
    page = await call('read_artifact', 2, { offset: page.nextOffset, limit: 500 });
  }
} finally { await rm(home, { recursive: true, force: true, maxRetries: 3 }); }
