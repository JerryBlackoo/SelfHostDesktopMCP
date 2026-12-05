import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { check, loadPolicy } from '../agent/policy.js';
import { desktopConn } from '../agent/desktop/index.js';
import { MAX_GUI_STEPS, resetSessionForTests } from '../agent/desktop/session.js';

beforeEach(() => resetSessionForTests());

test('policy can disable desktop input without blocking screenshots', () => {
  const p = loadPolicy('/nonexistent/policy.json');
  assert.equal(p.allow_desktop_input, true);
  assert.equal(check(p, 'desktop_mouse_click', { x: 0.5, y: 0.5 }), null);
  const off = { ...p, allow_desktop_input: false };
  assert.match(check(off, 'desktop_mouse_click', { x: 0.5, y: 0.5 }), /desktop input is disabled/);
  assert.equal(check(off, 'desktop_screenshot', {}), null);
  assert.equal(check(off, 'desktop_windows_list', {}), null);
  assert.equal(check(off, 'desktop_display_info', {}), null);
});

test('typed text is not returned or kept on the mock adapter, only the length', async () => {
  const conn = desktopConn({ mock: true });
  const secret = 's3cret-password-value';
  const r = await conn.callTool('desktop_keyboard_type', { text: secret });
  assert.equal(r.structuredContent.status, 'ok');
  assert.equal(r.structuredContent.chars, secret.length);
  const blob = JSON.stringify(r);
  assert.ok(!blob.includes(secret));
  assert.deepEqual(conn.adapter.calls, [['typeText', secret.length]]);
});

test('desktop_control_stop blocks further input until start', async () => {
  const conn = desktopConn({ mock: true });
  await conn.callTool('desktop_screenshot', {});
  const stopped = await conn.callTool('desktop_control_stop', {});
  assert.equal(stopped.structuredContent.enabled, false);
  const click = await conn.callTool('desktop_mouse_click', { x: 0.5, y: 0.5 });
  assert.equal(click.isError, true);
  assert.equal(click.structuredContent.error_code, 'CONTROL_STOPPED');
  const shot = await conn.callTool('desktop_screenshot', {});
  assert.equal(shot.structuredContent.status, 'ok');
  await conn.callTool('desktop_control_start', {});
  const again = await conn.callTool('desktop_mouse_click', { x: 0.5, y: 0.5 });
  assert.equal(again.structuredContent.status, 'ok');
});

test('a control session stops after 20 GUI actions', async () => {
  const conn = desktopConn({ mock: true });
  await conn.callTool('desktop_screenshot', {});
  for (let i = 0; i < MAX_GUI_STEPS; i++) {
    const r = await conn.callTool('desktop_mouse_move', { x: 0.1, y: 0.1 });
    assert.equal(r.structuredContent.status, 'ok', `step ${i + 1}`);
  }
  const over = await conn.callTool('desktop_mouse_move', { x: 0.2, y: 0.2 });
  assert.equal(over.isError, true);
  assert.equal(over.structuredContent.error_code, 'STEP_LIMIT');
});
