import { imageInfo, publishImage } from './media-store.mjs';
import { redact } from './artifact-reader.mjs';
import { inlineEncoder } from './media-inspector.mjs';

export const inlineLimit = Math.floor(1.2 * 1024 ** 2);
export const totalInlineLimit = Math.floor(3.6 * 1024 ** 2);

// One shared budget across all rows, images and generated frames in the response.
// Keep binary material in MCP image blocks only. Never copy it to structuredContent.
export function imageDelivery(settings, includeBase64, deadline) {
  const blocks = [], warnings = new Set();
  let remaining = totalInlineLimit;
  const encode = inlineEncoder(settings.env ?? process.env, deadline);
  const budgetMessage = '本次内联图片合计上限为 3.6 MiB，请分批或用 get_image 单张获取其余图片本体。';
  const backendMessage = '无法内联返回图片，缺少可用的转码后端或转码失败，请检查 python3 + Pillow、FFmpeg 和图片完整性。';

  async function publish({ data, type, name, outboxFile }) {
    const image = await publishImage(data, { type, name: redact(name) }, settings);
    Object.assign(image, { originalBytes: data.length, originalWidth: image.width, originalHeight: image.height,
      inlineDelivered: false, inlineTranscoded: false, inlineBytes: 0, ...(outboxFile && { outboxFile }) });
    function omit(reason, warn = true) {
      if (warn) warnings.add(reason);
      return Object.assign(image, { inlineOmittedReason: reason, base64Omitted: true });
    }
    if (includeBase64 === false) return omit('调用方已关闭内联图片。', false);
    let bytes = data;
    if (data.length > inlineLimit) {
      if (remaining < 1024) return omit(budgetMessage);
      if (!image.width || !image.height || image.width * image.height > 60000000) return omit(backendMessage);
      try { bytes = await encode(data, image.mimeType, inlineLimit); }
      catch { return omit(backendMessage); }
      if (!bytes) return omit(backendMessage);
    }
    if (bytes.length > remaining) return omit(budgetMessage);
    const { mimeType, width, height } = imageInfo(bytes);
    remaining -= bytes.length;
    blocks.push({ type: 'image', data: bytes.toString('base64'), mimeType });
    return Object.assign(image, { inlineDelivered: true, inlineTranscoded: bytes !== data, inlineBytes: bytes.length,
      inlineWidth: width, inlineHeight: height, inlineMimeType: mimeType, inlineIndex: blocks.length - 1 });
  }

  function finish(response, write = false) {
    response.content.push(...blocks);
    if (warnings.size) {
      const data = response.structuredContent;
      data.warnings = [...new Set([...(data.warnings ?? []), ...warnings])];
      data.base64Omitted = true;
      response.content[0].text += '\n' + [...warnings].join('\n');
      // Never suggest retrying a completed message send.
      if (!write && (includeBase64 === true || !blocks.length)) response.isError = true;
    }
    return response;
  }
  return { publish, finish };
}
