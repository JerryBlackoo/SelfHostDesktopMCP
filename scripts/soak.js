import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { lab, until } from '../test/performance/lab.js';

const quantile = (values, p) => {
  if (!values.length) return null;
  const a = [...values].sort((a,b)=>a-b);
  return +a[Math.ceil(p*a.length)-1].toFixed(3);
};
const summarize = values => ({n:values.length,p50:quantile(values,.5),p95:quantile(values,.95),p99:quantile(values,.99)});
const textOf = r => r.body.result.content[0].text;
const parsed = r => JSON.parse(textOf(r));

const duration = Number(process.env.RMCP_SOAK_SECONDS || 7200);
const tickMs = Number(process.env.RMCP_SOAK_TICK_MS || 10000);
const commander = process.env.RMCP_BENCH_COMMANDER;
if (!commander || !path.isAbsolute(commander)) throw Error('Set RMCP_BENCH_COMMANDER to the installed CLI path');
if (!Number.isInteger(duration) || duration < 1 || duration > 86400 ||
    !Number.isInteger(tickMs) || tickMs < 100 || tickMs > 10000) throw Error('Invalid soak settings');

const e = await lab({commander});
const started = performance.now(), counts = {}, timings = {}, gatewayTimes = {};
let errors=0, traceMisses=0, ticks=0, largestGap=0, last=started;
const stop = new AbortController();
const onStop=()=>stop.abort();
process.once('SIGTERM',onStop); process.once('SIGINT',onStop);
function log(row) { console.log(JSON.stringify(row)); }

async function measure(name, fn, check) {
  try {
    const r = await fn();
    check(r);
    assert.ok(r.trace);
    try { await until(()=>e.traces.has(r.trace),2000); }
    catch { traceMisses++; throw Error('Missing trace'); }
    const t = e.traces.get(r.trace);
    assert.equal(t.status,200);
    assert.equal(t.aborted,false);
    assert.ok(Number.isFinite(t.gateway_ms));
    (timings[name] ??= []).push(r.ms);
    (gatewayTimes[name] ??= []).push(t.gateway_ms);
    counts[name]=(counts[name]||0)+1;
  } catch (error) {
    errors++;
    log({type:'soak_error',kind:name,code:error.code || error.name || 'Error'});
  }
}
try {
  const root=path.join(e.home,'soak-project');
  fs.mkdirSync(root);
  const files=Array.from({length:10},(_,i)=>{
    const file=path.join(root,'file'+i+'.txt');
    fs.writeFileSync(file,'marker-'+i+'\n');
    return file;
  });
  fs.writeFileSync(path.join(root,'package.json'),'{"name":"soak-fixture"}');
  const firstStats=e.stats();
  log({type:'mixed_soak',state:'started',duration_s:duration,tick_ms:tickMs,...firstStats});
  do {
    const now=performance.now();
    largestGap=Math.max(largestGap,now-last); last=now;
    await measure('gateway_ping',()=>e.call('gateway_ping'),r=>assert.equal(parsed(r).ok,true));
    await measure('agent_ping',()=>e.call('agent_ping'),r=>assert.equal(parsed(r).ok,true));
    if (ticks%6===0) {
      await measure('tools_list',()=>e.rpc('tools/list'),r=>assert.ok(r.body.result.tools.some(t=>t.name==='read_project_context')));
      await measure('project_context',()=>e.call('read_project_context',{root,files:files.map(p=>({path:path.basename(p)}))}),r=>{
        const data=parsed(r);
        assert.equal(data.files.length,11);
        assert.ok(data.directory.content.includes('file0.txt'));
        for(let i=0;i<10;i++)assert.equal(data.files[i].content,'marker-'+i);
      });
      await measure('read_files_batch',()=>e.call('read_files_batch',{files:files.map(path=>({path}))}),r=>{
        const data=parsed(r);
        assert.equal(data.files.length,10);
        for(let i=0;i<10;i++)assert.equal(data.files[i].content,'marker-'+i);
      });
    }
    if (ticks%30===0) {
      await Promise.all(files.slice(0,5).map((p,i)=>measure('concurrent_read',()=>e.call('read_file',{path:p}),r=>assert.ok(textOf(r).includes('marker-'+i)))));
    }
    ticks++;
    if (ticks===1 || ticks%30===0) {
      log({type:'mixed_soak',state:'running',elapsed_s:Math.floor((performance.now()-started)/1000),ticks,counts,errors,traceMisses,...e.stats(),resource_samples:e.resources.length,latest_resource:e.resources.at(-1)??null});
    }
    const remaining=duration*1000-(performance.now()-started);
    if (remaining>0 && !stop.signal.aborted) {
      try { await sleep(Math.min(remaining,Math.max(0,tickMs-(performance.now()-now))),undefined,{signal:stop.signal}); }
      catch(err){if(err.name!=='AbortError')throw err;}
    }
  } while (!stop.signal.aborted && performance.now()-started<duration*1000);
  const stats=e.stats();
  const integrity=e.db.prepare('PRAGMA integrity_check').get().integrity_check;
  const metrics=e.resources;
  const rss=metrics.map(r=>r.rss_bytes), heap=metrics.map(r=>r.heap_used_bytes);
  const window=Math.max(1,Math.floor(metrics.length/4));
  const first=heap.slice(0,window), lastHeap=heap.slice(-window);
  const growth=heap.length?Math.min(...lastHeap)-Math.min(...first):null;
  const rssGrowth=rss.length?Math.min(...rss.slice(-window))-Math.min(...rss.slice(0,window)):null;
  const resourceGate=duration<60 || metrics.length>=Math.floor(duration/30)-1;
  // Heuristic only: investigate persistent growth; cannot prove absence of all leaks.
  const growthGate=metrics.length<4 || (growth<=32*1024*1024 && rssGrowth<=64*1024*1024);
  const latencyGate=['gateway_ping','agent_ping'].every(k=>gatewayTimes[k]?.length && quantile(gatewayTimes[k],.95)<=20);
  const passed=!stop.signal.aborted && !errors && !traceMisses &&
    stats.disconnects===firstStats.disconnects && stats.connections===firstStats.connections &&
    integrity==='ok' && resourceGate && growthGate && latencyGate && largestGap<Math.max(30000,tickMs*3);
  log({type:'mixed_soak',state:stop.signal.aborted?'interrupted':passed?'passed':'failed',
    elapsed_s:Math.floor((performance.now()-started)/1000),ticks,counts,errors,traceMisses,
    integrity,largest_gap_ms:Math.round(largestGap),...stats,
    latency:Object.fromEntries(Object.entries(timings).map(([k,v])=>[k,summarize(v)])),
    gateway_latency:Object.fromEntries(Object.entries(gatewayTimes).map(([k,v])=>[k,summarize(v)])),
    resources:{n:metrics.length,rss_peak_bytes:rss.length?Math.max(...rss):null,
      heap_low_growth_bytes:growth,rss_low_growth_bytes:rssGrowth,
      gc_count:metrics.reduce((n,r)=>n+r.gc_count,0),loop_samples:e.loopMetrics.length},
    gates:{resourceGate,growthGate,latencyGate}});
  if(!passed)process.exitCode=1;
} finally {
  process.off('SIGTERM',onStop);process.off('SIGINT',onStop);
  await e.close();
}
