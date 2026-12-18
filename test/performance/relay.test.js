import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { relayTo, RelayError } from '../../gateway/relay.js';
import { monitorLoop, monitorResources, recordResourceTraffic } from '../../gateway/performance.js';

function fixture() {
  const frames = [], pending = new Map();
  const ws = { readyState: 1, bufferedAmount: 0, send(data, callback) { frames.push(JSON.parse(data)); callback(); } };
  const dev = { ws, pending };
  return { frames, ws, pending, run: (trace = {}, signal, timeout = 1000) => relayTo(dev,'tools/call',{},timeout,trace,signal) };
}
test('monitor reports non-negative percentiles in ms, stops cleanly', async () => {
  const events = [];
  const stop = monitorLoop(40, e => events.push(e));
  await sleep(180);
  stop();
  const count = events.length;
  assert.ok(count > 0);
  for (const e of events) {
    assert.ok(e.p99_ms >= e.p95_ms && e.p95_ms >= e.p50_ms && e.p50_ms > 0 && e.p99_ms < 10000);
  }
  await sleep(70);
  assert.equal(count, events.length);
});
test('backpressure, offline and send errors release every waiter', async () => {
  const { ws, pending, run } = fixture();
  ws.readyState = 3;
  await assert.rejects(run(),{code:'DEVICE_OFFLINE'});
  ws.readyState = 1;
  ws.bufferedAmount = 4 * 1024 * 1024;
  await assert.rejects(run(),{code:'DEVICE_BUSY'});
  ws.bufferedAmount = 0;
  ws.send = (_,callback) => callback(Error('simulated send failure'));
  await assert.rejects(run(),{code:'SEND_FAILED'});
  ws.send = () => { throw Error('closed'); };
  await assert.rejects(run(),{code:'SEND_FAILED'});
  assert.equal(pending.size,0);
});
test('64 outstanding requests max, completion out of order and allowlisted metrics', async () => {
  const { pending, frames, run } = fixture();
  const traces = Array.from({length:64}, () => ({}));
  const promises = traces.map(t => run(t));
  await assert.rejects(run(),{code:'DEVICE_BUSY'});
  for (let i=63; i>=0; i--) pending.get(frames[i].request_id).finish(null, i, { agent_ms:i, args:'SECRET', backend_ms:-1 });
  assert.deepEqual(await Promise.all(promises), traces.map((_,i)=>i));
  assert.deepEqual(traces[3].agent, {agent_ms:3});
  assert.equal(pending.size,0);
});
test('timeout, abort, late answer and disconnect settle exactly once', async () => {
  const { pending, frames, run } = fixture();
  const control = new AbortController();
  const r = run({}, control.signal);
  const late = pending.get(frames[0].request_id);
  control.abort();
  await assert.rejects(r,{code:'CANCELLED'});
  assert.equal(frames[1].type,'cancel');
  assert.equal(late.finish(null,'late'),false);
  await assert.rejects(run({},control.signal),{code:'CANCELLED'});
  await assert.rejects(run({},undefined,10),{code:'TIMEOUT'});
  assert.equal(frames.at(-1).type,'cancel');
  const last = run();
  pending.get(frames.at(-1).request_id).finish(new RelayError('DEVICE_OFFLINE','offline'));
  await assert.rejects(last,{code:'DEVICE_OFFLINE'});
  assert.equal(pending.size,0);
});

test('resource sampling reports CPU, memory, GC and application byte counters; stops cleanly', async () => {
  const events = [];
  const stop = monitorResources(40, e=>events.push(e));
  recordResourceTraffic(128, 256);
  await sleep(100);
  stop();
  const count = events.length;
  assert.ok(count > 0);
  assert.equal(events.reduce((n,e)=>n+e.requests,0),1);
  assert.equal(events.reduce((n,e)=>n+e.request_bytes,0),128);
  assert.equal(events.reduce((n,e)=>n+e.response_bytes,0),256);
  assert.ok(events.every(e=>e.type==='mcp_resources' && e.cpu_pct_one_core>=0 &&
    e.rss_bytes>0 && e.heap_used_bytes>0 && e.gc_count>=0 && e.gc_ms>=0));
  await sleep(60);
  assert.equal(events.length,count);
});
