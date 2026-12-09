import { detectSession } from './session-detector.js';
import * as linuxX11 from './platforms/linux-x11.js';
import * as linuxWayland from './platforms/linux-wayland.js';
import * as windows from './platforms/windows.js';
import * as macos from './platforms/macos.js';
import { captureScreenshot, mockScreenshot } from './capture.js';
import { mouseClick, mouseDrag, mouseMove, mouseScroll, keyboardPress, keyboardType } from './input.js';
import { windowFocus, windowsList } from './windows.js';
import { actionResult, controlStatus, rememberFrame, startControl, stopControl } from './session.js';
import { shanghaiNow } from '../../lib/desktop-result.js';

function pickPlatform() {
  if (process.platform === 'linux' && detectSession().type === 'wayland') return linuxWayland;
  if (process.platform === 'win32') return windows;
  if (process.platform === 'darwin') return macos;
  return linuxX11;
}

export function mockAdapter() {
  const calls = [];
  return {
    calls,
    async displayInfo() {
      return { platform: 'mock', width: 2880, height: 1800, origin_x: 0, origin_y: 0, monitors: [{ monitor_id: 'mock-0', primary: true, width: 2880, height: 1800, origin_x: 0, origin_y: 0 }] };
    },
    async moveMouse(px, py) { calls.push(['moveMouse', px, py]); },
    async click(opts) { calls.push(['click', opts]); },
    async drag(opts) { calls.push(['drag', opts]); },
    async scroll(opts) { calls.push(['scroll', opts]); },
    async typeText(text) { calls.push(['typeText', text.length]); },
    async pressKeys(keys) { calls.push(['pressKeys', keys]); },
    async listWindows() { return [{ window_id: '1', title: 'Mock Window', x: 0, y: 0, width: 800, height: 600 }]; },
    async focusWindow(id) { calls.push(['focusWindow', id]); },
  };
}

export function createAdapter({ mock = false } = {}) {
  // Resolve on each operation: the user's login may change after agent startup.
  return mock ? mockAdapter() : new Proxy({}, { get: (_target, key) => {
    if (typeof key !== 'string') return undefined;
    return (...args) => pickPlatform()[key](...args);
  } });
}

const TOOLS = [
  { name: 'desktop_screenshot', description: 'Capture a screenshot of the current desktop and return it as a PNG or JPEG.', inputSchema: { type: 'object', properties: { monitor_id: { type: 'string' }, format: { type: 'string', enum: ['png', 'jpeg'] }, max_width: { type: 'number' }, quality: { type: 'number' } } }, annotations: { readOnlyHint: true, destructiveHint: false } },
  { name: 'desktop_mouse_move', description: 'Move the mouse to a normalized (0–1) point on the last screenshot.', inputSchema: { type: 'object', properties: { x: { type: 'number' }, y: { type: 'number' }, frame_id: { type: 'string' }, monitor_id: { type: 'string' } }, required: ['x', 'y'] }, annotations: { readOnlyHint: false, destructiveHint: false } },
  { name: 'desktop_mouse_click', description: 'Click at a normalized (0–1) point on the last screenshot (left/right/middle, single or double).', inputSchema: { type: 'object', properties: { x: { type: 'number' }, y: { type: 'number' }, button: { type: 'string', enum: ['left', 'right', 'middle'] }, click_count: { type: 'number' }, frame_id: { type: 'string' }, monitor_id: { type: 'string' } }, required: ['x', 'y'] }, annotations: { readOnlyHint: false, destructiveHint: false } },
  { name: 'desktop_mouse_drag', description: 'Drag from (x,y) to (x2,y2) in normalized 0–1 screenshot coordinates.', inputSchema: { type: 'object', properties: { x: { type: 'number' }, y: { type: 'number' }, x2: { type: 'number' }, y2: { type: 'number' }, button: { type: 'string', enum: ['left', 'right', 'middle'] }, frame_id: { type: 'string' } }, required: ['x', 'y', 'x2', 'y2'] }, annotations: { readOnlyHint: false, destructiveHint: false } },
  { name: 'desktop_mouse_scroll', description: 'Scroll the mouse wheel. dy>0 scrolls down, dx>0 scrolls right. Optional (x,y) first moves to that normalized point.', inputSchema: { type: 'object', properties: { dx: { type: 'number' }, dy: { type: 'number' }, x: { type: 'number' }, y: { type: 'number' }, frame_id: { type: 'string' } } }, annotations: { readOnlyHint: false, destructiveHint: false } },
  { name: 'desktop_keyboard_type', description: 'Type text at the current focus. The typed characters are not written to logs.', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] }, annotations: { readOnlyHint: false, destructiveHint: false } },
  { name: 'desktop_keyboard_press', description: 'Press a key or combination, e.g. Return or ctrl+c. Key names are allow-listed.', inputSchema: { type: 'object', properties: { keys: { type: 'array', items: { type: 'string' } }, key: { type: 'string' } } }, annotations: { readOnlyHint: false, destructiveHint: false } },
  { name: 'desktop_windows_list', description: 'List visible windows (id, title, geometry).', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true, destructiveHint: false } },
  { name: 'desktop_window_focus', description: 'Focus a window by window_id from desktop_windows_list.', inputSchema: { type: 'object', properties: { window_id: { type: 'string' } }, required: ['window_id'] }, annotations: { readOnlyHint: false, destructiveHint: false } },
  { name: 'desktop_display_info', description: 'Return display platform, resolution, and monitor layout.', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true, destructiveHint: false } },
  { name: 'desktop_control_stop', description: 'Stop remote mouse/keyboard control on this device until desktop_control_start (or the agent is restarted).', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: false, destructiveHint: false } },
  { name: 'desktop_control_start', description: 'Start or reset a desktop control session (clears the 20-step and failure limits). Observation/screenshots still work while stopped.', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: false, destructiveHint: false } },
];

async function withDisplayGeometry(shot, adapter) {
  if (shot.isError) return shot;
  try {
    const sc = shot.structuredContent ?? {};
    const info = sc.platform === 'linux-wayland' && sc.display_width && sc.display_height
      ? {platform:sc.platform,width:sc.display_width,height:sc.display_height,origin_x:sc.origin_x,origin_y:sc.origin_y,monitors:sc.monitors}
      : await adapter.displayInfo();
    if (info.width && info.height) {
      sc.display_width = info.width;
      sc.display_height = info.height;
      sc.origin_x = info.origin_x ?? 0;
      sc.origin_y = info.origin_y ?? 0;
      sc.monitors = info.monitors;
      sc.platform = info.platform;
      if (sc.frame_id) {
        rememberFrame({
          frame_id: sc.frame_id,
          width: sc.width,
          height: sc.height,
          display_width: info.width,
          display_height: info.height,
          origin_x: info.origin_x ?? 0,
          origin_y: info.origin_y ?? 0,
          captured_at: Date.parse(sc.captured_at) || Date.now(),
          monitor_id: sc.monitor_id ?? null,
        });
      }
    }
    shot.structuredContent = sc;
  } catch { /* capture still succeeds without geometry */ }
  return shot;
}

export function desktopConn({ mock = false } = {}) {
  const adapter = createAdapter({ mock });
  return {
    adapter,
    listTools: async () => TOOLS,
    callTool: async (name, a) => {
      const args = a ?? {};
      switch (name) {
        case 'desktop_screenshot': {
          const shot = mock ? await mockScreenshot() : await captureScreenshot(args);
          return withDisplayGeometry(shot, adapter);
        }
        case 'desktop_mouse_move': return mouseMove(adapter, args);
        case 'desktop_mouse_click': return mouseClick(adapter, args);
        case 'desktop_mouse_drag': return mouseDrag(adapter, args);
        case 'desktop_mouse_scroll': return mouseScroll(adapter, args);
        case 'desktop_keyboard_type': return keyboardType(adapter, args);
        case 'desktop_keyboard_press': return keyboardPress(adapter, args);
        case 'desktop_windows_list': return windowsList(adapter);
        case 'desktop_window_focus': return windowFocus(adapter, args);
        case 'desktop_display_info': {
          try {
            const info = await adapter.displayInfo();
            return actionResult({ status: info.authorization === 'required' ? 'authorization_required' : info.authorization === 'locked' ? 'locked' : 'ok', message: info.width && info.height ? `${info.width}×${info.height} (${info.platform}) at ${shanghaiNow()}.` : `${info.platform}: ${info.reason || 'display unavailable'}`, tool: 'desktop_display_info', ...info });
          } catch (e) {
            return actionResult({ status: 'error', message: String(e.message || e).slice(0, 200), isError: true, error_code: e.code || 'INPUT_ERROR' });
          }
        }
        case 'desktop_control_stop': {
          const st = stopControl();
          return actionResult({ status: 'stopped', message: 'Remote desktop input is stopped.', tool: 'desktop_control_stop', ...st });
        }
        case 'desktop_control_start': {
          const st = startControl();
          return actionResult({ status: 'ok', message: 'Remote desktop input is enabled.', tool: 'desktop_control_start', ...st });
        }
        default: {
          const err = new Error(`unknown tool ${name}`);
          err.code = 'UNKNOWN_TOOL';
          throw err;
        }
      }
    },
    close: async () => {},
  };
}

export { controlStatus };
