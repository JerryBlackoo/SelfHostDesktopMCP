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
    if (name === 'gateway_ping') assert.equal(evt.relay_ms,undefined);
    else {
      assert.equal(evt.request_id, value.request_id);
      assert.ok(evt.agent.agent_ms >= 0);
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
