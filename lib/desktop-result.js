import crypto from 'node:crypto';

export const DESKTOP_UI_URI = 'ui://remote-desktop/viewer-v2.html';

export function shanghaiNow() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date());
  const g = (t) => parts.find((p) => p.type === t).value;
  return `${g('year')}-${g('month')}-${g('day')}T${g('hour')}:${g('minute')}:${g('second')}+08:00`;
}

export function frameId() {
  return 'frm_' + crypto.randomBytes(8).toString('hex');
}

export function pngDimensions(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 24 || buf[0] !== 0x89 || buf[1] !== 0x50 || buf[2] !== 0x4e || buf[3] !== 0x47)
    throw new Error('not a png');
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

function statusText(status, message, device_id, source, width, height, captured_at) {
  if (message) return message;
  if (status === 'offline') return `电脑离线${device_id ? `：设备 ${device_id} 当前未连接` : ''}。`;
  if (status === 'no_display') return '没有图形会话。';
  if (status === 'too_large') return '图片太大。';
  if (status === 'ok' && source === 'fixed_test')
    return `Screenshot preview (fixed test image), ${width}×${height}, captured at ${captured_at}. This is not a live desktop capture.`;
  if (status === 'ok')
    return `Screenshot captured successfully (${width}×${height}) at ${captured_at}.`;
  return '截图失败。';
}

/** Build an MCP tool result. Never log the returned image bytes. */
export function screenshotResult({
  status = 'ok',
  source,
  tool,
  device_id = null,
  device_name = null,
  frame_id = null,
  width = null,
  height = null,
  display_width = null,
  display_height = null,
  origin_x = null,
  origin_y = null,
  captured_at = null,
  mime_type = 'image/png',
  image = null,
  message = null,
  isError = false,
} = {}) {
  const when = captured_at ?? shanghaiNow();
  const structuredContent = {
    status, source, tool, device_id, device_name, frame_id, width, height,
    display_width, display_height, origin_x, origin_y,
    captured_at: when, mime_type, message: message ?? null,
  };
  const content = [{ type: 'text', text: statusText(status, message, device_id, source, width, height, when) }];
  const _meta = {};
  if (image && status === 'ok') {
    const data = Buffer.isBuffer(image) ? image.toString('base64') : String(image);
    content.push({ type: 'image', mimeType: mime_type, data });
    structuredContent.image_data_url = `data:${mime_type};base64,${data}`;
    // Skip a third copy when the payload is already large (ChatGPT reads the data URL).
    if (data.length < 400_000) _meta.screenshot = { mimeType: mime_type, data };
  }
  return { content, structuredContent, _meta, isError: !!isError };
}
