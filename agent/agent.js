#!/usr/bin/env node
// Device agent: outbound WSS to the gateway <-> local MCP server over stdio.
//   agent.js init --gateway wss://host/device --device-id ID --secret S
//   agent.js [run] [--config PATH] [--gateway URL] [--mock]
import fs from 'node:fs';
import { randomBytes } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { loadPolicy, check } from './policy.js';
import { batchTools, runBatch } from './batch.js';
import { resolveBackend } from './backends.js';
import { desktopConn } from './desktop/index.js';
import { sessionEnvironment } from './desktop/session-detector.js';
import { browserCommand, localGrant } from './browser/config.js';

const PROTOCOL_VERSION = 1;
const PING_MS = Number(process.env.RMCP_PING_MS) || 10_000;            // app + protocol ping; short interval keeps phone-hotspot NATs alive
const HANDSHAKE_MS = Number(process.env.RMCP_HANDSHAKE_MS) || 15_000;   // give up on a connection attempt that gets no answer
const LIVENESS_MS = Number(process.env.RMCP_LIVENESS_MS) || 45_000;     // no message (pong) from the gateway for this long => the link is dead
const args = process.argv.slice(2);
const cmd = args[0] && !args[0].startsWith('--') ? args[0] : 'run';
const flag = (n, d) => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : d; };
const has = (n) => args.includes(`--${n}`);
const log = (lvl, msg) => console.log(`[${lvl}] ${msg}`);

const configPath = flag('config', path.join(os.homedir(), '.config', 'remote-mcp', 'device.json'));

if (typeof process.getuid === 'function' && process.getuid() === 0 && !has('allow-root')) {
  console.error('refusing to run as root; use a normal user account'); process.exit(1);
}

if (cmd === 'init') {
  const cfg = {
    gateway: flag('gateway'), device_id: flag('device-id'), device_secret: flag('secret'),
    name: flag('name', flag('device-id')),
    desktop_commander: { command: ['npx', '-y', '@wonderwhy-er/desktop-commander@latest'] },
  };
  if (!cfg.gateway || !cfg.device_id || !cfg.device_secret) { console.error('need --gateway --device-id --secret'); process.exit(2); }
  fs.mkdirSync(path.dirname(configPath), { recursive: true, mode: 0o700 });
  fs.writeFileSync(configPath, JSON.stringify(cfg, null, 2), { mode: 0o600 });
  fs.chmodSync(configPath, 0o600);
  console.log(`wrote ${configPath} (0600)`); process.exit(0);
}

if (cmd === 'pair') {
  const base = (args[1] && !args[1].startsWith('--') ? args[1] : flag('gateway', '')).replace(/\/$/, '').replace(/\/device$/, '');
  if (!/^https?:\/\//.test(base)) { console.error('usage: agent.js pair https://gateway.example.com [--device-id NAME] [--name "Pretty name"]'); process.exit(2); }
  const device_id = flag('device-id', os.hostname().toLowerCase().replace(/\.local$/, '').replace(/[^a-z0-9._-]/g, '-').replace(/^-+/, '')).slice(0, 63);
  const name = flag('name', device_id);
  const post = async (p, body) => { const r = await fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }); return { status: r.status, body: await r.json().catch(() => ({})) }; };
  const req = await post('/pair/request', { device_id, name, hostname: os.hostname(), platform: `${process.platform}-${process.arch}` });
  if (req.status === 404) { console.error('Pairing is closed. On the gateway host run:  node gateway/admin.js pair'); process.exit(1); }
  if (req.status !== 200) { console.error(`pairing refused: ${req.body.error || req.status}`); process.exit(1); }
  console.log(`\nDevice id: ${device_id}\nPairing code:\n\n    ${req.body.code}\n\nApprove it on the gateway (waiting up to ${req.body.expires_in}s)...`);
  const deadline = Date.now() + req.body.expires_in * 1000 + 5000;
  while (Date.now() < deadline) {
    await new Promise((ok) => setTimeout(ok, 2000));
    const r = await post('/pair/poll', { poll_token: req.body.poll_token });
    if (r.body.status === 'approved') {
      const wsUrl = base.replace(/^http/, 'ws') + '/device';
      const cfg = { gateway: wsUrl, device_id: r.body.device_id, device_secret: r.body.device_secret, name,
        desktop_commander: { command: ['npx', '-y', '@wonderwhy-er/desktop-commander@latest'] } };
      fs.mkdirSync(path.dirname(configPath), { recursive: true, mode: 0o700 });
      const tmp = `${configPath}.tmp`; fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2), { mode: 0o600 }); fs.renameSync(tmp, configPath); fs.chmodSync(configPath, 0o600);
      console.log(`Paired. Wrote ${configPath} (0600). Start the agent with:  node agent/agent.js`); process.exit(0);
    }
    if (['denied', 'expired', 'consumed'].includes(r.body.status) || r.status === 404) { console.error(`pairing ${r.body.status || 'ended'}`); process.exit(1); }
  }
  console.error('pairing timed out'); process.exit(1);
}

// ---- load config ------------------------------------------------------------
let cfg;
try { cfg = JSON.parse(fs.readFileSync(configPath, 'utf8')); } catch (e) { console.error(`cannot read ${configPath}: ${e.message}`); process.exit(1); }
if (flag('gateway')) cfg.gateway = flag('gateway');
if (process.env.RMCP_DEVICE_SECRET) cfg.device_secret = process.env.RMCP_DEVICE_SECRET;
if (process.platform !== 'win32' && fs.statSync(configPath).mode & 0o077) log('WARN', `${configPath} is accessible by others; chmod 600 it`);

const policy = loadPolicy(flag('policy', path.join(path.dirname(configPath), 'policy.json')));

// ---- local MCP backends ---------------------------------------------------------
// One "slot" per local MCP server. desktop-commander is built in; the rest are requested by the gateway
// console (see backends.js) and are started/stopped by reconcile(). Tools are exposed as prefix+name.
const START_TIMEOUT_MS = 120_000;
let shuttingDown = false;
let sock = null;                       // current gateway socket
const slots = new Map();               // name -> slot
const routes = new Map();              // exposed tool name -> { slot, real, tool }
let queue = Promise.resolve();         // reconcile runs one at a time

const withTimeout = (p, ms, msg) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(msg)), ms).unref())]);

// Services (systemd, launchd) start with a minimal PATH, so tools installed by a user (npm -g, cargo, brew, ...) would not be found.
// Append the usual per-user bin dirs (only those that exist, after the real PATH so nothing is shadowed). device.json "extra_path" adds more.
const home = os.homedir();
const EXTRA_BIN = ['.npm-global/bin', '.local/bin', '.bun/bin', '.cargo/bin', '.volta/bin', 'go/bin', 'bin'].map((d) => path.join(home, d))
  .concat(['/opt/homebrew/bin', '/usr/local/bin', '/home/linuxbrew/.linuxbrew/bin', path.dirname(process.execPath)], Array.isArray(cfg.extra_path) ? cfg.extra_path : []);
const childPath = () => [...new Set([...(process.env.PATH || '').split(path.delimiter).filter(Boolean), ...EXTRA_BIN.filter((d) => fs.existsSync(d))])].join(path.delimiter);
// the MCP SDK passes only a few variables by default; desktop-automation servers need the session ones
const PASS_ENV = ['DISPLAY', 'XAUTHORITY', 'WAYLAND_DISPLAY', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS', 'XDG_SESSION_TYPE', 'XDG_CURRENT_DESKTOP', 'LANG', 'LC_ALL'];
const childEnv = () => {
  const env = process.platform === 'linux' ? sessionEnvironment() : process.env;
  return { PATH: childPath(), ...Object.fromEntries(PASS_ENV.filter(k => env[k]).map(k => [k, env[k]])) };
};

async function connectStdio(command, onExit) {
  const [cmd, ...cmdArgs] = command;
  const transport = new StdioClientTransport({ command: cmd, args: cmdArgs, env: childEnv(), stderr: 'inherit' });
  const client = new Client({ name: 'remote-mcp-agent', version: '0.1.0' }, { capabilities: {} });
  try { await withTimeout(client.connect(transport), START_TIMEOUT_MS, 'start timed out'); }
  catch (e) {
    await client.close().catch(() => {});
    if (e?.code === 'ENOENT' || /ENOENT/.test(e?.message || ''))
      throw new Error(`command "${cmd}" not found on this device. Use its absolute path, or add its folder to "extra_path" in ~/.config/remote-mcp/device.json`);
    throw e;
  }
  transport.onclose = () => { if (!shuttingDown) onExit(); };
  return {
    listTools: async () => (await client.listTools()).tools,
    callTool: (name, a, timeout, signal) => client.callTool({ name, arguments: a }, undefined, { timeout, signal, resetTimeoutOnProgress: true }),
    close: () => client.close(),
  };
}

function mockConn() {
  const tools = [{ name: 'echo', description: 'Mock echo tool', inputSchema: { type: 'object', properties: { text: { type: 'string' } } } }];
  return {
    listTools: async () => tools,
    callTool: async (name, a) => {
      if (name !== 'echo') throw Object.assign(new Error(`unknown tool ${name}`), { code: 'UNKNOWN_TOOL' });
      return { content: [{ type: 'text', text: `echo: ${a.text ?? ''}` }] };
    },
    close: async () => {},
  };
}

const enabledNames = (slot) => {
  const names = slot.tools.map((t) => t.name);
  return slot.enabledPref ? names.filter((n) => slot.enabledPref.includes(n)) : names.filter((n) => !slot.defaultDisabled.includes(n));
};
function rebuild() {
  routes.clear();
  for (const slot of slots.values()) {
    if (slot.status !== 'running') continue;
    const on = new Set(enabledNames(slot));
    for (const t of slot.tools) {
      if (!on.has(t.name) || policy.blocked_tools.includes(t.name)) continue; // blocked tools are hidden, not just refused
      const exposed = slot.prefix + t.name;
      if (!routes.has(exposed)) routes.set(exposed, { slot, real: t.name, tool: { ...t, name: exposed } });
    }
  }
}
const pingTool = {
  name: 'agent_ping', description: 'Measure the selected device connection without starting a command.',
  inputSchema: { type: 'object', properties: {} },
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
};
const nativeTools = () => [pingTool, ...batchTools.filter(t => {
  if (t.name === 'read_only_batch') return ['list_directory', 'read_file', 'get_file_info'].some(n => routes.has(n));
  return routes.has('read_file') && (t.name !== 'read_project_context' || routes.has('list_directory'));
})].filter(t => !policy.blocked_tools.includes(t.name));
const exposedTools = (builtin = false) => [
  ...nativeTools(), ...[...routes.values()].filter(r => !builtin || r.slot.builtin).map(r => r.tool),
];
const statusList = () => [...slots.values()].map((s) => ({
  name: s.name, builtin: !!s.builtin, local: !!s.local, template: s.template, status: s.status, error: s.error ?? null, prefix: s.prefix,
  tools: s.tools.map((t) => ({ name: t.name, description: String(t.description || '').slice(0, 160) })), enabled: enabledNames(s),
}));
const tx = (obj) => sock && sock.readyState === 1 && sock.send(JSON.stringify(obj));
const announce = () => { rebuild(); tx({ type: 'backends_status', backends: statusList() }); tx({ type: 'tools_changed', tools: exposedTools() }); };

async function stopSlot(slot) { slot.stopped = true; const c = slot.conn; slot.conn = null; await c?.close().catch(() => {}); }

async function reconcile(desired) {
  const want = new Set(desired.map((d) => d.name));
  for (const [name, slot] of [...slots]) if (!slot.builtin && !slot.local && !want.has(name)) { await stopSlot(slot); slots.delete(name); }
  const starts = [];
  for (const d of desired) {
    const existing = slots.get(d.name);
    const sig = JSON.stringify([d.template, d.params ?? {}]);
    const base = { name: d.name, template: d.template, sig, tools: [], error: null, prefix: '', defaultDisabled: [], enabledPref: d.enabled_tools ?? null };
    if (d.name === 'desktop-commander' || d.name === 'browser-runtime') continue; // built in, not managed remotely
    if (d.enabled === false) {
      if (existing?.status !== 'disabled') { if (existing) await stopSlot(existing); slots.set(d.name, { ...base, status: 'disabled' }); }
      continue;
    }
    if (existing?.status === 'running' && existing.sig === sig) { existing.enabledPref = d.enabled_tools ?? null; continue; }
    if (existing) await stopSlot(existing);
    let r;
    try { r = resolveBackend(d, policy); } catch (e) { slots.set(d.name, { ...base, status: 'error', error: e.message }); continue; }
    const slot = { ...base, prefix: r.prefix, defaultDisabled: r.defaultDisabled, status: 'starting', conn: null };
    slots.set(d.name, slot); starts.push([slot, r]);
  }
  announce(); // show "starting" right away; the first run may download the package
  await Promise.all(starts.map(async ([slot, r]) => {
    try {
      const conn = await connectStdio(r.command, () => { if (slot.stopped) return; slot.status = 'error'; slot.error = 'server exited'; slot.tools = []; slot.conn = null; log('WARN', `backend ${slot.name} exited`); announce(); });
      if (slot.stopped) return conn.close().catch(() => {});
      slot.conn = conn; slot.tools = await conn.listTools(); slot.status = 'running';
      log('INFO', `backend ${slot.name} running (${slot.tools.length} tools)`);
    } catch (e) { slot.status = 'error'; slot.error = String(e.message).slice(0, 200); log('WARN', `backend ${slot.name} failed: ${slot.error}`); }
  }));
  announce();
}

async function startLocalBrowser() {
  if (has('mock')) return;
  const command = browserCommand(localGrant());
  const slot = {name:'browser-runtime', local:true, builtin:false, template:'local', prefix:'rm_browser_', status:command?'starting':'authorization_required', tools:[], defaultDisabled:[], enabledPref:null, conn:null};
  slots.set(slot.name,slot);
  if (!command) { slot.error='Enroll locally with scripts/runtime-v2.sh browser-extension or browser-profile'; return; }
  try {
    const c = await connectStdio(command,()=>{
      slot.status='error';slot.error='Browser runtime exited; local authorization or restart required';slot.tools=[];slot.conn=null;announce();
    });
    slot.conn=c;slot.tools=await c.listTools();slot.status='running';
  }catch(e){slot.status='error';slot.error=String(e.message).slice(0,200);}
}

async function startBuiltin() {
  let conn;
  if (has('mock')) conn = mockConn();
  else {
    const command = cfg.desktop_commander?.command ?? ['npx', '-y', '@wonderwhy-er/desktop-commander@latest'];
    conn = await connectStdio(command, () => { log('ERROR', 'local MCP server exited'); process.exit(1); }); // supervisor restarts us
  }
  slots.set('desktop-commander', { name: 'desktop-commander', builtin: true, template: 'builtin', prefix: '', status: 'running', tools: await conn.listTools(), defaultDisabled: [], enabledPref: null, conn });
  const desk = desktopConn({ mock: has('mock') });
  slots.set('desktop', { name: 'desktop', builtin: true, template: 'builtin', prefix: '', status: 'running', tools: await desk.listTools(), defaultDisabled: [], enabledPref: null, conn: desk });
  await startLocalBrowser();
  rebuild();
}

// ---- gateway connection ---------------------------------------------------------
let backoff = 1000;
let batches = 0;
async function connect() {
  const ws = new WebSocket(cfg.gateway, { handshakeTimeout: HANDSHAKE_MS, headers: { authorization: `Bearer ${cfg.device_secret}`, 'x-device-id': cfg.device_id } });
  const active = new Map();
  let pingTimer, watchdog, lastRx = Date.now(), lastTick = Date.now();

  ws.on('open', () => {
    sock = ws; lastRx = lastTick = Date.now();
    ws.send(JSON.stringify({
      type: 'hello', device_id: cfg.device_id, protocol_version: PROTOCOL_VERSION,
      name: cfg.name, platform: `${process.platform}-${process.arch}`, hostname: os.hostname(),
      tools: exposedTools(), builtin_tools: exposedTools(true), custom_backends: policy.allow_custom_backends,
    }));
    tx({ type: 'backends_status', backends: statusList() });
    pingTimer = setInterval(() => {
      if (ws.readyState !== 1) return;
      try { ws.ping(); } catch {}                                 // RFC6455 ping keeps intermediaries/NAT mappings warm
      ws.send(JSON.stringify({ type: 'ping' }));                  // app ping; gateway answers with pong and refreshes lastSeen
    }, PING_MS);
    // RFC6455 Pong keeps the transport alive but does not prove the Gateway application is responsive.
    // A sleeping laptop or a dropped NAT mapping leaves a socket that looks open but is dead, and TCP can take many minutes to
    // notice. The gateway answers every ping, so silence means dead; a long gap between timer ticks means the machine was asleep.
    watchdog = setInterval(() => {
      const t = Date.now(), slept = t - lastTick > LIVENESS_MS; lastTick = t;
      if (slept || t - lastRx > LIVENESS_MS) { log('WARN', slept ? 'machine was suspended; reconnecting' : 'gateway silent; reconnecting'); ws.terminate(); }
    }, Math.max(100, Math.min(10_000, LIVENESS_MS / 3)));
  });

  ws.on('message', async (raw) => {
    let m; try { m = JSON.parse(raw.toString()); } catch { return; }
    if (!m || typeof m !== 'object') return;
    lastRx = Date.now();
    if (m.type === 'hello_ack') { backoff = 1000; return log('INFO', `connected to gateway (session ${m.session_id})`); } // only a completed handshake resets the backoff
    if (m.type === 'config') { queue = queue.then(() => reconcile(Array.isArray(m.backends) ? m.backends : [])).catch((e) => log('ERROR', `reconcile: ${e.message}`)); return; }
    if (m.type === 'cancel') { active.get(m.request_id)?.abort(); return; }
    if (m.type !== 'request' || typeof m.request_id !== 'string' || active.has(m.request_id)) return;
    const started = performance.now();
    const timing = { received_ms: Date.now(), span_id: randomBytes(8).toString('hex'),
      ...((typeof m.parent_span_id === 'string' && /^[a-f0-9]{16}$/.test(m.parent_span_id)) &&
        { parent_span_id: m.parent_span_id }) };
    const controller = new AbortController();
    const { signal } = controller;
    const reply = (body) => {
      if (signal.aborted || ws.readyState !== WebSocket.OPEN) return;
      timing.finished_ms = Date.now();
      timing.agent_ms = performance.now() - started;
      timing.buffered_bytes = ws.bufferedAmount;
      ws.send(JSON.stringify({ type: 'response', request_id: m.request_id, trace_id: m.trace_id, timing, ...body }));
    };
    if (active.size >= 64 || ws.bufferedAmount >= 4 * 1024 * 1024)
      return reply({ error: { code: 'DEVICE_BUSY', message: 'Device queue is full' } });
    active.set(m.request_id, controller);
    try {
      if (m.method === 'tools/list') return reply({ result: { tools: exposedTools() } });
      if (m.method === 'tools/call') {
        if (m.params.name === 'agent_ping') {
          if (check(policy, 'agent_ping')) return reply({ error: { code: 'POLICY_DENIED', message: 'Probe disabled' } });
          return reply({ result: { content: [{ type: 'text', text: JSON.stringify({
            ok: true, trace_id: m.trace_id, request_id: m.request_id, received_ms: timing.received_ms,
          }) }] } });
        }
        if (batchTools.some(t => t.name === m.params.name)) {
          if (batches >= 2) return reply({ error: { code: 'DEVICE_BUSY', message: 'Two batches already active' } });
          const slot = slots.get('desktop-commander');
          const enabled = new Set([...routes.values()].filter(r => r.slot === slot).map(r => r.real));
          const start = performance.now();
          batches++;
          try {
            const result = await runBatch({
              policy, enabled, signal, trusted: cfg.git_status_roots,
              call: (...args) => slot.conn.callTool(...args),
            }, m.params.name, m.params.arguments ?? {});
            timing.backend_ms = performance.now() - start;
            return reply({ result });
          } catch (err) {
            return reply({ error: { code: err.code || 'BATCH_ERROR', message: 'Batch request failed' } });
          } finally { batches--; }
        }
        const route = routes.get(m.params.name);
        if (!route) return reply({ error: { code: 'UNKNOWN_TOOL', message: `unknown tool ${String(m.params.name).slice(0, 80)}` } });
        const args = m.params.arguments ?? {};
        const denied = check(policy, route.real, args);
        if (denied) { log('WARN', `policy denied ${m.params.name}: ${denied}`); return reply({ error: { code: 'POLICY_DENIED', message: `Blocked by device policy: ${denied}` } }); }
        const t = Number(args.timeout_ms);
        const backendStart = performance.now();
        let result;
        try {
          result = await route.slot.conn.callTool(route.real, args, Number.isFinite(t) ? t + 4000 : 60_000, signal);
        } finally { timing.backend_ms = performance.now() - backendStart; }
        // The gateway reconstructs the requested model/UI targets from the content image.
        if (route.slot.name === 'desktop' && route.real === 'desktop_screenshot' && m.compact_image === true) {
          const image = result.content?.find(c => c.type === 'image');
          if (image?.data && result.structuredContent) {
            timing.image_bytes_saved = (result.structuredContent.image_data_url?.length ?? 0) + (result._meta?.screenshot?.data?.length ?? 0);
            delete result.structuredContent.image_data_url;
            if (result._meta) delete result._meta.screenshot;
          }
        }
        return reply({ result });
      }
      reply({ error: { code: 'UNSUPPORTED_METHOD', message: m.method } });
    } catch (e) {
      reply({ error: { code: e.code && typeof e.code === 'string' ? e.code : 'TOOL_ERROR', message: e.message } });
    } finally { active.delete(m.request_id); }
  });

  ws.on('unexpected-response', (_req, res) => log('ERROR', `gateway rejected connection: HTTP ${res.statusCode}`));
  ws.on('error', (e) => log('WARN', `ws error: ${e.message}`));
  ws.on('close', (code) => {
    for (const controller of active.values()) controller.abort();
    active.clear();
    clearInterval(pingTimer); clearInterval(watchdog); if (sock === ws) sock = null;
    if (code === 4003) { log('ERROR', 'device revoked; exiting'); process.exit(3); }
    log('INFO', `disconnected (${code}); retry in ${backoff / 1000}s`);
    setTimeout(connect, backoff * (0.8 + Math.random() * 0.4)); // jitter so many agents do not retry in lockstep
    backoff = Math.min(backoff * 2, 30_000);
  });
}

await startBuiltin();
log('INFO', `local MCP backend ready${has('mock') ? ' (mock)' : ''}; device ${cfg.device_id} → ${cfg.gateway}`);
const stop = async () => { shuttingDown = true; await Promise.all([...slots.values()].map((s) => s.conn?.close().catch(() => {}))); process.exit(0); };
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
connect();
