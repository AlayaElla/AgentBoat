import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { BridgeError, imageInfo, previewLimit, resolveOutboxMedia } from './media-store.mjs';
import { extOf, mediaSource } from './artifact-reader.mjs';

const exec = promisify(execFile);
const helper = path.join(import.meta.dirname, 'media-helper.py');
const timeoutError = '审片超过 30 秒，请缩短片段或降低帧数。';

function runner(cwd, env, deadline = Date.now() + 30000) {
  // Never forward bridge credentials, Python import overrides or FFREPORT.
  const childEnv = {};
  for (const key of ['SystemRoot', 'WINDIR', 'PATH', 'PATHEXT', 'USERPROFILE', 'HOME', 'APPDATA', 'LOCALAPPDATA', 'LANG'])
    if (env[key] !== undefined) childEnv[key] = env[key];
  Object.assign(childEnv, { TMPDIR: cwd, TEMP: cwd, TMP: cwd, PYTHONUTF8: '1', PYTHONSAFEPATH: '1' });
  return async (cmd, args, allowInfo = false) => {
    const timeout = deadline - Date.now();
    if (timeout <= 0) throw new BridgeError(timeoutError);
    try {
      const { stdout } = await exec(cmd[0], [...cmd.slice(1), ...args],
        { cwd, env: childEnv, timeout, killSignal: 'SIGKILL', windowsHide: true, maxBuffer: 512 * 1024 });
      return stdout.trim();
    } catch (e) {
      if (e.killed || Date.now() >= deadline) throw new BridgeError(timeoutError);
      if (allowInfo && e.code === 1 && e.stderr) return e.stderr;
      throw e;
    }
  };
}

async function firstAvailable(run, candidates, args) {
  for (const cmd of candidates) {
    if (!cmd[0]) continue;
    try { await run(cmd, args); return cmd; }
    catch (e) { if (e instanceof BridgeError) throw e; }
  }
}

export async function detectBackends(run, env, video) {
  const candidates = [[env.DOT_MCP_PYTHON_BIN, '-B'], ['python3', '-B'], ['python', '-B']];
  if (process.platform === 'win32') candidates.push(['py', '-3', '-B']);
  const python = await firstAvailable(run, candidates, ['-c', 'from PIL import Image, ImageDraw']);
  if (!video) return { python };
  let ffmpeg = await firstAvailable(run, [[env.DOT_MCP_FFMPEG_BIN], ['ffmpeg']], ['-version']);
  if (!ffmpeg) {
    for (const cmd of python ? [python] : candidates.filter(c => c[0])) {
      try {
        const exe = await run(cmd, ['-c', 'import imageio_ffmpeg; print(imageio_ffmpeg.get_ffmpeg_exe())']);
        ffmpeg = await firstAvailable(run, [[exe]], ['-version']);
        if (ffmpeg) break;
      } catch (e) { if (e instanceof BridgeError) throw e; }
    }
  }
  if (!ffmpeg) return { python };
  const probes = [['ffprobe']];
  if (path.isAbsolute(ffmpeg[0])) probes.unshift([path.join(path.dirname(ffmpeg[0]), process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe')]);
  return { python, ffmpeg, ffprobe: await firstAvailable(run, probes, ['-version']) };
}

// Cache only executable names, and only for one MCP response. Each conversion
// stages already-authorized bytes in its own directory. No source path is passed.
export function inlineEncoder(env, deadline) {
  let backends;
  return async (data, type, inlineLimit) => {
    const dir = await mkdtemp(path.join(tmpdir(), 'dot-inline-'));
    try {
      const run = runner(dir, env, deadline);
      backends ??= await detectBackends(run, env, false);
      await writeFile(path.join(dir, 'source'), data, { mode: 0o600 });
      const output = path.join(dir, 'inline.jpg');
      const read = async () => {
        if ((await stat(output)).size > inlineLimit) return;
        const bytes = await readFile(output);
        const { width, height } = imageInfo(bytes, 'image/jpeg');
        if (width && height && Math.max(width, height) <= 2048) return bytes;
      };
      if (backends.python) {
        try {
          await run(backends.python, [helper, JSON.stringify({ inlineLimit })]);
          const bytes = await read();
          if (bytes) return bytes;
        } catch (e) { if (e instanceof BridgeError) throw e; }
      }
      backends.ffmpeg ??= (await detectBackends(run, env, true)).ffmpeg;
      const format = { 'image/png': 'png_pipe', 'image/jpeg': 'jpeg_pipe', 'image/webp': 'webp_pipe', 'image/gif': 'gif' }[type];
      if (!backends.ffmpeg || !format) return;
      for (const [edge, q] of [[2048, 3], [1800, 5], [1440, 6], [1024, 7]]) {
        const fit = "scale='min(" + edge + ",iw)':'min(" + edge + ",ih)':force_original_aspect_ratio=decrease";
        await run(backends.ffmpeg, ['-nostdin', '-v', 'error', '-y', '-protocol_whitelist', 'file', '-f', format,
          '-i', 'source', '-vf', fit, '-frames:v', '1', '-q:v', String(q), 'inline.jpg']);
        const bytes = await read();
        if (bytes) return bytes;
      }
    } finally { await rm(dir, { recursive: true, force: true, maxRetries: 3 }); }
  };
}

function parseInfo(text) {
  const lines = text.split(/\r?\n/);
  const stream = lines.find(s => /Stream #.*Video:/.test(s)) ?? '';
  const audio = lines.find(s => /Stream #.*Audio:/.test(s)) ?? '';
  // A stream ID such as [0x1] precedes the actual video size.
  const [, w, h] = stream.match(/\b([1-9]\d{0,5})x([1-9]\d{0,5})\b/) ?? [];
  const [, hours, minutes, seconds] = text.match(/Duration:\s*(\d+):(\d+):([\d.]+)/) ?? [];
  return { width: +w, height: +h, durationSec: +hours * 3600 + +minutes * 60 + +seconds,
    fps: Number(stream.match(/([\d.]+) (?:fps|tbr)\b/)?.[1]), videoCodec: stream.match(/Video: (\w+)/)?.[1],
    audioCodec: audio.match(/Audio: (\w+)/)?.[1] ?? null };
}

function parseProbe(raw) {
  const { streams, format } = JSON.parse(raw);
  const v = streams.find(s => s.codec_type === 'video');
  const rate = s => { const [n, d] = s.split('/'); return n / d; };
  return { width: v.width, height: v.height, fps: rate(v.avg_frame_rate) || rate(v.r_frame_rate),
    durationSec: Number(v.duration) || Number(format.duration), frameCount: Number(v.nb_frames),
    videoCodec: v.codec_name, audioCodec: streams.find(s => s.codec_type === 'audio')?.codec_name ?? null };
}

function invalidRange() { throw new BridgeError('帧号或时间超出媒体范围，请先查看 metadata。'); }

async function videoReview(ext, args, run, { ffmpeg, ffprobe, python }) {
  // Force a container, disable network protocols and keep MOV external data references off.
  const input = ['-protocol_whitelist', 'file', '-f', ['mp4', 'mov'].includes(ext) ? 'mov' : 'matroska', '-i', 'source'];
  const ff = options => run(ffmpeg, ['-nostdin', '-hide_banner', '-loglevel', 'error', ...options]);
  let meta;
  if (ffprobe) {
    try {
      meta = parseProbe(await run(ffprobe, ['-v', 'error', '-show_entries',
        'stream=codec_type,codec_name,width,height,avg_frame_rate,r_frame_rate,duration,nb_frames:format=duration', '-of', 'json', ...input]));
    } catch (e) { if (e instanceof BridgeError) throw e; }
  }
  if (!meta?.durationSec || !meta.fps) meta = parseInfo(await run(ffmpeg, ['-nostdin', '-hide_banner', ...input], true));
  const { durationSec, fps, width, height } = meta;
  if (![durationSec, fps, width, height].every(n => Number.isFinite(n) && n > 0) || width * height > 50000000)
    throw new BridgeError('无法确认视频尺寸、帧率或时长，请提供有效的常规视频。');
  meta.format = ext;
  meta.frameCountEstimated = !meta.frameCount;
  meta.frameCount ||= Math.max(1, Math.round(durationSec * fps));
  if (args.mode === 'metadata') return meta;
  const { startSec = 0, endSec = durationSec, timestampSec = 0, frameIndex, frames = 9 } = args;
  if (startSec >= durationSec || endSec > durationSec || timestampSec > durationSec || frameIndex >= meta.frameCount)
    invalidRange();
  const single = args.mode === 'frame';
  const samples = [];
  for (let i = 0; i < (single ? 1 : frames); i++) {
    const time = single ? timestampSec : startSec + (endSec - startSec) * i / (frames - 1);
    const index = Math.min(meta.frameCount - 1, single && frameIndex !== undefined ? frameIndex : Math.round(time * fps));
    const at = index / fps;
    const dest = single ? 'review.png' : 'tile' + i + '.png';
    const scale = single ? [] : ['-vf', 'scale=456:640:force_original_aspect_ratio=decrease'];
    // Seek just before the frame boundary to tolerate decimal time-base rounding.
    await ff(['-ss', String(Math.max(0, at - 0.01 / fps)), ...input, '-map', '0:v:0', '-frames:v', '1', ...scale, dest]);
    samples.push({ frameIndex: index, timestampSec: at });
  }
  if (!single) {
    if (python) await run(python, [helper, JSON.stringify({ samples })]);
    else {
      const cols = Math.ceil(Math.sqrt(frames));
      await ff(['-i', 'tile%d.png', '-vf', 'tile=' + cols + 'x' + Math.ceil(frames / cols), '-frames:v', '1', 'review.png']);
      meta.warning = '未检测到 python3 + Pillow，使用无标条联系表，帧号和时间见 samples。';
    }
  }
  return { ...meta, samples };
}

export async function inspectMedia(request, projectId, args, settings, env, publish) {
  const mode = args.mode ?? 'storyboard';
  if (args.endSec <= (args.startSec ?? 0) || (args.frameIndex !== undefined && args.timestampSec !== undefined))
    throw new BridgeError('请确保 endSec 大于 startSec，帧号和时间戳只选其一。');
  const { data, ext } = args.outboxFile
    ? { data: await resolveOutboxMedia(args.outboxFile, settings), ext: extOf(args.outboxFile) }
    : await mediaSource(request, projectId, args);
  const video = !['gif', 'webp'].includes(ext);
  const base = { format: ext, bytes: data.length, ...(!video && imageInfo(data, 'image/' + ext)) };
  const dir = await mkdtemp(path.join(tmpdir(), 'dot-review-'));
  try {
    const run = runner(dir, env);
    const backends = await detectBackends(run, env, video);
    if (video ? !backends.ffmpeg : !backends.python)
      return { ...base, warning: video ? '缺少 FFmpeg，请安装 ffmpeg 或 imageio-ffmpeg，或设置 DOT_MCP_FFMPEG_BIN。'
        : '缺少 python3 + Pillow，请安装 Pillow 或设置 DOT_MCP_PYTHON_BIN。' };
    await writeFile(path.join(dir, 'source'), data, { mode: 0o600 });
    const { frames, frameIndex, timestampSec, startSec, endSec } = args;
    const options = { mode, frames, frameIndex, timestampSec, startSec, endSec };
    const meta = video ? await videoReview(ext, options, run, backends)
      : JSON.parse(await run(backends.python, [helper, JSON.stringify(options)]));
    if (meta.rangeError) invalidRange();
    if (mode === 'metadata') return { ...base, ...meta };
    const output = path.join(dir, 'review.png');
    if ((await stat(output)).size > previewLimit) throw new BridgeError('抽取原帧超过 32 MiB，请改用联系表。');
    const image = await publish({ data: await readFile(output), type: 'image/png', name: mode === 'frame' ? '高清原帧' : '审片联系表' });
    return { ...base, ...meta, image, imageUrl: image.imageUrl };
  } catch (e) {
    if (e instanceof BridgeError) throw e;
    throw new BridgeError(video ? '视频解码失败，请检查文件和 FFmpeg。' : '动图解码失败，请确认文件完整且 Pillow 支持该格式。');
  } finally { await rm(dir, { recursive: true, force: true, maxRetries: 3 }); }
}
