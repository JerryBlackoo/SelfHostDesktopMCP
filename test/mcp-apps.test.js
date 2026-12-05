import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { DESKTOP_UI_URI, pngDimensions } from '../lib/desktop-result.js';

const PORT = 18770, BASE = `http://127.0.0.1:${PORT}`;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rmcp-apps-'));
const dbPath = path.join(tmp, 'g.db');
const env = { ...process.env, RMCP_DB: dbPath };
const procs = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const admin = (...a) => execFileSync('node', ['gateway/admin.js', ...a], { env, encoding: 'utf8' });
const grab = (out, k) => new RegExp(`${k}:\\s+(\\S+)`).exec(out)[1];
const FIXTURE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../gateway/mcp-apps/test-preview.png');

let clientTok, adminTok, devSecret, agent, sid;

function startAgent(secret = devSecret, id = 'dev1') {
  const cfg = path.join(tmp, `${id}.json`);
  fs.writeFileSync(cfg, JSON.stringify({ gateway: `ws://127.0.0.1:${PORT}/device`, device_id: id, device_secret: secret }), { mode: 0o600 });
  const p = spawn('node', ['agent/agent.js', '--config', cfg, '--mock'], { stdio: 'pipe' });
  procs.push(p); return p;
}

async function rpc(method, params, { token = clientTok, session = sid } = {}) {
  const r = await fetch(`${BASE}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream',
      ...(token ? { authorization: `Bearer ${token}` } : {}), ...(session ? { 'mcp-session-id': session } : {}) },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  return { status: r.status, headers: r.headers, body: await r.json().catch(() => null) };
}

before(async () => {
  clientTok = grab(admin('client-create', 'tester'), 'client_token');
  adminTok = grab(admin('client-create', 'root', '--admin'), 'client_token');
  devSecret = grab(admin('device-create', 'dev1'), 'device_secret');
  procs.push(spawn('node', ['gateway/server.js', '--port', String(PORT), '--db', dbPath], { stdio: 'pipe' }));
  for (let i = 0; i < 50; i++) { try { if ((await fetch(`${BASE}/health`)).ok) break; } catch {} await sleep(100); }
});
after(() => { procs.forEach((p) => p.kill()); fs.rmSync(tmp, { recursive: true, force: true }); });

test('initialize advertises resources and MCP Apps UI', async () => {
  const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } }, { session: null });
  assert.equal(init.status, 200);
  sid = init.headers.get('mcp-session-id'); assert.ok(sid);
  const caps = init.body.result.capabilities;
  assert.equal(caps.tools.listChanged, false);
  assert.equal(caps.resources.listChanged, false);
  assert.deepEqual(caps.extensions['io.modelcontextprotocol/ui'].mimeTypes, ['text/html;profile=mcp-app']);
});

test('resources/list and resources/read serve the viewer', async () => {
  const list = await rpc('resources/list');
  assert.equal(list.status, 200);
  const res = list.body.result.resources.find((r) => r.uri === DESKTOP_UI_URI);
  assert.ok(res, 'viewer resource is listed');
  assert.equal(res.mimeType, 'text/html;profile=mcp-app');

  const read = await rpc('resources/read', { uri: DESKTOP_UI_URI });
  const doc = read.body.result.contents[0];
  assert.equal(doc.mimeType, 'text/html;profile=mcp-app');
  assert.match(doc.text, /id="desktop-viewer"/);
  assert.match(doc.text, /id="screen"/);
  assert.match(doc.text, /刷新截图/);
  assert.match(doc.text, /正在加载截图/);
  assert.deepEqual(doc._meta['openai/ui'].availableDisplayModes, ['inline']);
  assert.doesNotMatch(doc.text, /id="(?:control|kbd-toggle|fullscreen)"/);
  // The served bundle (not just the source template) must contain every
  // required control or its initialization aborts before the host handshake.
  for (const id of ['refresh', 'zoom', 'download', 'save']) {
    assert.ok(doc.text.includes('id="' + id + '"'), 'missing viewer control: ' + id);
  }
  assert.doesNotMatch(doc.text, /(?:src|href)="\.\/(?:app\.js|style\.css)"/);


  for (const uri of ['ui://remote-desktop/viewer.html', 'ui://remote-desktop/viewer-v2.html', 'ui://remote-desktop/viewer-v3.html']) {
    const old = (await rpc('resources/read',{uri})).body.result.contents[0];
    assert.equal(old.uri, uri);
    assert.equal(old.text, doc.text);
  }
  const missing = await rpc('resources/read', { uri: 'ui://nope' });
  assert.equal(missing.body.error.code, -32602);
});

test('only the dedicated show tool mounts a card; the fixed fixture is still available', async () => {
  const tools = (await rpc('tools/list')).body.result.tools;
  const show = tools.find((t) => t.name === 'show_desktop_screenshot');
  assert.equal(show._meta.ui.resourceUri, DESKTOP_UI_URI);
  assert.equal(show._meta['openai/outputTemplate'], DESKTOP_UI_URI);
  const tool = tools.find(t => t.name === 'desktop_viewer_refresh');
  assert.deepEqual(tool._meta.ui, { visibility:['app'] });
  const widgetTools = tools.filter(t=>t._meta?.ui?.resourceUri);
  assert.deepEqual(widgetTools.map(t=>t.name).sort(), ['show_desktop_screenshot']);

  const r = await rpc('tools/call', { name: 'show_desktop_screenshot', arguments: {test_image:true} });
  assert.equal(r.status, 200);
  const result = r.body.result;
  assert.equal(result.structuredContent.status, 'ok');
  assert.equal(result.structuredContent.source, 'fixed_test');
  assert.equal(result.structuredContent.width, 480);
  assert.equal(result.structuredContent.height, 270);
  assert.match(result.structuredContent.captured_at, /\+08:00$/);
  assert.ok(!result.content.some(c => c.type === 'image'));
  assert.equal(result.structuredContent.image_data_url, undefined);
  const img = result._meta.screenshot;
  const fixture = fs.readFileSync(FIXTURE);
  assert.equal(img.mimeType, 'image/png');
  assert.equal(img.data, fixture.toString('base64'));
  assert.equal(pngDimensions(Buffer.from(img.data, 'base64')).width, 480);
  assert.match(result.content[0].text, /not a live desktop capture/i);
});

test('desktop_screenshot reports offline when no agent is connected', async () => {
  const r = await rpc('tools/call', { name: 'desktop_screenshot', arguments: { device_id: 'dev1' } });
  assert.equal(r.body.result.structuredContent.status, 'offline');
  assert.equal(r.body.result.structuredContent.device_id, 'dev1');
  assert.equal(r.body.result.isError, true);
  assert.ok(!r.body.result.content.some((c) => c.type === 'image'));
  assert.match(r.body.result.content[0].text, /电脑离线/);
});

test('desktop_screenshot with a mock agent returns the fixture image', async () => {
  agent = startAgent();
  for (let i = 0; i < 40; i++) {
    const devs = JSON.parse((await rpc('tools/call', { name: 'devices_list' })).body.result.content[0].text);
    if (devs.find((d) => d.device_id === 'dev1')?.status === 'online') break;
    await sleep(100);
  }
  await rpc('tools/call', { name: 'device_select', arguments: { device_id: 'dev1' } });
  const r = await rpc('tools/call', { name: 'desktop_screenshot', arguments: {} });
  const result = r.body.result;
  assert.equal(result.structuredContent.status, 'ok');
  assert.equal(result.structuredContent.device_id, 'dev1');
  assert.equal(result.structuredContent.source, 'mock');
  const img = result.content.find((c) => c.type === 'image');
  assert.equal(img.data, fs.readFileSync(FIXTURE).toString('base64'));
  assert.equal(result._meta.screenshot.data, img.data);
});

test('widget-only screenshot keeps image bytes out of model-visible fields', async () => {
  const { body } = await rpc('tools/call', { name: 'desktop_screenshot', arguments: { device_id: 'dev1', target: 'ui' } });
  const r = body.result;
  assert.equal(r.structuredContent.status, 'ok');
  assert.ok(r.structuredContent.frame_id);
  assert.equal(r.structuredContent.image_data_url, undefined);
  assert.ok(!r.content.some((c) => c.type === 'image'));
  assert.equal(r._meta.screenshot.data, fs.readFileSync(FIXTURE).toString('base64'));
});

test('show tool captures a single image for its viewer without model-visible image bytes', async () => {
  const { body } = await rpc('tools/call', {name:'show_desktop_screenshot',arguments:{device_id:'dev1'}});
  const result=body.result;
  assert.equal(result.structuredContent.status,'ok');
  assert.equal(result.structuredContent.device_id,'dev1');
  assert.ok(!result.content.some(c=>c.type==='image'));
  assert.equal(result._meta.screenshot.data,fs.readFileSync(FIXTURE).toString('base64'));
});

test('model-only and dual screenshot outputs never duplicate bytes into structured fields', async () => {
  for (const target of ['model','both']) {
    const {body}=await rpc('tools/call',{name:'desktop_screenshot',arguments:{device_id:'dev1',target}});
    const r=body.result;
    assert.equal(r.structuredContent.image_data_url,undefined);
    assert.equal(r.content.filter(c=>c.type==='image').length,1);
    assert.equal(Boolean(r._meta.screenshot),target==='both');
  }
});

test('authorized PNG handoff is private and can be redeemed exactly once', async () => {
  const { body } = await rpc('tools/call', { name: 'desktop_viewer_refresh', arguments: { device_id: 'dev1', download: true } });
  const result = body.result;
  assert.equal(result.structuredContent.status, 'ok');
  assert.equal(result.structuredContent.download, undefined);
  const link = new URL(result._meta.download.url);
  assert.equal(link.origin, BASE);
  const page = await fetch(link);
  assert.equal(page.status, 200);
  assert.match(page.headers.get('cache-control'), /no-store/);
  assert.ok(!(await page.text()).includes(link.hash.slice(1)));
  const token = link.hash.slice(1);
  const request = origin => fetch(link, { method:'POST', headers:{ origin, 'content-type':'application/x-www-form-urlencoded' }, body:new URLSearchParams({code:token}) });
  assert.equal((await request('http://bad.test')).status, 403);
  const [a,b] = await Promise.all([request(BASE),request(BASE)]);
  assert.deepEqual([a.status,b.status].sort(),[200,404]);
  const file = a.status===200?a:b;
  assert.match(file.headers.get('content-disposition'),/attachment/);
  assert.deepEqual(Buffer.from(await file.arrayBuffer()),fs.readFileSync(FIXTURE));
});

test('audit logs do not contain screenshot bytes', () => {
  const db = new DatabaseSync(dbPath);
  const rows = db.prepare('SELECT * FROM audit_logs').all();
  assert.ok(rows.some((r) => r.tool === 'show_desktop_screenshot' && r.status === 'success'));
  const blob = JSON.stringify(rows);
  assert.ok(!blob.includes(fs.readFileSync(FIXTURE).toString('base64')));
  assert.ok(!blob.includes('image_data_url'));
  assert.ok(!/iVBOR/.test(blob));
});
