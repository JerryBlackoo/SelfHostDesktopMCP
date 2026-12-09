import { displayInfo as liveDisplay } from './platforms/linux-x11.js';
import {
  actionResult, assertCanInput, isEnabled, mapNormalized, noteGuiFailure, noteGuiSuccess,
  resolveFrame, serialize,
} from './session.js';

const BUTTONS = new Set(['left', 'right', 'middle']);
const KEY = /^(?:(?:ctrl|control|alt|shift|super|meta|cmd)\+)*(?:[a-zA-Z0-9]|Return|Enter|Tab|Escape|Esc|BackSpace|Backspace|Delete|Home|End|Left|Right|Up|Down|space|Space|F(?:[1-9]|1[0-9]|2[0-4])|comma|period|slash|minus|equal|semicolon|apostrophe|backslash)$/;
const MAX_TEXT = 2000;

function fail(e) {
  noteGuiFailure();
  const code = e.code || 'INPUT_ERROR';
  const status = code === 'NO_DISPLAY' ? 'no_display' : (code === 'CONTROL_STOPPED' || code === 'STEP_LIMIT' || code === 'FAIL_STREAK' ? 'stopped' : (code === 'FRAME_EXPIRED' || code === 'FRAME_REQUIRED' || code === 'INVALID_COORDINATE' ? 'rejected' : 'error'));
  return actionResult({ status, message: String(e.message || e).slice(0, 200), isError: true, error_code: code });
}

async function currentDisplay(adapter) {
  if (adapter?.displayInfo) {
    const d = await adapter.displayInfo();
    if (d.platform === 'linux-wayland' && (!d.width || !d.height || d.authorization !== 'active')) throw Object.assign(new Error(d.reason || 'Wayland authorization required'), {code:'AUTH_REQUIRED'});
    return d;
  }
  return liveDisplay();
}

async function runInput(adapter, fn) {
  return serialize(async () => {
    try {
      assertCanInput();
      const result = await fn();
      noteGuiSuccess();
      return result;
    } catch (e) {
      return fail(e);
    }
  });
}

export async function mouseMove(adapter, args = {}) {
  return runInput(adapter, async () => {
    const display = await currentDisplay(adapter);
    const frame = resolveFrame(args.frame_id, display);
    const { px, py, x, y } = mapNormalized(frame, args.x, args.y);
    await adapter.moveMouse(px, py);
    return actionResult({ status: 'ok', message: `Mouse moved to ${px},${py}.`, tool: 'desktop_mouse_move', frame_id: frame.frame_id, x, y, px, py });
  });
}

export async function mouseClick(adapter, args = {}) {
  return runInput(adapter, async () => {
    const button = BUTTONS.has(args.button) ? args.button : 'left';
    const click_count = Number(args.click_count) === 2 ? 2 : 1;
    const display = await currentDisplay(adapter);
    const frame = resolveFrame(args.frame_id, display);
    const { px, py, x, y } = mapNormalized(frame, args.x, args.y);
    await adapter.moveMouse(px, py);
    await adapter.click({ button, click_count });
    return actionResult({ status: 'ok', message: `Clicked ${button}${click_count === 2 ? ' (double)' : ''} at ${px},${py}.`, tool: 'desktop_mouse_click', frame_id: frame.frame_id, x, y, px, py, button, click_count });
  });
}

export async function mouseDrag(adapter, args = {}) {
  return runInput(adapter, async () => {
    const button = BUTTONS.has(args.button) ? args.button : 'left';
    const display = await currentDisplay(adapter);
    const frame = resolveFrame(args.frame_id, display);
    const from = mapNormalized(frame, args.x, args.y);
    const to = mapNormalized(frame, args.x2, args.y2);
    await adapter.drag({ from, to, button });
    return actionResult({ status: 'ok', message: `Dragged from ${from.px},${from.py} to ${to.px},${to.py}.`, tool: 'desktop_mouse_drag', frame_id: frame.frame_id, x: from.x, y: from.y, x2: to.x, y2: to.y, px: from.px, py: from.py, px2: to.px, py2: to.py, button });
  });
}

export async function mouseScroll(adapter, args = {}) {
  return runInput(adapter, async () => {
    const display = await currentDisplay(adapter);
    const frame = resolveFrame(args.frame_id, display);
    const at = (args.x != null && args.y != null) ? mapNormalized(frame, args.x, args.y) : null;
    if (at) await adapter.moveMouse(at.px, at.py);
    const dx = Math.max(-20, Math.min(20, Math.trunc(Number(args.dx) || 0)));
    const dy = Math.max(-20, Math.min(20, Math.trunc(Number(args.dy) || 0)));
    await adapter.scroll({ dx, dy });
    return actionResult({ status: 'ok', message: `Scrolled dx=${dx} dy=${dy}.`, tool: 'desktop_mouse_scroll', frame_id: frame.frame_id, dx, dy, ...(at || {}) });
  });
}

export async function keyboardType(adapter, args = {}) {
  return runInput(adapter, async () => {
    const text = typeof args.text === 'string' ? args.text : '';
    if (!text) {
      const err = new Error('text is required');
      err.code = 'INVALID_ARGUMENT';
      throw err;
    }
    if (text.length > MAX_TEXT) {
      const err = new Error(`text longer than ${MAX_TEXT} characters`);
      err.code = 'INVALID_ARGUMENT';
      throw err;
    }
    // Do not log or echo the typed characters (they may be secrets).
    await adapter.typeText(text);
    return actionResult({ status: 'ok', message: `Typed ${text.length} characters.`, tool: 'desktop_keyboard_type', chars: text.length });
  });
}

export async function keyboardPress(adapter, args = {}) {
  return runInput(adapter, async () => {
    const raw = Array.isArray(args.keys) ? args.keys : (typeof args.keys === 'string' ? [args.keys] : (args.key ? [args.key] : []));
    const keys = raw.map((k) => String(k).trim()).filter(Boolean);
    if (!keys.length) {
      const err = new Error('keys is required');
      err.code = 'INVALID_ARGUMENT';
      throw err;
    }
    if (keys.length > 8 || keys.some((k) => !KEY.test(k))) {
      const err = new Error('keys contains an unsupported or unsafe key name');
      err.code = 'INVALID_ARGUMENT';
      throw err;
    }
    await adapter.pressKeys(keys);
    return actionResult({ status: 'ok', message: `Pressed ${keys.join('+')}.`, tool: 'desktop_keyboard_press', keys });
  });
}

export { isEnabled };
