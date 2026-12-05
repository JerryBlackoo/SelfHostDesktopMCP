import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mapNormalized, rememberFrame, resetSessionForTests, resolveFrame, FRAME_TTL_MS } from '../agent/desktop/session.js';
import { desktopConn } from '../agent/desktop/index.js';

beforeEach(() => resetSessionForTests());

test('normalized 50%,40% on 2880×1800 maps to 1440,720', () => {
  const pt = mapNormalized({ display_width: 2880, display_height: 1800, origin_x: 0, origin_y: 0 }, 0.5, 0.4);
  assert.equal(pt.px, 1440);
  assert.equal(pt.py, 720);
});

test('origin offset is applied and 0/1 stay on-screen', () => {
  const origin = mapNormalized({ display_width: 1920, display_height: 1080, origin_x: 2880, origin_y: 0 }, 0, 0);
  assert.deepEqual({ px: origin.px, py: origin.py }, { px: 2880, py: 0 });
  const end = mapNormalized({ display_width: 1920, display_height: 1080, origin_x: 2880, origin_y: 0 }, 1, 1);
  assert.equal(end.px, 2880 + 1919);
  assert.equal(end.py, 1079);
});

test('out-of-range coordinates are rejected', () => {
  assert.throws(() => mapNormalized({ display_width: 100, display_height: 100, origin_x: 0, origin_y: 0 }, -0.1, 0.5), /0 到 1/);
  assert.throws(() => mapNormalized({ display_width: 100, display_height: 100, origin_x: 0, origin_y: 0 }, 0.5, 1.01), /0 到 1/);
});

test('stale or changed-layout frames are rejected', () => {
  rememberFrame({ frame_id: 'frm_old', width: 1280, height: 800, display_width: 2880, display_height: 1800, origin_x: 0, origin_y: 0, captured_at: Date.now() - FRAME_TTL_MS - 1000 });
  assert.throws(() => resolveFrame('frm_old'), /过期/);
  rememberFrame({ frame_id: 'frm_ok', width: 1280, height: 800, display_width: 2880, display_height: 1800, origin_x: 0, origin_y: 0, captured_at: Date.now() });
  assert.throws(() => resolveFrame('frm_ok', { width: 1920, height: 1080, origin_x: 0, origin_y: 0 }), /布局已变化/);
  const live = resolveFrame('frm_ok', { width: 2880, height: 1800, origin_x: 0, origin_y: 0 });
  assert.equal(live.frame_id, 'frm_ok');
});

test('mock agent: screenshot then click 0.5,0.4 hits 1440,720', async () => {
  const conn = desktopConn({ mock: true });
  const shot = await conn.callTool('desktop_screenshot', {});
  assert.equal(shot.structuredContent.status, 'ok');
  assert.equal(shot.structuredContent.display_width, 2880);
  assert.equal(shot.structuredContent.display_height, 1800);
  const click = await conn.callTool('desktop_mouse_click', { x: 0.5, y: 0.4, frame_id: shot.structuredContent.frame_id });
  assert.equal(click.structuredContent.status, 'ok');
  assert.equal(click.structuredContent.px, 1440);
  assert.equal(click.structuredContent.py, 720);
  assert.deepEqual(conn.adapter.calls[0], ['moveMouse', 1440, 720]);
});

test('display_info, windows, drag, scroll, and key press work in mock mode', async () => {
  const conn = desktopConn({ mock: true });
  await conn.callTool('desktop_screenshot', {});
  const info = await conn.callTool('desktop_display_info', {});
  assert.equal(info.structuredContent.platform, 'mock');
  assert.equal(info.structuredContent.width, 2880);
  const wins = await conn.callTool('desktop_windows_list', {});
  assert.equal(wins.structuredContent.windows[0].window_id, '1');
  const focus = await conn.callTool('desktop_window_focus', { window_id: '1' });
  assert.equal(focus.structuredContent.status, 'ok');
  const drag = await conn.callTool('desktop_mouse_drag', { x: 0.1, y: 0.1, x2: 0.2, y2: 0.2 });
  assert.equal(drag.structuredContent.status, 'ok');
  const scroll = await conn.callTool('desktop_mouse_scroll', { dy: 2 });
  assert.equal(scroll.structuredContent.status, 'ok');
  const key = await conn.callTool('desktop_keyboard_press', { keys: ['ctrl+c'] });
  assert.equal(key.structuredContent.status, 'ok');
  const bad = await conn.callTool('desktop_keyboard_press', { keys: ['$(reboot)'] });
  assert.equal(bad.isError, true);
});
