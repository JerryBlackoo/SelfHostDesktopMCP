import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { lab } from './lab.js';

const exec = promisify(execFile);
test('probe compares legacy, stateless and modern lifecycle with complete response metrics', async t => {
  const e = await lab();
  t.after(e.close);
  for (const mode of ['legacy', 'stateless', 'modern']) {
    const sessionsBefore = e.db.prepare('select count(*) as n from sessions').get().n;
    const { stdout } = await exec('python3', ['scripts/probe.py', e.address,
      '--device', 'lab', '--mode', mode, '--tools-list', '-n', '2'],
      { env: {...process.env, RMCP_PROBE_TOKEN: e.client}, timeout: 15000 });
    const rows = stdout.trim().split('\n').map(JSON.parse);
    const pings = ['tools/list', 'gateway_ping', 'agent_ping'];
    assert.deepEqual(rows.map(r => r.kind), [
      ...(mode === 'legacy' ? ['initialize','initialized'] :
        mode === 'modern' ? ['server/discover'] : []),
      ...pings, ...pings, ...(mode === 'legacy' ? ['delete'] : []),
    ]);
    assert.ok(rows.every(r => r.mode === mode && r.total_ms >= r.headers_ms &&
      r.request_bytes >= 0 && r.response_bytes >= 0 && /^[a-f0-9]{32}$/.test(r.trace_id)));
    assert.equal(rows[0].connection_reused, false);
    assert.ok(rows.slice(1).every(r => r.connection_reused));
    assert.equal(e.db.prepare('select count(*) as n from sessions').get().n, sessionsBefore);
  }
  const { stdout } = await exec('python3', ['scripts/probe.py', e.address,
    '--device','lab','--mode','stateless','--cold','-n','2'],
    { env: {...process.env, RMCP_PROBE_TOKEN:e.client}, timeout:15000 });
  const cold = stdout.trim().split('\n').map(JSON.parse);
  assert.equal(cold.length, 4);
  assert.ok(cold.every(r => r.cold && !r.connection_reused && r.dns_tcp_ms >= 0));
});

test('trace report filters exact traces and groups different probe workloads', async t => {
  const e = await lab();
  t.after(e.close);
  const { stdout } = await exec('python3', ['scripts/probe.py', e.address,
    '--device','lab','--mode','stateless','--tools-list','-n','2'],
    {env:{...process.env,RMCP_PROBE_TOKEN:e.client},timeout:15000});
  const rows = stdout.trim().split('\n').map(JSON.parse);
  const {writeFileSync} = await import('node:fs');
  const {join} = await import('node:path');
  const clientLog = join(e.home,'client.jsonl'), gatewayLog = join(e.home,'gateway.jsonl');
  writeFileSync(clientLog, stdout);
  writeFileSync(gatewayLog, [...e.traces.values()].map(row=>JSON.stringify(row)).join('\n'));
  const report = JSON.parse((await exec('python3',['scripts/trace-report.py',clientLog,gatewayLog])).stdout);
  assert.equal(report.by_kind['stateless/gateway_ping/warm-run'].total_ms.n,2);
  const selected = rows.find(r=>r.kind==='agent_ping').trace_id;
  const filtered = JSON.parse((await exec('python3',['scripts/trace-report.py','--trace-id',selected,clientLog,gatewayLog])).stdout);
  assert.equal(filtered.counts.mcp_client,1);
  assert.equal(filtered.counts.mcp_http,1);
  assert.deepEqual(filtered.lookup[selected].missing_layers,['mcp_edge']);
  assert.match(filtered.lookup[selected].agent.span_id,/^[a-f0-9]{16}$/);
  assert.ok(!JSON.stringify(filtered).includes(e.client));
});
