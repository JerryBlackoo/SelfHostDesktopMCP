import { promisify } from 'node:util';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { lab, freePort, until } from '../test/performance/lab.js';

// Unprivileged, disposable proxy. Only the port numbers and log paths differ.
const nginx = process.env.NGINX_BIN || 'nginx';
let proxy, stopped;
try {
  const fixture = await lab({ configure: async ({ port, home }) => {
    const listen = await freePort();
    const base = 'http://127.0.0.1:' + listen;
    const http = fs.readFileSync('deploy/nginx/http.inc','utf8').replace('127.0.0.1:8765', '127.0.0.1:' + port);
    const routes = fs.readFileSync('deploy/nginx/routes.inc','utf8').replace('/var/log/nginx/mcp-perf.log', home + '/perf.log');
    const temp = ['client_body','proxy','fastcgi','scgi','uwsgi'].map(t => t + '_temp_path ' + home + '/' + t + ';').join('\n');
    fs.writeFileSync(home + '/nginx.conf', `daemon off; master_process off; pid ${home}/pid;
      error_log stderr; events {} http { ${temp} access_log off; ${http}
      server { listen 127.0.0.1:${listen}; ${routes}
        location / { proxy_set_header X-Forwarded-For $remote_addr; proxy_pass http://rmcp_backend; }
      }}`);
    const args = ['-p',home + '/','-c',home + '/nginx.conf','-e','stderr'];
    execFileSync(nginx, [...args,'-t'], { stdio:'inherit' });
    proxy = spawn(nginx, args, { stdio:'inherit' });
    stopped = once(proxy,'exit');
    await until(async () => (await fetch(base + '/health').catch(() => null))?.ok);
    return base;
  } });
  try {
    const { base, rpc, call, traces, home } = fixture;
    assert.equal((await fetch(base + '/api/devices')).status,404);
    assert.equal((await rpc('initialize', {}, { base, client: 'rejected' })).status,401);
    const init = await rpc('initialize', {}, { base });
    assert.ok(init.sid);
    for (const name of ['gateway_ping','agent_ping','echo']) {
      const r = await call(name, { ...(name === 'echo' && { text: 'hidden-marker' }) },
        { base, sid: init.sid, headers:{ 'x-request-id':'a'.repeat(32) } });
      assert.notEqual(r.trace,'a'.repeat(32));
      await until(() => traces.has(r.trace));
      const log = fs.readFileSync(home + '/perf.log','utf8');
      assert.doesNotMatch(log,/hidden-marker|rejected|Bearer/);
      const edge = log.trim().split('\n').map(JSON.parse).find(e => e.trace_id === r.trace);
      assert.equal(edge?.status,200);
      assert.equal(edge.rpc,'tools/call');
      assert.equal(edge.kind,name === 'echo' ? 'other' : name);
      assert.ok(edge.request_length > 0 && edge.http_version && edge.connection);
      assert.ok(traces.get(r.trace).connection_requests > 1);
    }
    const probe = await promisify(execFile)('python3', ['scripts/probe.py',base,'--device','lab','-n','3'],
      { env:{PATH:process.env.PATH,RMCP_PROBE_TOKEN:fixture.client} });
    const clients = probe.stdout.trim().split('\n').map(JSON.parse);
    await until(() => clients.every(r => traces.has(r.trace_id)));
    const clientLog = home + '/client.jsonl', gatewayLog = home + '/gateway.jsonl';
    fs.writeFileSync(clientLog,probe.stdout);
    fs.writeFileSync(gatewayLog,[...traces.values()].map(e => JSON.stringify(e)).join('\n'));
    const report = JSON.parse(execFileSync('python3', ['scripts/trace-report.py',
      clientLog, gatewayLog, home + '/perf.log'], {encoding:'utf8'}));
    assert.equal(report.matched_200,7);
    assert.equal(report.rpc.initialize,3); // direct fixture, proxied test, external probe
    assert.equal(clients.filter(r => r.kind === "initialize").length,1);
    assert.ok(!probe.stdout.includes(fixture.client));
    assert.equal(report.duplicate_ids,0);
    assert.equal(report.by_kind['legacy/agent_ping/warm-run'].total_ms.n,3);
    console.log('PASS probe tooling and 7 client/edge/gateway correlations');
    console.log('PASS nginx -t, auth, API isolation, WS, HTTP reuse, redaction and trace correlation');
  } finally {
    proxy.kill('SIGTERM');
    await stopped;
    await fixture.close();
  }
} finally { if (proxy?.exitCode === null) proxy.kill(); }
