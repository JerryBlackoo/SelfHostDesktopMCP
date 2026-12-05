import { App } from '@modelcontextprotocol/ext-apps';

const STATUS = {
  offline: '电脑离线',
  no_display: '没有图形会话',
  too_large: '图片太大',
  error: '截图失败',
  stopped: '远程控制已停止',
  rejected: '请重新截图后再操作',
};

const $ = (id) => document.getElementById(id);
const app = new App({ name: 'Remote Desktop Viewer', version: '1.1.0' });
let connected = false;
let received = false;
let resultTimer;
let legacyTimer;
let liveTimer = null;
let liveFrames = 0;
const LIVE_MS = 1000;
const LIVE_MAX_FRAMES = 60;

function formatTime(iso) {
  if (!iso) return '';
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso);
    const text = new Intl.DateTimeFormat('zh-CN', {
      timeZone: 'Asia/Shanghai',
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
      hourCycle: 'h23',
    }).format(d).replace(/\//g, '-');
    return `${text} (Asia/Shanghai)`;
  } catch {
    return String(iso);
  }
}

function imageFromResult(result) {
  const meta = result?._meta?.screenshot;
  if (meta?.data) return `data:${meta.mimeType || 'image/png'};base64,${meta.data}`;
  const url = result?.structuredContent?.image_data_url;
  if (typeof url === 'string' && url.startsWith('data:')) return url;
  const img = Array.isArray(result?.content) ? result.content.find((c) => c.type === 'image') : null;
  if (img?.data) return `data:${img.mimeType || 'image/png'};base64,${img.data}`;
  return null;
}

function render(result) {
  if (!result) return;
  received = true;
  clearTimeout(resultTimer);
  clearInterval(legacyTimer);
  const sc = result.structuredContent ?? {};
  const src = imageFromResult(result);
  const status = sc.status || (result.isError ? 'error' : (src ? 'ok' : 'waiting'));
  const msg = sc.message || STATUS[status] || (status === 'waiting' ? '等待截图…' : null);

  const label = status === 'ok'
    ? (sc.source === 'fixed_test' ? '固定测试图 · 非实时桌面' : (sc.device_name || sc.device_id || '远程桌面'))
    : (msg || '等待截图…');
  const state = status === 'ok' ? (sc.source === 'fixed_test' ? 'test' : 'ok') : (status === 'waiting' ? 'wait' : 'err');
  $('status').textContent = label;
  $('status').dataset.state = state;

  const screen = $('screen');
  const placeholder = $('placeholder');
  if (src && status === 'ok') {
    screen.src = src;
    screen.hidden = false;
    placeholder.hidden = true;
  } else if (status !== 'ok' || !screen.getAttribute('src')) {
    screen.hidden = true;
    screen.removeAttribute('src');
    placeholder.hidden = false;
    placeholder.textContent = msg || '工具未返回可显示的图片。';
  }

  const bits = [];
  if (sc.width && sc.height) bits.push(`${sc.width} × ${sc.height}`);
  if (sc.mime_type) bits.push((sc.mime_type.split('/')[1] || sc.mime_type).toUpperCase());
  if (sc.captured_at) bits.push(formatTime(sc.captured_at));
  if (bits.length) $('meta').textContent = bits.join(' · ');

  const root = $('desktop-viewer');
  if (sc.tool) root.dataset.tool = sc.tool;
  else if (sc.source === 'fixed_test') root.dataset.tool = 'preview_screenshot';
  if (sc.device_id) root.dataset.deviceId = sc.device_id;
  if (sc.frame_id) root.dataset.frameId = sc.frame_id;
  const canClick = status === 'ok' && !!src && sc.source !== 'fixed_test' && !!sc.frame_id;
  if (!canClick) delete root.dataset.frameId;
  $('live').disabled = !canClick;
  $('kbd-toggle').disabled = !canClick;
  $('fullscreen').disabled = !src;
  if (!canClick) $('kbd-form').hidden = true;
  screen.classList.toggle('clickable', canClick);
  $('refresh').disabled = false;
}

function fromOpenAi() {
  const oai = window.openai;
  if (!oai) return null;
  const metadata = oai.toolResponseMetadata;
  const wrapped = metadata?.mcp_tool_result ?? metadata?.call_tool_result;
  const envelope = wrapped?.mcp_tool_result ?? wrapped ?? {};

  if (!oai.toolOutput && !envelope.content && !envelope._meta && !envelope.structuredContent) return null;
  return {
    structuredContent: envelope.structuredContent ?? oai.toolOutput,
    content: envelope.content,
    _meta: envelope._meta || oai.toolResponseMetadata,
    isError: envelope.isError,
  };
}

async function callServerTool({ name, arguments: args }) {
  if (connected) return app.callServerTool({ name, arguments: args ?? {} });
  if (window.openai?.callTool) return window.openai.callTool(name, args ?? {});
  throw new Error('尚未连接到 ChatGPT 工具。');
}

function toolArgs(extra = {}) {
  const root = $('desktop-viewer');
  const args = { ...extra };
  if (root.dataset.deviceId) args.device_id = root.dataset.deviceId;
  if (root.dataset.frameId && !args.frame_id) args.frame_id = root.dataset.frameId;
  return args;
}

async function refreshShot() {
  const root = $('desktop-viewer');
  const name = root.dataset.tool === 'preview_screenshot' ? 'preview_screenshot' : 'desktop_screenshot';
  const args = {};
  if (root.dataset.deviceId && name === 'desktop_screenshot') args.device_id = root.dataset.deviceId;
  $('refresh').disabled = true;
  $('status').textContent = '正在刷新…';
  try {
    render(await callServerTool({ name, arguments: args }));
  } catch (e) {
    render({ isError: true, structuredContent: { status: 'error', message: e.message || '刷新失败' } });
  }
}

function stopLive() {
  if (liveTimer) { clearInterval(liveTimer); liveTimer = null; }
  liveFrames = 0;
  $('live').setAttribute('aria-pressed', 'false');
  $('live').title = '低频自动刷新';
}

function startLive() {
  stopLive();
  $('live').setAttribute('aria-pressed', 'true');
  $('live').title = '停止自动刷新';
  liveTimer = setInterval(async () => {
    if (document.hidden || $('refresh').disabled) return;
    liveFrames += 1;
    if (liveFrames > LIVE_MAX_FRAMES) { stopLive(); return; }
    await refreshShot();
  }, LIVE_MS);
}

$('refresh').addEventListener('click', () => refreshShot());
$('live').addEventListener('click', () => (liveTimer ? stopLive() : startLive()));
$('kbd-toggle').addEventListener('click', () => {
  const form = $('kbd-form');
  const open = form.hasAttribute('hidden');
  form.toggleAttribute('hidden', !open);
  $('kbd-toggle').setAttribute('aria-pressed', open ? 'true' : 'false');
  if (open) $('kbd-input').focus();
});
$('fullscreen').addEventListener('click', async () => {
  try {
    if (document.fullscreenElement) await document.exitFullscreen();
    else await $('desktop-viewer').requestFullscreen();
  } catch { /* host may block fullscreen */ }
});

$('screen').addEventListener('click', async (event) => {
  const screen = $('screen');
  if (!screen.classList.contains('clickable')) return;
  const rect = screen.getBoundingClientRect();
  if (!rect.width || !rect.height) return;
  const x = Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width));
  const y = Math.min(1, Math.max(0, (event.clientY - rect.top) / rect.height));
  $('status').textContent = '正在点击…';
  try {
    const result = await callServerTool({ name: 'desktop_mouse_click', arguments: toolArgs({ x, y, button: 'left', click_count: 1 }) });
    render(result);
    if (!result?.isError) await refreshShot();
  } catch (e) {
    render({ isError: true, structuredContent: { status: 'error', message: e.message || '点击失败' } });
  }
});

$('kbd-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const text = $('kbd-input').value;
  if (!text || !$('desktop-viewer').dataset.frameId) return;
  $('kbd-send').disabled = true;
  try {
    const result = await callServerTool({ name: 'desktop_keyboard_type', arguments: toolArgs({ text }) });
    $('kbd-input').value = '';
    render(result);
    if (!result?.isError) await refreshShot();
  } catch (e) {
    render({ isError: true, structuredContent: { status: 'error', message: e.message || '输入失败' } });
  } finally {
    $('kbd-send').disabled = false;
  }
});

$('screen').addEventListener('error', () => {
  render({ isError: true, structuredContent: { status: 'error', message: '已收到截图，但图片无法解码或加载。' } });
});

function pendingStatus(message) {
  if (received) return;
  $('status').textContent = message;
  $('placeholder').textContent = message;
}

app.ontoolresult = render;
pendingStatus('预览已加载，正在连接 ChatGPT…');
const readLegacy = () => {
  const result = fromOpenAi();
  if (result) render(result);
};
window.addEventListener('openai:set_globals', readLegacy);
readLegacy();
if (!received) {
  legacyTimer = setInterval(readLegacy, 150);
  resultTimer = setTimeout(() => {
    clearInterval(legacyTimer);
    pendingStatus(connected ? '组件已连接，但没收到截图。请重新调用截图工具。' : '组件已加载，但未能连接 ChatGPT。请刷新连接后重试。');
  }, 8000);
}
if (window.parent !== window) {
  app.connect().then(() => {
    connected = true;
    pendingStatus('组件已连接，等待截图…');
  }).catch(() => {
    pendingStatus('未收到组件连接确认，等待兼容结果…');
  });
}
