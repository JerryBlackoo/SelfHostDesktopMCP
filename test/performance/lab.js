import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { newSecret, openDb, now, sha256 } from '../../gateway/db.js';

export async function freePort() {
  const s = net.createServer().listen(0, '127.0.0.1');
  await once(s, 'listening');
  const port = s.address().port;
  await new Promise(resolve => s.close(resolve));
  return port;
}

export async function until(fn, timeout = 12000) {
  const end = performance.now() + timeout;
  while (performance.now() < end) {
    if (await fn()) return;
    await sleep(30);
  }
  throw new Error('Fixture did not become ready');
}

// Disposable gateway and device; no production token, config, desktop or browser grant.
export async function lab({ root = process.cwd(), commander, policy = {}, agent = true,
  perf = true, agentRoot = root, configure, trustedGit = false, extra = {}, timeout = 10 } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'rmcp-lab-'));
  const dbFile = path.join(home, 'test.db'), db = openDb(dbFile);
  const port = await freePort(), address = 'http://127.0.0.1:' + port;
  const client = newSecret(), device = newSecret();
  db.prepare("INSERT INTO client_tokens VALUES ('lab',?,0,?,NULL)").run(sha256(client), now());
  db.prepare("INSERT INTO devices(device_id,secret_hash,created_at) VALUES ('lab',?,?)").run(sha256(device), now());
  const children = [], traces = new Map(), resources = [], loopMetrics = [];
  let connections = 0, disconnects = 0;
  function run(file, args, cwd) {
    const child = spawn(process.execPath, [file, ...args], { cwd, stdio: ['ignore','pipe','pipe'], detached: process.platform !== 'win32',
      env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home, TMPDIR: home,
        RMCP_PERF: perf ? '1' : '0', RMCP_PING_MS: '500', ...extra } });
    children.push(child);
    child.stderr.resume();
    let part = '';
    child.stdout.setEncoding('utf8').on('data', chunk => {
      const lines = (part + chunk).split('\n');
      part = lines.pop();
      for (const line of lines) {
        if (line.includes('device lab connected')) connections++;
        if (line.includes('device lab disconnected')) disconnects++;
        if (!line.startsWith('{')) continue;
        try {
          const event = JSON.parse(line);
          if (event.type === 'mcp_resources' || event.type === 'mcp_loop') {
            const target = event.type === 'mcp_resources' ? resources : loopMetrics;
            target.push(event);
            if (target.length > 3000) target.shift();
          }
          if (event.type === 'mcp_http') {
            traces.set(event.trace_id, event);
            if (traces.size > 3000) traces.delete(traces.keys().next().value);
          }
        } catch {}
      }
    });
    return child;
  }
  let sid, next = 0;
  const rpc = async (method, params = {}, opts = {}) => {
    const id = opts.notify ? undefined : opts.id ?? ++next;
    const session = opts.sid ?? sid;
    const start = performance.now();
    const response = await fetch((opts.base ?? address) + '/mcp', {
      method: 'POST', redirect: 'error', signal: opts.signal ?? AbortSignal.timeout(15000),
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + (opts.client ?? client),
        ...(session && { 'mcp-session-id': session }), ...opts.headers },
      body: JSON.stringify({ jsonrpc: '2.0', method, params, id }),
    });
    const data = await response.text();
    const ms = performance.now() - start;
    const trace = response.headers.get('x-request-id');
    return { ms, trace, status: response.status, sid: response.headers.get('mcp-session-id'),
      bytes: Buffer.byteLength(data), body: data ? JSON.parse(data) : null };
  };
  const call = async (name, args = {}, opts) => {
    const r = await rpc('tools/call', { name, arguments: args }, opts);
    if (r.status !== 200 || !r.body?.result || r.body.result.isError)
      throw Error('Lab call failed: ' + name + ' ' + (r.body?.result?.structuredContent?.error?.code ?? r.status));
    return r;
  };
  async function close() {
    await Promise.all(children.reverse().map(async c => {
      if (c.exitCode !== null || c.signalCode) return;
      const done = once(c, 'exit');
      const kill = signal => {
        try { if (process.platform === 'win32') c.kill(signal); else process.kill(-c.pid, signal); }
        catch (e) { if (e.code !== 'ESRCH') throw e; }
      };
      kill('SIGTERM');
      const timer = setTimeout(() => kill('SIGKILL'), 2000);
      try { await done; } finally { clearTimeout(timer); }
    }));
    db.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
  try {
    let gateway;
    async function switchGateway(dir) {
      const reconnect = !!gateway && agent;
      const count = connections;
      if (gateway) {
        const done = once(gateway, 'exit');
        gateway.kill();
        await done;
      }
      gateway = run('gateway/server.js', ['--host','127.0.0.1','--port',String(port),'--db',dbFile,'--call-timeout',String(timeout)], dir);
      await until(async () => (await fetch(address + '/health').catch(() => null))?.ok);
      if (reconnect) await until(() => connections > count);
    }
    await switchGateway(root);
    const init = await rpc('initialize');
    sid = init.sid;
    if (!sid) throw Error('Lab initialization failed');
    const base = configure ? await configure({ port, home, address }) : address;
    if (agent) {
      if (commander) {
        const dir = path.join(home, '.claude-server-commander');
        fs.mkdirSync(dir, { mode: 0o700 });
        fs.writeFileSync(path.join(dir,'config.json'), JSON.stringify({
          telemetryEnabled: false, allowedDirectories: [home], defaultShell: '/bin/sh',
          welcomeOnboardingEligible: false, pendingWelcomeOnboarding: false,
        }), { mode: 0o600 });
      }
      const config = path.join(home, 'device.json');
      fs.writeFileSync(config, JSON.stringify({ gateway: base.replace(/^http/, 'ws') + '/device',
        device_id: 'lab', device_secret: device,
        ...(trustedGit && {git_status_roots:[path.join(home,'project')]}),
        desktop_commander: commander ? { command: [process.execPath, path.resolve(commander), '--no-onboarding'] } : undefined,
      }), { mode: 0o600 });
      fs.writeFileSync(path.join(home, 'policy.json'), JSON.stringify(policy));
      run('agent/agent.js', ['--config',config,...(commander ? [] : ['--mock'])], agentRoot);
      await until(() => connections > 0, commander ? 35000 : 12000);
    }
    return { call, rpc, sid, home, db, address, base, device, client, traces, resources, loopMetrics, switchGateway, close, stats: () => ({ connections, disconnects }) };
  } catch (err) { await close(); throw err; }
}
