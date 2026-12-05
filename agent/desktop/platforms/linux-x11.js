import { setTimeout as delay } from 'node:timers/promises';
import { desktopEnv, which, run } from '../capture.js';

function env() { return desktopEnv(); }

async function xd(args, timeout = 8_000) {
  const e = env();
  const bin = which('xdotool', e);
  if (!bin) throw Object.assign(new Error('未安装 xdotool，无法控制鼠标键盘。'), { code: 'NO_DISPLAY' });
  const out = await run(bin, args, { env: e, timeout, operation: 'X11 ' + args[0], failureCode: 'X11_COMMAND_FAILED' });
  return out.toString('utf8').trim();
}

export async function displayInfo() {
  const e = env();
  const xrandr = which('xrandr', e);
  const monitors = [];
  if (xrandr) {
    const text = (await run(xrandr, ['--current'], { env: e })).toString('utf8');
    for (const line of text.split('\n')) {
      const m = /^(\S+) connected( primary)? (\d+)x(\d+)\+(\d+)\+(\d+)/.exec(line);
      if (!m) continue;
      monitors.push({
        monitor_id: m[1], primary: !!m[2],
        width: Number(m[3]), height: Number(m[4]),
        origin_x: Number(m[5]), origin_y: Number(m[6]),
      });
    }
  }
  if (!monitors.length) {
    const geo = await xd(['getdisplaygeometry']).catch(() => '');
    const [w, h] = geo.split(/\s+/).map(Number);
    if (w && h) monitors.push({ monitor_id: 'default', primary: true, width: w, height: h, origin_x: 0, origin_y: 0 });
  }
  const primary = monitors.find((m) => m.primary) || monitors[0];
  return {
    platform: 'linux-x11',
    width: primary?.width ?? null,
    height: primary?.height ?? null,
    origin_x: primary?.origin_x ?? 0,
    origin_y: primary?.origin_y ?? 0,
    monitors,
  };
}

export async function moveMouse(px, py) {
  await xd(['mousemove', '--', String(px), String(py)]);
}

export async function click({ button = 'left', click_count = 1 } = {}) {
  const btn = button === 'right' ? '3' : button === 'middle' ? '2' : '1';
  const n = click_count === 2 ? 2 : 1;
  const args = n > 1 ? ['click', '--repeat', String(n), '--delay', '80', btn] : ['click', btn];
  await xd(args);
}

export async function drag({ from, to, button = 'left' } = {}) {
  const btn = button === 'right' ? '3' : button === 'middle' ? '2' : '1';
  await xd(['mousemove', '--', String(from.px), String(from.py)]);
  await xd(['mousedown', btn]);
  await xd(['mousemove', '--', String(to.px), String(to.py)]);
  await xd(['mouseup', btn]);
}

export async function scroll({ dx = 0, dy = 0 } = {}) {
  const clicks = [];
  const h = Math.trunc(dx), v = Math.trunc(dy);
  for (let i = 0; i < Math.abs(v); i++) clicks.push(v < 0 ? '4' : '5'); // 4 up, 5 down
  for (let i = 0; i < Math.abs(h); i++) clicks.push(h < 0 ? '6' : '7');
  for (const b of clicks) await xd(['click', b]);
}

export async function typeText(text) {
  // Never pass the text through a shell. xdotool reads the last argument as-is.
  await xd(['type', '--clearmodifiers', '--delay', '8', '--', String(text)], 30_000);
}

export async function pressKeys(keys) {
  await xd(['key', '--clearmodifiers', '--', ...keys]);
}

export async function listWindows() {
  let ids = [];
  try {
    const raw = await xd(['search', '--onlyvisible', '--name', '.*']);
    ids = raw.split(/\s+/).filter(Boolean);
  } catch {
    return [];
  }
  const seen = new Set();
  const out = [];
  for (const id of ids) {
    if (seen.has(id)) continue;
    seen.add(id);
    try {
      const name = await xd(['getwindowname', id]);
      const geo = await xd(['getwindowgeometry', id]);
      const pos = /Position:\s+(-?\d+),(-?\d+)/.exec(geo);
      const dim = /Geometry:\s+(\d+)x(\d+)/.exec(geo);
      out.push({
        window_id: id,
        title: name || '',
        x: pos ? Number(pos[1]) : null,
        y: pos ? Number(pos[2]) : null,
        width: dim ? Number(dim[1]) : null,
        height: dim ? Number(dim[2]) : null,
      });
    } catch { /* skip vanished windows */ }
  }
  return out;
}

export function makeFocusWindow(xdotool, { wait = delay, attempts = 8 } = {}) {
  return async function focusWindow(id) {
    const text = String(id).trim();
    const target = /^(?:[0-9]+|0x[0-9a-f]+)$/i.test(text) ? Number(text) : NaN;
    const error = (code, message) => Object.assign(new Error(message), { code });
    if (!Number.isSafeInteger(target) || target <= 0 || target > 0xffffffff)
      throw error('INVALID_ARGUMENT', 'Invalid X11 window ID; refresh the window list.');
    const active = async () => Number(await xdotool(['getactivewindow'], 300));
    if (await active().catch(() => null) === target) return;
    try { await xdotool(['getwindowgeometry', String(target)], 450); }
    catch (e) {
      if (e.code === 'TIMEOUT') throw error('WINDOW_FOCUS_TIMEOUT', 'X11 did not respond while checking the target window.');
      if (e.code !== 'X11_COMMAND_FAILED') throw e;
      if (/BadWindow|invalid window/i.test(e.message)) throw error('WINDOW_NOT_FOUND', 'X11 window is no longer available; refresh the window list.');
      throw error('WINDOW_QUERY_FAILED', 'X11 could not query the target window.');
    }
    try { await xdotool(['windowactivate', String(target)], 850); }
    catch(e) {
      if (e.code === 'NO_DISPLAY') throw e;
      if (e.code === 'TIMEOUT') throw error('WINDOW_FOCUS_TIMEOUT', 'The window activation request timed out.');
      throw error('WINDOW_ACTIVATION_FAILED', 'X11 did not accept the window activation request.');
    }
    for (let i=0;i<attempts;i++) {
      if (await active().catch(() => null) === target) return;
      if (i+1<attempts) await wait(120);
    }
    throw error('WINDOW_FOCUS_NOT_CONFIRMED', 'The window manager did not confirm focus. Do not send input; refresh the window list.');
  };
}

export const focusWindow = makeFocusWindow(xd);
