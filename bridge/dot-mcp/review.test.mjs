import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { crc32, deflateRawSync, deflateSync } from 'node:zlib';
import { inlineLimit, totalInlineLimit } from './inline-images.mjs';
import { imageInfo, mediaSettings, previewLimit, resolveOutboxMedia } from './media-store.mjs';
import { createHandler } from './stdio-server.mjs';
import { detectBackends } from './media-inspector.mjs';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const ids = { projectId: 'p', taskId: 't', artifactId: 'a' };
function setup(t, env = process.env) {
  const home = mkdtempSync(path.join(tmpdir(), 'dot-test-'));
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 3 }));
  const media = mediaSettings({ DOT_MCP_EXTERNAL_URL: 'https://review.invalid', DOT_MCP_MEDIA_KEY: '1'.repeat(64) }, home);
  mkdirSync(media.outboxDir);
  const artifact = { id: 'a', label: 'test ' + home };
  const task = { id: 't', artifacts: [artifact], decisions: [], acceptance: [], phase: 'ready' };
  const ref = { hostId: 'local', id: 'p', name: 'test' };
  const handler = createHandler({ home, env, media, auditFile: path.join(home, 'audit'), requestBridge(name, input) {
    if (name === 'project.artifactPreview') return { ok: false, error: { message: '图片超过 10 MiB 预览上限' } };
    if (name === 'workspace.overview.brief') return { projects: [ref] };
    assert.equal(name, 'project.agent.read');
    if (!input.taskId) return { project: { ref, tasks: [{ id: 't' }] } };
    assert.equal(input.full, true);
    return { projectId: 'p', task };
  } });
  const save = (name, data) => {
    artifact.url = path.join(home, name);
    writeFileSync(artifact.url, data);
  };
  const invoke = async (name, options = {}) => {
    const args = { ...(options.outboxFile || ['project_read', 'read_agent_replies'].includes(name) ? {} : ids), ...options };
    const response = await handler({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
    assert.ok(!JSON.stringify(response).includes(JSON.stringify(home).slice(1, -1)));
    return response.result ?? response.error;
  };
  const call = async (name, options) => {
    const response = await invoke(name, options);
    assert.ok(response.structuredContent && !response.isError, response.content?.[0].text || response.message);
    return response.structuredContent;
  };
  return { home, artifact, media, save, invoke, call, ref };
}

test('登记、过期、主机、敏感路径和目录边界，拒绝任意参数', async t => {
  const { home, artifact, ref, save, invoke, call } = setup(t);
  save('safe.txt', '隐藏 ' + home + '\nC:\\Users\\private\\file.txt\n/Users/private/d.txt\nOK');
  const data = await call('read_artifact');
  assert.doesNotMatch(data.text, /private|Users/);
  assert.match(data.text, /OK/);
  assert.equal((await invoke('read_artifact', { file: artifact.url })).code, -32602);
  assert.equal((await invoke('read_artifact', { artifactId: 'missing' })).isError, true);
  ref.hostId = 'remote';
  assert.equal((await invoke('read_artifact')).isError, true);
  ref.hostId = 'local';
  artifact.expired = true;
  assert.equal((await invoke('read_artifact')).isError, true);
  artifact.expired = false;
  mkdirSync(path.join(home, '.ssh'));
  mkdirSync(path.join(home, 'dir.txt'));
  for (const name of ['.ssh/secret.txt', '.env.txt', 'cli-endpoint.json', 'dot-mcp-subscriptions.json']) {
    save(name, 'private');
    assert.equal((await invoke('read_artifact')).isError, true);
  }
  for (artifact.url of ['https://invalid.test/file.txt', path.join(home, 'dir.txt')])
    assert.equal((await invoke('read_artifact')).isError, true);
});

test('Markdown 分页、图片索引、相对路径和目录联接，登记成果允许软链接', async t => {
  const { home, save, call } = setup(t);
  const docs = path.join(home, 'docs');
  mkdirSync(docs);
  writeFileSync(path.join(docs, 'ok.png'), png);
  writeFileSync(path.join(home, 'outside.png'), png);
  symlinkSync(home, path.join(docs, 'escape'), 'junction');
  symlinkSync(docs, path.join(home, 'alias'), 'junction');
  save('alias/readme.md', '# 章节\n![图](ok.png)\n![](../outside.png)\n![](escape/outside.png)\n' + '文'.repeat(30000));
  const summary = await call('read_artifact');
  assert.deepEqual(summary.headings, ['章节']);
  assert.equal(summary.images.length, 3);
  assert.equal(summary.images[0].estimatedBytes, png.length);
  assert.equal(summary.nextOffset, 8000);
  const page = await call('read_artifact', { mode: 'text', offset: 8000, limit: 24000 });
  assert.equal(page.returnedChars, page.totalChars - 8000);
  const batch = await call('read_artifact', { imageIndexes: [0, 1, 2] });
  assert.equal(batch.returnedImages, 1);
  assert.equal(batch.warnings.length, 2);
});

test('大展板跳过脚本和样式，按顺序批量取原图，越界和损坏图单独报告', async t => {
  const { home, save, invoke, call } = setup(t);
  writeFileSync(path.join(home, 'ok.png'), png);
  const large = Buffer.concat([png], 11 * 1024 ** 2);
  save('report.html', '<title>板 &amp; 图</title><style>hidden</style><script><img src="ok.png">hidden</script>' +
    '<H2>分节</H2><p>正文</p><img src="data:image/png;base64,' + large.toString('base64') + '" alt="图">' +
    '<img src="ok.png"><img src="data:image/png;base64,AA=="><img src="https://invalid.test/b.png">' +
    '<img src="%2e%2e/b.png"><img src=""><img src="data:image/png;base64,' + 'A'.repeat(1024 * 1024) + '">');
  const summary = await call('read_artifact');
  assert.equal(summary.images.length, 5);
  assert.equal(summary.images[0].estimatedBytes, large.length);
  assert.equal(summary.images[0].caption, '分节');
  assert.equal(summary.title, '板 & 图');
  assert.match(summary.text, /正文/);
  assert.doesNotMatch(summary.text, /hidden|base64/);
  const batch = await call('get_image', { kind: 'html_image', imageIndexes: [1, 0, 2, 3, 50], includeBase64: true });
  assert.deepEqual(batch.images.map(i => i.index), [1, 0]);
  assert.ok(batch.images[1].inlineDelivered);
  assert.ok(batch.images[1].inlineTranscoded);
  assert.equal(batch.warnings.length, 3);
  assert.equal((await invoke('read_artifact', { imageIndexes: Array(7).fill(1) })).code, -32602);
  assert.equal((await invoke('read_artifact', { limit: 24001 })).code, -32602);
});

test('project_read 附轻量元信息，插件预览过大时复核登记，32 MiB 边界', async t => {
  const { save, invoke, call } = setup(t);
  save('test.png', Buffer.concat([png], previewLimit));
  const view = await call('project_read', { projectName: 'test' });
  const a = view.tasks[0].artifacts[0];
  assert.deepEqual([a.ext, a.kind, a.bytes], ['png', 'image', 33554432]);
  const image = await call('get_image', { kind: 'artifact', includeBase64: true });
  assert.equal(image.bytes, previewLimit);
  assert.equal(image.width, 1);
  assert.equal(image.inlineTranscoded, true);
  assert.equal(image.inlineDelivered, true);
  save('test.png', Buffer.concat([png], previewLimit + 1));
  assert.equal((await invoke('get_image', { kind: 'artifact' })).isError, true);
});

// Produce a real RGB PNG with incompressible pixels. No external image fixtures.
function noisePng(width, height) {
  const chunk = (tag, value) => {
    const record = Buffer.alloc(value.length + 12);
    record.writeUInt32BE(value.length);
    record.write(tag, 4);
    value.copy(record, 8);
    record.writeUInt32BE(crc32(record.subarray(4, -4)), record.length - 4);
    return record;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  const stride = width * 3 + 1;
  const pixels = randomBytes(height * stride);
  for (let i = 0; i < pixels.length; i += stride) pixels[i] = 0;
  return Buffer.concat([png.subarray(0, 8), chunk('IHDR', header), chunk('IDAT', deflateSync(pixels)), chunk('IEND', Buffer.alloc(0))]);
}

test('大图默认及显式内联均可解码，原图签名文件保持逐字节一致，显式关闭保留链接', async t => {
  const { save, invoke, home, media } = setup(t);
  const large = noisePng(2304, 640);
  save('photo.png', large);
  const { python } = await detectBackends(run, process.env, false);
  for (const options of [{}, { includeBase64: true }, { includeBase64: false }]) {
    const response = await invoke('get_image', { kind: 'artifact', ...options });
    assert.ok(!response.isError, response.content[0].text);
    const image = response.structuredContent;
    const raw = readFileSync(path.join(media.mediaDir, path.basename(new URL(image.imageUrl).pathname)));
    assert.ok(raw.equals(large));
    assert.deepEqual([image.originalWidth, image.originalHeight, image.originalBytes], [2304, 640, large.length]);
    if (options.includeBase64 === false) {
      assert.equal(response.content.length, 1);
      assert.equal(image.inlineDelivered, false);
      continue;
    }
    const block = response.content.find(b => b.type === 'image');
    assert.equal(image.inlineDelivered, true);
    assert.equal(image.inlineTranscoded, true);
    const bytes = Buffer.from(block.data, 'base64');
    assert.equal(bytes.length, image.inlineBytes);
    assert.ok(bytes.length <= inlineLimit);
    assert.equal(image.inlineWidth, 2048);
    assert.equal(imageInfo(bytes, block.mimeType).height, image.inlineHeight);
    const copy = path.join(home, 'decoded.jpg');
    writeFileSync(copy, bytes);
    run(python, ['-c', 'from PIL import Image; import sys; im=Image.open(sys.argv[1]); im.load(); assert im.width==2048', copy]);
  }
});

test('大图没有转码后端时显式内联失败，FFmpeg 单独存在时可生成审阅副本', async t => {
  const env = { PATH: '', SystemRoot: process.env.SystemRoot };
  const { save, invoke } = setup(t, env);
  save('test.png', noisePng(1600, 600));
  const args = { kind: 'artifact', includeBase64: true };
  const failed = await invoke('get_image', args);
  assert.equal(failed.isError, true);
  assert.equal(failed.structuredContent.inlineDelivered, false);
  assert.match(failed.content[0].text, /Pillow.*FFmpeg/);
  const { ffmpeg } = await detectBackends(run, process.env, true);
  env.DOT_MCP_FFMPEG_BIN = absoluteExe(ffmpeg);
  const response = await invoke('get_image', args);
  assert.ok(!response.isError, response.content[0].text);
  assert.equal(response.structuredContent.inlineTranscoded, true);
  assert.equal(response.content[1].mimeType, 'image/jpeg');
});

test('多图共享预算，逐项披露并能以 outbox 取回原图，拒绝越界与链接', async t => {
  const { media, home, invoke } = setup(t);
  const file = 'capture.png';
  const raw = noisePng(800, 400);
  writeFileSync(path.join(media.outboxDir, file), raw);
  writeFileSync(path.join(home, 'dot-mcp-replies.jsonl'), JSON.stringify({ replyTo: 'x', images: Array(6).fill(file) }));
  const response = await invoke('read_agent_replies', { target: 'workspace' });
  const { images } = response.structuredContent.workspace.replies[0];
  assert.equal(images.length, 6);
  assert.equal(response.content.length, 4);
  assert.ok(images.slice(0, 3).every(i => i.inlineDelivered && !i.inlineTranscoded));
  assert.ok(images.slice(3).every(i => !i.inlineDelivered && i.inlineOmittedReason));
  assert.ok(images.reduce((sum, i) => sum + i.inlineBytes, 0) <= totalInlineLimit);
  assert.match(response.content[0].text, /分批.*get_image/);
  const get = outboxFile => invoke('get_image', { kind: 'outbox', outboxFile });
  const single = await get(images[5].outboxFile);
  assert.equal(single.content[1].type, 'image');
  assert.ok(Buffer.from(single.content[1].data, 'base64').equals(raw));
  const off = await invoke('read_agent_replies', { target: 'workspace', includeBase64: false });
  assert.equal(off.content.length, 1);
  symlinkSync(home, path.join(media.outboxDir, 'junction'), 'junction');
  for (const bad of ['../outside.png', 'junction/file.png', path.join(media.outboxDir, file)])
    assert.equal((await get(bad)).isError, true);
  try {
    symlinkSync(path.join(media.outboxDir, file), path.join(media.outboxDir, 'link.png'), 'file');
    assert.equal((await get('link.png')).isError, true);
  } catch (e) { if (process.platform !== 'win32' || e.code !== 'EPERM') throw e; }
});

// Minimal known ZIP and ZIP64 encodings. "claimed" simulates a dishonest size.
function archive(entries, zip64 = false) {
  const local = [], central = [];
  let position = 0;
  for (const [name, value, method = 8, claimed] of entries) {
    const bytes = Buffer.from(value), packed = method ? deflateRawSync(bytes) : bytes, filename = Buffer.from(name);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(method, 8);
    header.writeUInt32LE(crc32(bytes), 14);
    header.writeUInt32LE(packed.length, 18);
    header.writeUInt32LE(claimed ?? bytes.length, 22);
    header.writeUInt16LE(filename.length, 26);
    local.push(header, filename, packed);
    const record = Buffer.alloc(46);
    record.writeUInt32LE(0x02014b50);
    header.copy(record, 6, 4);
    record.writeUInt32LE(position, 42);
    central.push(record, filename);
    if (zip64) {
      const field = Buffer.alloc(28);
      field.writeUInt16LE(1);
      field.writeUInt16LE(24, 2);
      field.writeBigUInt64LE(BigInt(bytes.length), 4);
      field.writeBigUInt64LE(BigInt(packed.length), 12);
      field.writeBigUInt64LE(BigInt(position), 20);
      record.fill(255, 20, 28);
      record.fill(255, 42);
      record.writeUInt16LE(field.length, 30);
      central.push(field);
    }
    position += 30 + filename.length + packed.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  const dir = Buffer.concat(central);
  end.writeUInt32LE(dir.length, 12);
  end.writeUInt32LE(position, 16);
  const tail = [];
  if (zip64) {
    const rec = Buffer.alloc(56), loc = Buffer.alloc(20);
    rec.writeUInt32LE(0x06064b50);
    rec.writeUInt32LE(44, 4);
    for (const pos of [24, 32]) rec.writeUInt32LE(entries.length, pos);
    rec.writeUInt32LE(dir.length, 40);
    rec.writeUInt32LE(position, 48);
    loc.writeUInt32LE(0x07064b50);
    loc.writeUInt32LE(position + dir.length, 8);
    loc.writeUInt32LE(1, 16);
    end.fill(255, 8, 20);
    tail.push(rec, loc);
  }
  return Buffer.concat([...local, dir, ...tail, end]);
}

for (const zip64 of [false, true]) test((zip64 ? 'ZIP64' : 'ZIP') + ' 分页、STORE 与 DEFLATE、压缩比预警', async t => {
  const { save, invoke, call } = setup(t);
  save('a.zip', archive([['dir/', '', 0], ['dir/config.json', '{"test":1}'], ['info.md', '# report', 0],
    ['large.txt', 'a'.repeat(256 * 1024)], ['../bad.txt', 'x'], ['/private.txt', 'x']], zip64));
  const view = await call('read_artifact', { limit: 2 });
  assert.equal(view.totalEntries, 6);
  assert.equal(view.entries[0].isDirectory, true);
  assert.equal(view.nextOffset, 2);
  assert.equal(view.zipBombWarning, true);
  const entry = entryPath => ({ mode: 'zip_entry', entryPath, limit: 4 });
  assert.equal((await call('read_artifact', entry('info.md'))).text, '# re');
  assert.equal((await call('read_artifact', entry('dir/config.json'))).text, '{"te');
  assert.equal((await call('read_artifact', entry('large.txt'))).totalChars, 262144);
  for (const path of ['../bad.txt', '/private.txt', 'dir/']) assert.equal((await invoke('read_artifact', entry(path))).isError, true);
});

test('ZIP 伪造小尺寸仍在流式 256 KiB 上限中止，损坏目录安全拒绝', async t => {
  const { save, invoke } = setup(t);
  save('a.zip', archive([['bomb.txt', 'z'.repeat(1024 * 1024), 8, 1]]));
  const result = await invoke('read_artifact', { mode: 'zip_entry', entryPath: 'bomb.txt' });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /256 KiB/);
  save('a.zip', 'invalid');
  assert.equal((await invoke('read_artifact')).isError, true);
});

const run = (cmd, args) => execFileSync(cmd[0], [...cmd.slice(1), ...args], { windowsHide: true, encoding: 'utf8',
  stdio: ['ignore', 'pipe', 'pipe'], timeout: 30000 }).trim();
const absoluteExe = cmd => path.isAbsolute(cmd[0]) ? cmd[0] :
  run([process.platform === 'win32' ? 'where.exe' : 'which'], [cmd[0]]).split(/\r?\n/)[0];
test('真实多帧 WebP、GIF 的时长、首尾帧、时间定位和展板抽帧', async t => {
  const { home, save, call, invoke } = setup(t);
  const { python } = await detectBackends(run, process.env, false);
  assert.ok(python, '测试需要 Pillow');
  run(python, ['-c', 'from PIL import Image; import sys; a=[Image.new("RGB",(120,80),c) for c in ["red","green","blue","yellow"]];' +
    '[a[0].save(sys.argv[1]+ext,save_all=True,append_images=a[1:],duration=[100,200,300,400],loop=0) for ext in [".webp",".gif"]]',
    path.join(home, 'anim')]);
  for (const ext of ['webp', 'gif']) {
    const raw = readFileSync(path.join(home, 'anim.' + ext));
    assert.ok(imageInfo(raw).animated);
    save('board.html', '<img src="data:image/' + ext + ';base64,' + raw.toString('base64') + '">');
    assert.ok((await call('read_artifact')).images[0].animated);
    const meta = await call('inspect_media', { imageIndex: 0, mode: 'metadata' });
    assert.deepEqual([meta.frameCount, meta.durationSec, meta.fps], [4, 1, 4]);
    const board = await call('inspect_media', { imageIndex: 0 });
    assert.equal(board.samples.length, 9);
    assert.equal(board.samples.at(-1).frameIndex, 3);
    assert.equal(board.image.width, 1368);
    const frame = await call('inspect_media', { imageIndex: 0, mode: 'frame', timestampSec: 0.29 });
    assert.deepEqual([frame.samples[0].frameIndex, frame.image.width, frame.image.height], [2, 120, 80]);
  }
  assert.equal((await invoke('inspect_media', { imageIndex: 0, mode: 'frame', frameIndex: 4 })).isError, true);
});

test('真实 2 秒 MP4 含音轨，登记与 outbox、局部采样、单帧和时间戳', async t => {
  const { media, save, call, invoke } = setup(t);
  const { ffmpeg } = await detectBackends(run, process.env, true);
  assert.ok(ffmpeg, '测试需要 FFmpeg');
  const outboxFile = 'video.mp4', video = path.join(media.outboxDir, outboxFile);
  run(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=10:duration=2',
    '-f', 'lavfi', '-i', 'sine=duration=2', '-c:v', 'libx264', '-c:a', 'aac', video]);
  save('clip.mp4', readFileSync(video));
  const meta = await call('inspect_media', { mode: 'metadata', outboxFile });
  assert.deepEqual([meta.width, meta.height, meta.durationSec, meta.fps, meta.frameCount, meta.videoCodec, meta.audioCodec],
    [320, 180, 2, 10, 20, 'h264', 'aac']);
  const board = await call('inspect_media', { frames: 4, startSec: 0.2, endSec: 1.7 });
  assert.deepEqual(board.samples.map(s => s.frameIndex), [2, 7, 12, 17]);
  assert.equal(board.image.width, 912);
  for (const seek of [{ timestampSec: 1.9 }, { frameIndex: 19 }]) {
    const frame = await call('inspect_media', { mode: 'frame', ...seek });
    assert.deepEqual([frame.samples[0].frameIndex, frame.image.width, frame.image.height], [19, 320, 180]);
  }
  assert.equal((await invoke('inspect_media', { outboxFile, ...ids })).isError, true);
  assert.equal((await invoke('inspect_media', { frames: 17 })).code, -32602);
  // Exercise the real native tile filter when Pillow isn't installed.
  const native = setup(t, { PATH: '', SystemRoot: process.env.SystemRoot, DOT_MCP_FFMPEG_BIN: absoluteExe(ffmpeg) });
  native.save('clip.mp4', readFileSync(video));
  const tiles = await native.call('inspect_media', { frames: 4 });
  assert.match(tiles.warning, /Pillow/);
  assert.deepEqual([tiles.image.width, tiles.samples.at(-1).frameIndex], [912, 19]);
});

test('outbox 拒绝穿越、绝对路径、多重硬链接与目录联接', async t => {
  const { media, home } = setup(t);
  const dir = media.outboxDir;
  const file = path.join(dir, 'a.mp4');
  writeFileSync(file, 'media');
  linkSync(file, path.join(home, 'alias'));
  symlinkSync(dir, path.join(home, 'alias-dir'), 'junction');
  for (const value of [file, 'a.mp4', '../a.mp4', 'sub/a.mp4', 'C:a.mp4'])
    await assert.rejects(resolveOutboxMedia(value, media));
  await assert.rejects(resolveOutboxMedia('a.mp4', { ...media, outboxDir: path.join(home, 'alias-dir') }));
});

test('无媒体后端保留可用元信息并给出中文操作建议', async t => {
  const { save, call } = setup(t, { PATH: '', SystemRoot: process.env.SystemRoot });
  save('clip.mp4', 'test');
  assert.match((await call('inspect_media')).warning, /ffmpeg/i);
  save('test.gif', Buffer.from('474946383961020003000000003b', 'hex'));
  const result = await call('inspect_media');
  assert.equal(result.height, 3);
  assert.match(result.warning, /Pillow/);
});
