import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const FRAME_TTL_MS = 90_000;
export const MAX_GUI_STEPS = 20;
export const MAX_FAIL_STREAK = 3;

const frames = new Map();
const STOP_FILES = [
  path.join(os.homedir(), '.config/remote-mcp/desktop-stop'),
  '/tmp/remote-mcp-desktop-stop',
];

let lastFrameId = null;
let enabled = true;
let guiSteps = 0;
let failStreak = 0;
let chain = Promise.resolve();

export function resetSessionForTests() {
  frames.clear();
  lastFrameId = null;
  enabled = true;
  guiSteps = 0;
  failStreak = 0;
  chain = Promise.resolve();
}

export function controlStatus() {
  return { enabled: isEnabled(), gui_steps: guiSteps, max_gui_steps: MAX_GUI_STEPS, last_frame_id: lastFrameId };
}

export function isEnabled() {
  if (!enabled) return false;
  if (process.env.RMCP_DESKTOP_STOP === '1') return false;
  return !STOP_FILES.some((p) => { try { return fs.existsSync(p); } catch { return false; } });
}

export function startControl() {
  enabled = true;
  guiSteps = 0;
  failStreak = 0;
  return controlStatus();
}

export function stopControl() {
  enabled = false;
  return controlStatus();
}

export function rememberFrame(info) {
  const frame = {
    frame_id: info.frame_id,
    width: info.width,
    height: info.height,
    display_width: info.display_width ?? info.width,
    display_height: info.display_height ?? info.height,
    origin_x: info.origin_x ?? 0,
    origin_y: info.origin_y ?? 0,
    monitor_id: info.monitor_id ?? null,
    captured_at: info.captured_at ?? Date.now(),
  };
  frames.set(frame.frame_id, frame);
  lastFrameId = frame.frame_id;
  while (frames.size > 8) {
    const oldest = frames.keys().next().value;
    if (oldest === lastFrameId && frames.size > 1) {
      const second = [...frames.keys()][0] === oldest ? [...frames.keys()][1] : [...frames.keys()][0];
      frames.delete(second);
    } else frames.delete(oldest);
  }
  return frame;
}

export function resolveFrame(frameId, currentDisplay) {
  const id = frameId || lastFrameId;
  if (!id) {
    const err = new Error('没有可用的截图帧，请先调用 desktop_screenshot。');
    err.code = 'FRAME_REQUIRED';
    throw err;
  }
  const frame = frames.get(id);
  if (!frame) {
    const err = new Error('截图帧已失效，请重新截图后再操作。');
    err.code = 'FRAME_EXPIRED';
    throw err;
  }
  const captured = typeof frame.captured_at === 'number' ? frame.captured_at : Date.parse(frame.captured_at);
  if (Number.isFinite(captured) && Date.now() - captured > FRAME_TTL_MS) {
    const err = new Error('截图已过期，请重新截图后再操作。');
    err.code = 'FRAME_EXPIRED';
    throw err;
  }
  if (currentDisplay?.width && currentDisplay?.height) {
    if (currentDisplay.width !== frame.display_width || currentDisplay.height !== frame.display_height
      || (currentDisplay.origin_x ?? 0) !== frame.origin_x || (currentDisplay.origin_y ?? 0) !== frame.origin_y) {
      const err = new Error('屏幕分辨率或布局已变化，请重新截图后再操作。');
      err.code = 'FRAME_EXPIRED';
      throw err;
    }
  }
  return frame;
}

/** Map a normalized 0–1 point on a screenshot to desktop pixels. */
export function mapNormalized(frame, x, y) {
  const nx = Number(x), ny = Number(y);
  if (!Number.isFinite(nx) || !Number.isFinite(ny) || nx < 0 || nx > 1 || ny < 0 || ny > 1) {
    const err = new Error('坐标必须是 0 到 1 之间的归一化值。');
    err.code = 'INVALID_COORDINATE';
    throw err;
  }
  const w = frame.display_width, h = frame.display_height;
  const px = frame.origin_x + Math.min(w - 1, Math.max(0, Math.round(nx * w)));
  const py = frame.origin_y + Math.min(h - 1, Math.max(0, Math.round(ny * h)));
  return { px, py, x: nx, y: ny };
}

export function noteGuiSuccess() {
  guiSteps += 1;
  failStreak = 0;
}

export function noteGuiFailure() {
  failStreak += 1;
}

export function assertCanInput() {
  if (!isEnabled()) {
    const err = new Error('远程控制已停止。调用 desktop_control_start 或清除本地停止文件后才能继续。');
    err.code = 'CONTROL_STOPPED';
    throw err;
  }
  if (guiSteps >= MAX_GUI_STEPS) {
    const err = new Error(`本次控制会话已达到 ${MAX_GUI_STEPS} 步上限，请先 desktop_control_start 开启新会话。`);
    err.code = 'STEP_LIMIT';
    throw err;
  }
  if (failStreak >= MAX_FAIL_STREAK) {
    const err = new Error('连续失败 3 次，已停止自动操作。请检查屏幕后重新开始。');
    err.code = 'FAIL_STREAK';
    throw err;
  }
}

export function serialize(fn) {
  const run = chain.then(fn, fn);
  chain = run.then(() => {}, () => {});
  return run;
}

export function actionResult({ status = 'ok', message, isError = false, ...rest }) {
  const structuredContent = { status, ...rest, message: message ?? null, ...controlStatus() };
  return {
    content: [{ type: 'text', text: message || (status === 'ok' ? 'ok' : status) }],
    structuredContent,
    _meta: {},
    isError: !!isError,
  };
}
