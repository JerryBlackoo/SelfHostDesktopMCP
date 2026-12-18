import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import WebSocket from 'ws';
import { lab, until } from './lab.js';

test('trace joins response, audit, agent and proxy; session/heartbeat coalescing and revocation', async t => {
  const e = await lab();
  t.after(e.close);
  const { rpc, call, db, traces } = e;
  for (const name of ['gateway_ping','agent_ping']) {
    const r = await call(name);
    const value = JSON.parse(r.body.result.content[0].text);
    assert.equal(value.trace_id, r.trace);
    await until(() => traces.has(r.trace));
    const evt = traces.get(r.trace);
    assert.equal(evt.session_touch,false);
    const row = db.prepare('select * from audit_logs where tool=?').get(name);
    assert.equal(row.status,'success');
    assert.equal(row.request_id, value.request_id ?? r.trace);
    assert.ok(evt.auth_ms >= 0 && evt.session_ms >= 0 && evt.audit_ms >= 0);
    assert.match(evt.gateway_span_id, /^[a-f0-9]{16}$/);
    assert.ok(evt.serialization_ms >= 0 && evt.rpc_ms >= 0 && evt.request_bytes > 0);
    assert.equal(evt.response_bytes, r.bytes);
    if (name === 'gateway_ping') assert.equal(evt.relay_ms,undefined);
    else {
      assert.equal(evt.request_id, value.request_id);
      assert.ok(evt.agent.agent_ms >= 0);
      assert.match(evt.relay_span_id, /^[a-f0-9]{16}$/);
      assert.match(evt.agent.span_id, /^[a-f0-9]{16}$/);
      assert.equal(evt.agent.parent_span_id, evt.relay_span_id);
      assert.equal(evt.agent.backend_ms,undefined);
    }
  }
  const marker = 'private-content-not-for-perf';
  const r = await call('echo', { text: marker }, { headers: { 'x-request-id':marker } });
  await until(() => traces.has(r.trace));
  assert.match(r.trace,/^[0-9a-f]{32}$/);
  assert.ok(!JSON.stringify([...traces.values()]).includes(marker));
  assert.ok(traces.get(r.trace).agent.backend_ms >= 0);
  const shot = await call('desktop_screenshot',{target:'ui'});
  await until(() => traces.has(shot.trace));
  assert.ok(traces.get(shot.trace).agent.image_bytes_saved > 0);
  assert.ok(shot.body.result._meta.screenshot.data);
  const last = () => db.prepare('select last_seen from devices').get().last_seen;
  const then = last();
  await sleep(650);
  const device = JSON.parse((await call('devices_list')).body.result.content[0].text)[0];
  assert.ok(device.last_seen > then);
  assert.equal(last(),then);
  db.exec("update sessions set last_seen='2000-01-01T00:00:00.000Z'");
  const next = await call('gateway_ping');
  await until(() => traces.has(next.trace));
  assert.equal(traces.get(next.trace).session_touch,true);
  db.exec("update client_tokens set revoked_at='now'");
  assert.equal((await rpc('tools/call',{name:'agent_ping'})).status,401);
});
test('probe and batch obey disabled device tools',async t => {
  const e = await lab({policy:{blocked_tools:['agent_ping','read_files_batch']}});
  t.after(e.close);
  for (const name of ['agent_ping','read_files_batch']) {
    const r = await e.rpc('tools/call',{name,arguments:{files:[{path:'/tmp/file'}]}});
    assert.equal(r.body.result.structuredContent.error.code,'POLICY_DENIED');
  }
});
test('only originating MCP session can cancel; legacy frames, late responses and disconnect', async t => {
  const e = await lab({agent:false,timeout:3});
  t.after(e.close);
  const socket = new WebSocket(e.address.replace('http','ws')+'/device',{
    headers:{authorization:'Bearer '+e.device,'x-device-id':'lab'} });
  t.after(() => socket.terminate());
  const send = x => socket.send(JSON.stringify(x));
  const frames = [];
  socket.on('open',()=>send({type:'hello',device_id:'lab',protocol_version:1,tools:[]}));
  socket.on('message',raw=>frames.push(JSON.parse(raw.toString())));
  await until(()=>frames.some(x=>x.type==='hello_ack'));
  const sid2 = (await e.rpc('initialize')).sid;
  const pending = e.rpc('tools/call',{name:'echo'},{id:777});
  await until(()=>frames.some(x=>x.type==='request'));
  const first = frames.find(x=>x.type==='request');
  const cancel = sid => e.rpc('notifications/cancelled',{requestId:777},{sid,notify:true});
  assert.equal((await cancel(sid2)).status,202);
  await sleep(40);
  assert.ok(!frames.some(x=>x.type==='cancel'));
  assert.equal((await cancel(e.sid)).status,202);
  assert.equal((await pending).body.result.structuredContent.error.code,'CANCELLED');
  await until(()=>frames.some(x=>x.type==='cancel' && x.request_id===first.request_id));
  send({type:'response',request_id:first.request_id,result:{content:[]}});
  const second = e.call('echo');
  await until(()=>frames.filter(x=>x.type==='request').length===2);
  send({type:'response',request_id:frames.at(-1).request_id,result:{content:[{type:'text',text:'ok'}]}});
  assert.equal((await second).body.result.content[0].text,'ok');
  const third = e.rpc('tools/call',{name:'echo'});
  await until(()=>frames.filter(x=>x.type==='request').length===3);
  socket.close();
  assert.equal((await third).body.result.structuredContent.error.code,'DEVICE_OFFLINE');
});
test('stateless authenticated POST avoids 400 handshake cascade while preserving 404/401 and Content-Length', async t => {
  const e = await lab();
  t.after(e.close);
  const { db, traces, address, client } = e;
  const sessionsBefore = db.prepare('select count(*) as n from sessions').get().n;
  const stateless = (method, params = {}, id = 1) => fetch(address + '/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + client },
    body: JSON.stringify({ jsonrpc: '2.0', method, params, ...(id !== null ? { id } : {}) }),
  });

  // Unauthenticated stateless request is still rejected with 401
  const unauth = await fetch(address + '/mcp', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'gateway_ping' } }),
  });
  assert.equal(unauth.status, 401);

  // Unknown Mcp-Session-Id still returns 404 per MCP spec
  const stale = await e.rpc('tools/call', { name: 'gateway_ping' }, { sid: 'non-existent-session' });
  assert.equal(stale.status, 404);

  // Stateless tool calls succeed in 1 round trip with explicit Content-Length and zero session inserts
  const pingRes = await stateless('tools/call', { name: 'gateway_ping' }, 1);
  assert.equal(pingRes.status, 200);
  assert.ok(Number(pingRes.headers.get('content-length')) > 0);
  assert.equal(pingRes.headers.get('transfer-encoding'), null);
  const traceId = pingRes.headers.get('x-request-id');
  const pingBody = await pingRes.json();
  assert.equal(JSON.parse(pingBody.result.content[0].text).ok, true);
  await until(() => traces.has(traceId));
  assert.equal(traces.get(traceId).stateless, true);
  assert.equal(traces.get(traceId).session_touch, false);

  // Stateless device_select updates client_defaults without requiring a session row
  const sel = await stateless('tools/call', { name: 'device_select', arguments: { device_id: 'lab' } }, 1);
  assert.equal(sel.status, 200);
  assert.match((await sel.json()).result.content[0].text, /Selected device lab/);

  // Concurrent stateless calls sharing id:1 never collide with Duplicate active id
  const [a, b] = await Promise.all([
    stateless('tools/call', { name: 'echo', arguments: { text: 'one' } }, 1),
    stateless('tools/call', { name: 'echo', arguments: { text: 'two' } }, 1),
  ]);
  assert.equal(a.status, 200);
  assert.equal(b.status, 200);
  assert.equal((await a.json()).result.content[0].text, 'echo: one');
  assert.equal((await b.json()).result.content[0].text, 'echo: two');

  // Stateless notification returns 202 with Content-Length: 0
  const notif = await stateless('notifications/initialized', {}, null);
  assert.equal(notif.status, 202);
  assert.equal(notif.headers.get('content-length'), '0');
  assert.equal(db.prepare('select count(*) as n from sessions').get().n, sessionsBefore);
});
test('tool_call unwraps gateway_ping, attaches trace_id to tool errors, and traces unknown RPC methods safely', async t => {
  const e = await lab();
  t.after(e.close);
  const { rpc, call, db, traces } = e;

  // tool_call -> gateway_ping succeeds (helps clients with cached tools/list) and audits as gateway_ping
  const via = await call('tool_call', { name: 'gateway_ping' });
  const payload = JSON.parse(via.body.result.content[0].text);
  assert.equal(payload.ok, true);
  assert.equal(payload.trace_id, via.trace);
  await until(() => traces.has(via.trace));
  assert.equal(traces.get(via.trace).kind, 'gateway_ping');
  assert.equal(db.prepare("select count(*) as n from audit_logs where tool='tool_call' and status='success'").get().n, 0);

  // Other meta tools remain blocked via tool_call, and tool errors carry trace_id
  const blocked = await rpc('tools/call', { name: 'tool_call', arguments: { name: 'devices_list' } });
  assert.equal(blocked.body.result.structuredContent.error.code, 'INVALID_ARGUMENT');
  assert.equal(blocked.body.result.structuredContent.error.trace_id, blocked.trace);

  // Standard MCP methods beyond the core 6 are recorded in trace.rpc
  const resList = await rpc('resources/list');
  await until(() => traces.has(resList.trace));
  assert.equal(traces.get(resList.trace).rpc, 'resources/list');
  assert.equal(traces.get(resList.trace).rpc_method, undefined);

  // Safe non-standard RPC methods are captured in trace.rpc_method alongside rpc_error
  const probe = await rpc('openai/probe');
  await until(() => traces.has(probe.trace));
  assert.equal(traces.get(probe.trace).rpc, 'other');
  assert.equal(traces.get(probe.trace).rpc_method, 'openai/probe');
  assert.equal(traces.get(probe.trace).rpc_error, -32601);

  // Unsafe/arbitrary method names are never leaked into perf logs
  const secret = 'secret token with spaces';
  const bad = await rpc(secret);
  await until(() => traces.has(bad.trace));
  assert.equal(traces.get(bad.trace).rpc_method, undefined);
  assert.ok(!JSON.stringify(traces.get(bad.trace)).includes(secret));
});
test('MCP 2026-07-28 server/discover, stateless results, header validation, and legacy coexistence', async t => {
  const e = await lab();
  t.after(e.close);
  const { db, traces, address, client } = e;
  const sessionsBefore = db.prepare('select count(*) as n from sessions').get().n;
  const meta26 = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} };
  const post26 = async (method, params = {}, headers = {}) => {
    const res = await fetch(address + '/mcp', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer ' + client,
        'mcp-protocol-version': '2026-07-28',
        'mcp-method': method,
        ...headers,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 'm1', method, params: { _meta: meta26, ...params } }),
    });
    return { status: res.status, trace: res.headers.get('x-request-id'), body: await res.json() };
  };

  // server/discover advertises 2026-07-28 + capabilities + cache hints without creating sessions
  const disc = await post26('server/discover');
  assert.equal(disc.status, 200);
  assert.equal(disc.body.result.resultType, 'complete');
  assert.equal(disc.body.result.supportedVersions[0], '2026-07-28');
  assert.ok(disc.body.result.supportedVersions.includes('2025-06-18'));
  assert.equal(disc.body.result._meta['io.modelcontextprotocol/serverInfo'].name, 'remote-mcp-gateway');
  assert.ok(disc.body.result.ttlMs > 0);
  assert.equal(disc.body.result.cacheScope, 'public');
  await until(() => traces.has(disc.trace));
  assert.equal(traces.get(disc.trace).rpc, 'server/discover');
  assert.equal(traces.get(disc.trace).protocol_version, '2026-07-28');

  // Modern stateless calls return resultType: complete and ignore stale Mcp-Session-Id headers
  const list = await post26('tools/list', {}, { 'mcp-session-id': 'stale-ignored-in-2026' });
  assert.equal(list.status, 200);
  assert.equal(list.body.result.resultType, 'complete');
  assert.equal(list.body.result.cacheScope, 'private');
  assert.ok(Array.isArray(list.body.result.tools));
  // Compact list stays tiny on the wire (ChatGPT re-fetches without Accept-Encoding)
  assert.ok(JSON.stringify(list.body.result.tools).length < 24_000);
  const echo = list.body.result.tools.find((t) => t.name === 'echo');
  assert.equal(echo.inputSchema.properties.text?.description, undefined);
  assert.deepEqual(echo.inputSchema.properties.device_id, { type: 'string' });

  const ping = await post26('tools/call', { name: 'gateway_ping', arguments: {} }, {
    'mcp-name': '=?base64?' + Buffer.from('gateway_ping').toString('base64') + '?=',
  });
  assert.equal(ping.status, 200);
  assert.equal(ping.body.result.resultType, 'complete');
  assert.equal(JSON.parse(ping.body.result.content[0].text).ok, true);

  const errCall = await post26('tools/call', { name: 'tool_call', arguments: { name: 'devices_list' } }, { 'mcp-name': 'tool_call' });
  assert.equal(errCall.status, 200);
  assert.equal(errCall.body.result.resultType, 'complete');
  assert.equal(errCall.body.result.isError, true);

  for (const [m, key] of [['resources/list', 'resources'], ['resources/templates/list', 'resourceTemplates'], ['prompts/list', 'prompts']]) {
    const r = await post26(m);
    assert.equal(r.status, 200);
    assert.equal(r.body.result.resultType, 'complete');
    assert.equal(r.body.result.cacheScope, 'public');
    assert.ok(Array.isArray(r.body.result[key]));
  }
  assert.equal((await post26('ping')).body.result.resultType, 'complete');

  // Unknown method on 2026-07-28 returns HTTP 404 + JSON-RPC -32601
  const missing = await post26('unknown/method');
  assert.equal(missing.status, 404);
  assert.equal(missing.body.error.code, -32601);

  // Header mismatch returns HTTP 400 + JSON-RPC -32020
  const verMismatch = await post26('ping', {}, { 'mcp-protocol-version': '2025-06-18' });
  assert.equal(verMismatch.status, 400);
  assert.equal(verMismatch.body.error.code, -32020);
  const nameMismatch = await post26('tools/call', { name: 'gateway_ping' }, { 'mcp-name': 'other_tool' });
  assert.equal(nameMismatch.status, 400);
  assert.equal(nameMismatch.body.error.code, -32020);

  // Unsupported protocol version returns HTTP 400 + JSON-RPC -32022 with supported list
  const unsup = await fetch(address + '/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + client, 'mcp-protocol-version': '2099-01-01' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 'u1', method: 'server/discover', params: { _meta: { 'io.modelcontextprotocol/protocolVersion': '2099-01-01' } } }),
  });
  assert.equal(unsup.status, 400);
  const unsupBody = await unsup.json();
  assert.equal(unsupBody.error.code, -32022);
  assert.ok(unsupBody.error.data.supported.includes('2026-07-28'));

  // Zero sessions were created by 2026-07-28 requests; legacy initialize still negotiates 2025-06-18
  assert.equal(db.prepare('select count(*) as n from sessions').get().n, sessionsBefore);
  const legacyInit = await e.rpc('initialize', { protocolVersion: '2025-06-18' });
  assert.equal(legacyInit.body.result.protocolVersion, '2025-06-18');
  assert.equal(legacyInit.body.result.resultType, undefined);
});

test('compact tool discovery cache invalidates stable snapshot and isolates live mode', async t => {
  const e = await lab();
  t.after(e.close);
  const list = async () => (await e.rpc('tools/list')).body.result.tools;
  assert.ok((await list()).some(t=>t.name==='echo'));
  const put = e.db.prepare("UPDATE settings SET value=? WHERE key='builtin_tools'");
  const item = {name:'new_tool',description:'New tool',inputSchema:{type:'object',properties:{text:{type:'string'}}}};
  put.run(JSON.stringify([item]));
  const first = await list(), second = await list();
  assert.deepEqual(first,second);
  assert.ok(first.some(t=>t.name==='new_tool'));
  assert.ok(!first.some(t=>t.name==='echo'));
  e.db.prepare("INSERT INTO client_settings VALUES ('lab','all')").run();
  const live = await list();
  assert.ok(live.some(t=>t.name==='echo'));
  assert.ok(!live.some(t=>t.name==='new_tool'));
  e.db.prepare("UPDATE client_settings SET tool_mode='stable' WHERE client_id='lab'").run();
  put.run('{"malformed":"not an array"}');
  const fallback = await list();
  assert.ok(fallback.some(t=>t.name==='gateway_ping'));
  assert.ok(!fallback.some(t=>t.name==='new_tool'));
  put.run(JSON.stringify([{...item,name:'changed_tool'}]));
  assert.ok((await list()).some(t=>t.name==='changed_tool'));
});
