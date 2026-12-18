import path from 'node:path';
import fs from 'node:fs';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { lab, until } from '../test/performance/lab.js';

function distribution(values) {
  const sorted = values.filter(Number.isFinite).sort((a,b) => a-b);
  if (!sorted.length) return null;
  const pct = p => +sorted[Math.ceil(p * sorted.length) - 1].toFixed(3);
  return { n: sorted.length, p50: pct(.5), p95: pct(.95), p99: pct(.99) };
}
const { RMCP_BENCH_COMMANDER: commander, RMCP_BENCH_ROOT: root } = process.env;
const soak = Number(process.env.RMCP_SOAK_SECONDS || 0);
const scale = Number(process.env.RMCP_BENCH_SCALE || 1);
if (!Number.isSafeInteger(scale) || scale < 1 || scale > 10) throw Error('Invalid benchmark scale');
if (!Number.isFinite(soak) || soak < 0 || soak > 86400) throw Error('Invalid soak duration');
const env = await lab({ root, commander });
let errors = 0;
try {
  const { call, home, traces, rpc } = env;
  const names = (await rpc('tools/list')).body.result.tools.map(t => t.name);
  const project = path.join(home, 'benchmark-project');
  fs.mkdirSync(project);
  const files = Array.from({ length: 10 }, (_,i) => {
    const file = path.join(project, 'file' + i + '.txt');
    fs.writeFileSync(file, 'sample-' + i + '\n');
    return { path: file };
  });
  const large = path.join(home, 'large.txt');
  fs.writeFileSync(large, ('a'.repeat(127)+'\n').repeat(512));
  const cases = [['devices_list', 100, () => call('devices_list')],
    ['tools_list', 100, async () => {
      const r = await rpc('tools/list');
      assert.equal(r.status,200);
      assert.ok(r.body.result.tools.some(t=>t.name==='devices_list'));
      return r;
    }]];
  if (names.includes('gateway_ping')) cases.push(['gateway_ping',100, () => call('gateway_ping')]);
  if (names.includes('agent_ping')) cases.push(['agent_ping',100, () => call('agent_ping')]);
  const small = commander ? () => call('read_file',files[0]) : () => call('echo',{text:'sample-0'});
  cases.push(['small',100,small],['large',30,commander ? () => call('read_file',{ path: large, length: 512 })
    : () => call('echo',{text:'a'.repeat(65536)})],
    ['concurrent2',100,small,2],['concurrent5',100,small,5],['concurrent',100,small,10]);
  if (commander) {
    cases.push(['command',100,() => call('start_process',{ command:'printf rmcp-ok',timeout_ms:2000 })]);
    cases.push(['serial10',30,async () => {
      const start = performance.now();
      let bytes = 0;
      for (const file of files) bytes += (await call('read_file',file)).bytes;
      return { bytes, ms: performance.now() - start };
    }]);
    if (names.includes('read_files_batch')) cases.push(['batch10',30,async () => {
      const row = await call('read_files_batch',{files});
      const data = JSON.parse(row.body.result.content[0].text);
      assert.equal(data.files.length,10);
      assert.ok(data.files.every((r,i) => r.content?.includes('sample-' + i)));
      return row;
    }]);
    if (names.includes('read_project_context')) {
      cases.push(['serial_context',30,async () => {
        const start = performance.now();
        const listing = await call('list_directory',{path:project,depth:1});
        assert.ok(listing.body.result.content[0].text.includes('file0.txt'));
        let bytes = listing.bytes;
        for (const [i,file] of files.entries()) {
          const r = await call('read_file',file);
          assert.match(r.body.result.content[0].text,new RegExp('sample-'+i));
          bytes += r.bytes;
        }
        return {bytes,ms:performance.now()-start};
      }],['project_context',30,async () => {
        const row = await call('read_project_context',{root:project,files:files.map(f=>({path:path.basename(f.path)}))});
        const data = JSON.parse(row.body.result.content[0].text);
        assert.equal(data.files.length,10);
        assert.ok(data.directory.content.includes('file0.txt'));
        assert.ok(data.files.every((r,i)=>r.content?.includes('sample-'+i)));
        return row;
      }]);
    }
  }
  console.log(JSON.stringify({ type:'lab', backend: commander ? 'installed-stdio' : 'mock', node:process.version, unit:'ms', scale }));
  let measured = 0;
  for (const [name,count,fn,workers = 1] of cases) {
    const n = count * scale;
    measured += n;
    await fn();
    const rows = [];
    const start = performance.now();
    await Promise.all(Array.from({length:workers}, async (_,i) => {
      for (let j=i; j<n; j+=workers) {
        try {
          const r = await fn();
          if (name === 'small') assert.match(r.body.result.content[0].text,/sample-0/);
          if (name === 'large') assert.ok(r.bytes >= 65536);
          if (name === 'command') assert.match(r.body.result.content[0].text,/rmcp-ok/);
          rows.push({ ms:r.ms, trace:r.trace, bytes:r.bytes });
        } catch { errors++; }
      }
    }));
    const wall = performance.now() - start;
    if (rows.at(-1)?.trace) await until(() => rows.every(r => traces.has(r.trace)));
    const events = rows.map(r => traces.get(r.trace)).filter(Boolean);
    console.log(JSON.stringify({ name, concurrency:workers, errors:n-rows.length, total:distribution(rows.map(r=>r.ms)),
      gateway:distribution(events.map(e=>e.gateway_ms)), relay:distribution(events.map(e=>e.relay_ms)),
      backend:distribution(events.map(e=>e.agent?.backend_ms)), audit:distribution(events.map(e=>e.audit_ms)),
      response_KiB_s:Math.round(rows.reduce((n,r)=>n+r.bytes,0)*1000/1024/wall) }));
  }
  console.log(JSON.stringify({type:'summary', measured, errors, success:measured-errors}));
  if (soak) {
    const start = performance.now();
    let probes = 0, largestGap = 0, previous = Date.now();
    const record = state => console.log(JSON.stringify({
      type: 'soak', state, elapsed_s: Math.floor((performance.now()-start)/1000), at_ms: Date.now(),
      probes, errors, largest_gap_ms: largestGap, ...env.stats(),
    }));
    record('started');
    do {
      try { await call('agent_ping'); probes++; } catch { errors++; }
      const stamp = Date.now();
      largestGap = Math.max(largestGap, stamp - previous);
      previous = stamp;
      if (probes === 1 || probes % 30 === 0) record('running');
      await sleep(Math.min(10000, Math.max(0, soak*1000 - (performance.now()-start))));
    } while (performance.now()-start < soak * 1000);
    const passed = !errors && !env.stats().disconnects && largestGap < 30000;
    record(passed ? 'passed' : 'failed');
    if (!passed) process.exitCode = 1;
  }
  if (errors) process.exitCode = 1;
} finally { await env.close(); }
