#!/usr/bin/env node
import http from 'node:http';
import { traceHttp, elapsed, recordResponse, recordRpc } from './performance.js';
import { relayTo, RelayError } from './relay.js';
import crypto from 'node:crypto';
import { WebSocketServer } from 'ws';
import { openDb, sha256, now } from './db.js';
import { createOAuth } from './oauth.js';
import { createPairing } from './pairing.js';
import { createWeb } from './web.js';
import { listAppResources, readAppResource } from './mcp-apps/resources.js';
import { stripForwardedPresentation } from './mcp-apps/presentation.js';
import { createScreenshotDownloads } from './mcp-apps/screenshot-download.js';
import { PREVIEW_SCREENSHOT_TOOL, DESKTOP_SCREENSHOT_TOOL, SHOW_DESKTOP_SCREENSHOT_TOOL, VIEWER_REFRESH_TOOL, DESKTOP_ACTION_TOOLS, DESKTOP_ACTION_NAMES, handlePreviewScreenshot, handleDesktopScreenshot, handleDesktopAction } from './mcp-apps/desktop-tools.js';
import { compactToolForList } from './tools-list.js';

const VERSION = '0.1.0';
const PROTOCOL_VERSION = 1;
const MODERN_VERSION = '2026-07-28';
const LEGACY_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const MCP_VERSIONS = [MODERN_VERSION, ...LEGACY_VERSIONS];
const MAX_BODY = 4 * 1024 * 1024;
const SERVER_CAPABILITIES = {
  tools: { listChanged: false },
  resources: { listChanged: false },
  extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] } },
};

// ---- config: flags > env > defaults ---------------------------------------
const flag = (n, d) => {
  const i = process.argv.indexOf(`--${n}`);
  return i > 0 ? process.argv[i + 1] : (process.env[`RMCP_${n.toUpperCase()}`] ?? d);
};
const cfg = {
  host: flag('host', '127.0.0.1'),
  port: Number(flag('port', 8765)),
  db: flag('db', './remote-mcp.db'),
  pingTimeoutMs: Number(flag('offline-timeout', 60)) * 1000,
  callTimeoutMs: Number(flag('call-timeout', 30)) * 1000,
  publicUrl: flag('public-url', null),
};
cfg.publicUrl ??= `http://${cfg.host === '0.0.0.0' ? '127.0.0.1' : cfg.host}:${cfg.port}`;
const db = openDb(cfg.db);
// Only constant SQL strings use this cache. Re-read rows on every request so
// revocations and session deletions are immediately visible across connections.
const statements = new Map();
function statement(sql) {
  if (!statements.has(sql)) statements.set(sql, db.prepare(sql));
  return statements.get(sql);
}
const TOUCH_MS = 30_000;

const log = (lvl, msg) => console.log(`[${lvl}] ${msg}`);
const oauth = createOAuth({ db, publicUrl: cfg.publicUrl, log });
const pairing = createPairing({ db, log });
const screenshotDownloads = createScreenshotDownloads(cfg.publicUrl);
const json = (res, code, body, headers = {}) => {
  const start = performance.now();
  const payload = Buffer.from(JSON.stringify(body));
  recordResponse(res, start, payload.length);
  res.writeHead(code, { 'content-type': 'application/json', 'content-length': payload.length, ...headers });
  res.end(payload);
};

// ---- auth -----------------------------------------------------------------
const bearer = (req) => /^Bearer (.+)$/i.exec(req.headers.authorization || '')?.[1] || null;
const safeEq = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

function authClient(req) {
  const tok = bearer(req);
  if (!tok) return null;
  const h = sha256(tok);
  const row = statement('SELECT * FROM client_tokens WHERE token_hash=? AND revoked_at IS NULL').get(h);
  if (row && safeEq(row.token_hash, h)) return row;
  return oauth.verifyAccessHash(h);
}

// ---- device registry (live connections) ------------------------------------
/** device_id -> { ws, sessionId, lastSeen, tools, pending:Map } */
const devices = new Map();

const inFlight = new Map();
const callKey = (sessionId, id) => JSON.stringify([sessionId, id]);

// ---- audit ----------------------------------------------------------------
function audit(e) {
  // Deliberately metadata only: never arguments, file contents or stdout.
  // error_detail is kept only for policy denials: the reason (a path or program name), never arguments or output.
  statement(`INSERT INTO audit_logs (timestamp,client_id,device_id,tool,request_id,duration_ms,status,error_code,error_detail)
              VALUES (?,?,?,?,?,?,?,?,?)`).run(now(), e.client_id, e.device_id ?? null, e.tool, e.request_id ?? null,
    e.duration_ms, e.status, e.error_code ?? null, e.error_detail ?? null);
}

// ---- MCP (Streamable HTTP, JSON responses) ---------------------------------
const GATEWAY_TOOLS = [
  {
    name: 'gateway_ping', description: 'Measure the authenticated gateway without contacting a device.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  },
  {
    name: 'devices_list',
    description: 'List registered remote devices and whether they are online.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'device_select',
    description: 'Select the default remote device for following tool calls. Clients that do not keep a session should instead pass device_id on every call.',
    inputSchema: { type: 'object', properties: { device_id: { type: 'string' } }, required: ['device_id'] },
  },
  {
    name: 'tools_list',
    description: 'Discover the tools a device offers, grouped by MCP server (built-in Desktop Commander plus any servers added in the console, e.g. chrome_*). Pass name for the full input schema of one tool. Call these with tool_call.',
    inputSchema: { type: 'object', properties: {
      device_id: { type: 'string', description: 'Target device (optional if one is selected).' },
      server: { type: 'string', description: 'Only this MCP server, e.g. chrome-devtools.' },
      name: { type: 'string', description: 'Return the full definition (with inputSchema) of this tool.' } } },
  },
  {
    name: 'tool_call',
    description: 'Call any tool of a device by name (see tools_list), including tools of servers added later. Use this for tools that are not listed natively.',
    inputSchema: { type: 'object', properties: {
      name: { type: 'string', description: 'Tool name as shown by tools_list, e.g. chrome_navigate_page.' },
      arguments: { type: 'object', description: 'Arguments for that tool.' },
      device_id: { type: 'string', description: 'Target device (optional if one is selected).' } }, required: ['name'] },
  },
  PREVIEW_SCREENSHOT_TOOL,
  DESKTOP_SCREENSHOT_TOOL,
  SHOW_DESKTOP_SCREENSHOT_TOOL,
  VIEWER_REFRESH_TOOL,
  ...DESKTOP_ACTION_TOOLS,
];
const META = new Set(GATEWAY_TOOLS.map((t) => t.name));

// ---- stable tool list ------------------------------------------------------------
// The list a client sees must not depend on runtime state (which device is online/selected, which servers are running),
// because some clients read tools/list once and never refresh. Built-in tools come from a stored snapshot; everything
// else is reached through tools_list + tool_call.
const getSetting = (k) => statement('SELECT value FROM settings WHERE key=?').get(k)?.value ?? null;
const setSetting = (k, v) => statement('INSERT INTO settings VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(k, v);
// Compact only when the persisted snapshot or live tool-array identity changes.
const compactGatewayTools = GATEWAY_TOOLS.map(t => compactToolForList(t));
const liveToolCache = new WeakMap();
function compactExtra(list) {
  if (!Array.isArray(list)) return [];
  let compact = liveToolCache.get(list);
  if (!compact) {
    compact = list.filter(t => t && !META.has(t.name))
      .map(t => compactToolForList(t, { withDevice: true }));
    liveToolCache.set(list, compact);
  }
  return compact;
}
let stableToolCache = { raw: undefined, tools: [] };
function stableExtra() {
  const raw = getSetting('builtin_tools');
  if (raw !== stableToolCache.raw) {
    let list;
    try { list = JSON.parse(raw ?? '[]'); } catch { list = []; }
    stableToolCache = { raw, tools: compactExtra(list) };
  }
  return stableToolCache.tools;
}
const clientMode = (clientId, override) => (['stable', 'all'].includes(override) ? override : statement('SELECT tool_mode FROM client_settings WHERE client_id=?').get(clientId)?.tool_mode ?? 'stable');


const toolErr = (code, message, traceId) => ({
  isError: true,
  content: [{ type: 'text', text: `${code}: ${message}` }],
  structuredContent: { error: { code, message, ...(traceId ? { trace_id: traceId } : {}) } },
});

function listDevices() {
  return statement('SELECT device_id,name,platform,hostname,last_seen,revoked_at FROM devices').all()
    .filter((d) => !d.revoked_at)
    .map((d) => ({
      device_id: d.device_id, name: d.name, platform: d.platform, hostname: d.hostname,
      status: devices.has(d.device_id) ? 'online' : 'offline', last_seen: devices.has(d.device_id) ? new Date(devices.get(d.device_id).lastSeen).toISOString() : d.last_seen,
    }));
}

/** explicit arg > X-Remote-Device header > session selection > client's last selection > the only online device */
function resolveDevice(ctx, args) {
  const explicit = args?.device_id ?? ctx.headerDevice;
  if (explicit) return String(explicit);
  if (ctx.session.device_id) return ctx.session.device_id;
  const def = statement('SELECT device_id FROM client_defaults WHERE client_id=?').get(ctx.client.client_id);
  if (def) return def.device_id;
  const online = [...devices.keys()];
  return online.length === 1 ? online[0] : null;
}

async function handleRpc(ctx, msg) {
  const { method, params = {} } = msg;
  const modern = ctx.modern === true;
  switch (method) {
    case 'ping': return modern ? { resultType: 'complete' } : {};
    case 'server/discover':
      return {
        resultType: 'complete',
        supportedVersions: MCP_VERSIONS,
        capabilities: SERVER_CAPABILITIES,
        _meta: { 'io.modelcontextprotocol/serverInfo': { name: 'remote-mcp-gateway', version: VERSION } },
        ttlMs: 3600_000,
        cacheScope: 'public',
      };
    case 'tools/list': {
      // Compact for wire size: ChatGPT re-fetches this on every call without Accept-Encoding.
      const tools = [
        ...compactGatewayTools,
        ...(ctx.mode === 'stable'
          ? stableExtra()
          : compactExtra((devices.get(resolveDevice(ctx)) ?? [...devices.values()][0])?.tools)),
      ];
      return modern
        ? { resultType: 'complete', tools, ttlMs: ctx.mode === 'stable' ? 300_000 : 0, cacheScope: 'private' }
        : { tools };
    }
    case 'tools/call': {
      const result = await callTool(ctx, params);
      return modern ? { ...result, resultType: 'complete' } : result;
    }
    case 'resources/list': {
      const resources = listAppResources();
      return modern ? { resultType: 'complete', resources, ttlMs: 300_000, cacheScope: 'public' } : { resources };
    }
    case 'resources/read': {
      const body = readAppResource(params.uri, cfg.publicUrl);
      log('INFO', 'resources/read desktop-viewer ' + (body ? 'hit' : 'miss'));
      if (!body) throw rpcError(-32602, `Unknown resource: ${String(params.uri ?? '').slice(0, 80)}`);
      return modern ? { ...body, resultType: 'complete', ttlMs: 300_000, cacheScope: 'public' } : body;
    }
    case 'resources/templates/list':
      return modern ? { resultType: 'complete', resourceTemplates: [], ttlMs: 300_000, cacheScope: 'public' } : { resourceTemplates: [] };
    case 'prompts/list':
      return modern ? { resultType: 'complete', prompts: [], ttlMs: 300_000, cacheScope: 'public' } : { prompts: [] };
    default: throw rpcError(-32601, `Method not found: ${method}`);
  }
}
const rpcError = (code, message) => Object.assign(new Error(message), { rpc: { code, message } });

async function callTool(ctx, params) {
  const { client, session } = ctx;
  const t0 = performance.now();
  const { trace, signal } = ctx;
  const relay = (id, method, params, timeout = cfg.callTimeoutMs) =>
    relayTo(devices.get(id), method, params, timeout, trace, signal);
  let tool = params.name, args = params.arguments ?? {};
  let deviceId = null, status = 'success', errCode = null, request_id = null, detail = null;
  const track = (result) => {
    if (['read_project_context','read_only_batch','read_files_batch'].includes(tool) && result?._meta?.batch?.failed > 0) {
      status = 'error';
      errCode = result._meta.batch.denied > 0 ? 'POLICY_DENIED' : 'BATCH_PARTIAL';
    }
    if (result?.isError) {
      status = 'error';
      errCode = result.structuredContent?.error_code ?? result.structuredContent?.error?.code ?? 'TOOL_ERROR';
    }
    return result;
  };
  try {
    if (tool === 'tool_call') { // unwrap: from here on this is an ordinary call of the inner tool (and is audited as such)
      const inner = typeof args.name === 'string' ? args.name : '';
      if (!inner || (META.has(inner) && inner !== 'gateway_ping')) throw new RelayError('INVALID_ARGUMENT', 'tool_call needs the name of a device tool (see tools_list)');
      const innerArgs = args.arguments && typeof args.arguments === 'object' && !Array.isArray(args.arguments) ? args.arguments : {};
      tool = inner; args = { ...innerArgs, ...(args.device_id ? { device_id: args.device_id } : {}) };
    }
    if (tool === 'gateway_ping') {
      return { content: [{ type: 'text', text: JSON.stringify({ ok: true, trace_id: trace.trace_id, received_ms: trace.received_ms }) }] };
    }
    if (tool === 'preview_screenshot') return handlePreviewScreenshot();
    if (tool === SHOW_DESKTOP_SCREENSHOT_TOOL.name && args.test_image === true) return handlePreviewScreenshot('ui');
    if (tool === 'desktop_screenshot' || tool === SHOW_DESKTOP_SCREENSHOT_TOOL.name || tool === VIEWER_REFRESH_TOOL.name) {
      const showing = tool === SHOW_DESKTOP_SCREENSHOT_TOOL.name;
      const inViewer = tool === VIEWER_REFRESH_TOOL.name;
      const exportPng = inViewer && args.download === true;
      const input = inViewer ? { device_id: args.device_id, target: 'ui', format: exportPng ? 'png' : 'jpeg',
        max_width: exportPng ? 4096 : 1800, ...(exportPng ? {} : { quality: 85 }) } : showing
        ? { device_id: args.device_id, monitor_id: args.monitor_id, target: 'ui', format: 'jpeg', max_width: 1800, quality: 85 }
        : args;
      deviceId = resolveDevice(ctx, input);
      const shot = await handleDesktopScreenshot({ resolveDevice, relay, listDevices, RelayError }, ctx, input);
      if (exportPng && !shot.isError) {
        const download = screenshotDownloads.issue(shot);
        if (download) shot._meta.download = download;
      }
      return track(shot);
    }
    if (DESKTOP_ACTION_NAMES.has(tool)) {
      deviceId = resolveDevice(ctx, args);
      return track(stripForwardedPresentation(await handleDesktopAction({ resolveDevice, relay, listDevices, RelayError }, ctx, tool, args)));
    }
    if (tool === 'devices_list') {
      return { content: [{ type: 'text', text: JSON.stringify(listDevices(), null, 2) }] };
    }
    if (tool === 'device_select') {
      const id = args.device_id;
      const row = statement('SELECT device_id FROM devices WHERE device_id=? AND revoked_at IS NULL').get(id);
      if (!row) throw new RelayError('UNKNOWN_DEVICE', `Unknown device ${id}`);
      if (session.session_id) statement('UPDATE sessions SET device_id=? WHERE session_id=?').run(id, session.session_id);
      statement('INSERT INTO client_defaults VALUES (?,?,?) ON CONFLICT(client_id) DO UPDATE SET device_id=excluded.device_id, updated_at=excluded.updated_at')
        .run(client.client_id, id, now());
      deviceId = id;
      return { content: [{ type: 'text', text: `Selected device ${id} (${devices.has(id) ? 'online' : 'offline'})` }] };
    }
    if (tool === 'tools_list') {
      deviceId = resolveDevice(ctx, args);
      if (!deviceId) throw new RelayError('NO_DEVICE_SELECTED', 'No device selected; call devices_list then device_select');
      const dev = devices.get(deviceId);
      if (!dev) throw new RelayError('DEVICE_OFFLINE', `Device ${deviceId} is offline`);
      if (typeof args.name === 'string' && args.name) {
        const t = dev.tools.find((x) => x.name === args.name);
        if (!t) throw new RelayError('UNKNOWN_TOOL', `No tool ${args.name.slice(0, 80)} on ${deviceId}`);
        return { content: [{ type: 'text', text: JSON.stringify(stripForwardedPresentation(t), null, 2) }] };
      }
      // a tool belongs to the added server whose prefix it carries, otherwise to the built-in one
      const extra = dev.backends.filter((b) => b.prefix && b.status === 'running');
      const ownerOf = (t) => extra.find((b) => t.name.startsWith(b.prefix))?.name ?? 'desktop-commander';
      const groups = new Map();
      for (const t of dev.tools) {
        const server = ownerOf(t); if (args.server && server !== args.server) continue;
        if (!groups.has(server)) groups.set(server, []);
        groups.get(server).push({ name: t.name, description: String(t.description || '').split('\n')[0].slice(0, 140) });
      }
      const servers = [...groups].map(([server, tools]) => ({ server, tools }));
      return { content: [{ type: 'text', text: JSON.stringify({ device_id: deviceId, servers }, null, 2) }] };
    }
    const { device_id: _target, ...forwardArgs } = args; // device_id is ours, not the backend's
    deviceId = resolveDevice(ctx, args);
    if (!deviceId) throw new RelayError('NO_DEVICE_SELECTED', 'No device selected; call devices_list then device_select');
    if (!devices.has(deviceId)) throw new RelayError('DEVICE_OFFLINE', `Device ${deviceId} is offline`);
    // long-running tools may declare their own timeout (ms); give them headroom, capped at 5 min
    const wanted = Number(args.timeout_ms);
    const timeout = tool === 'agent_ping' ? Math.min(5000, cfg.callTimeoutMs)
      : Number.isFinite(wanted) ? Math.min(Math.max(cfg.callTimeoutMs, wanted + 5000), 300000) : cfg.callTimeoutMs;
    const result = await relay(deviceId, 'tools/call', { name: tool, arguments: forwardArgs }, timeout);
    return track(stripForwardedPresentation(result));
  } catch (e) {
    if (!(e instanceof RelayError) && !e.code) { status = 'error'; errCode = 'INTERNAL'; throw e; }
    status = 'error'; errCode = e.code; request_id = e.request_id ?? null;
    if (e.code === 'POLICY_DENIED') detail = String(e.message).replace(/^POLICY_DENIED: /, '').replace(/^Blocked by device policy: /, '').slice(0, 200);
    return toolErr(e.code, e.message, trace.trace_id);
  } finally {
    trace.outcome = status;
    trace.kind = ['agent_ping','gateway_ping','devices_list','read_file','start_process','read_files_batch',
      'read_only_batch','read_project_context','desktop_screenshot'].includes(tool) ? tool : 'other';
    trace.tool_ms = elapsed(t0);
    const auditStart = performance.now();
    audit({ client_id: client.client_id, device_id: deviceId, tool, request_id: request_id ?? trace.request_id ?? trace.trace_id,
      duration_ms: Math.round(trace.tool_ms), status, error_code: errCode, error_detail: detail });
    trace.audit_ms = elapsed(auditStart);
    log('INFO', `tools/call ${tool} → ${deviceId ?? '-'} ${status} ${elapsed(t0)} ms`);
  }
}

async function readBody(req) {
  let size = 0; const chunks = [];
  for await (const c of req) { size += c.length; if (size > MAX_BODY) throw new Error('body too large'); chunks.push(c); }
  return Buffer.concat(chunks).toString('utf8');
}

const KNOWN_RPC = new Set([
  'initialize', 'server/discover', 'tools/call', 'tools/list', 'ping',
  'notifications/initialized', 'notifications/cancelled',
  'resources/list', 'resources/read', 'resources/templates/list',
  'prompts/list', 'prompts/get', 'roots/list', 'logging/setLevel', 'completion/complete',
]);
const SAFE_RPC = /^[a-z][a-zA-Z0-9_./-]{0,47}$/;
const SAFE_VER = /^[0-9a-zA-Z._-]{1,32}$/;
function decodeMcpHeader(value) {
  if (typeof value !== 'string') return null;
  const m = /^=\?base64\?([A-Za-z0-9+/=]+)\?=$/.exec(value);
  return m ? Buffer.from(m[1], 'base64').toString('utf8') : value;
}

async function handleMcp(req, res, trace) {
  const authStart = performance.now();
  const client = authClient(req);
  trace.auth_ms = elapsed(authStart);
  if (!client) return json(res, 401, { error: 'unauthorized' }, { 'www-authenticate': oauth.wwwAuthenticate, 'access-control-allow-origin': '*' });

  const sid = req.headers['mcp-session-id'];
  if (req.method === 'DELETE') {
    if (sid) statement('DELETE FROM sessions WHERE session_id=? AND client_id=?').run(sid, client.client_id);
    res.writeHead(204, { 'content-length': 0 }); return res.end();
  }
  if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' }, { allow: 'POST, DELETE' });

  const bodyStart = performance.now();
  let msg;
  try { const raw = await readBody(req); trace.request_bytes = Buffer.byteLength(raw); msg = JSON.parse(raw); } catch { return json(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); }
  if (Array.isArray(msg) || typeof msg !== 'object' || msg === null)
    return json(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Batching not supported' } });

  trace.body_ms = elapsed(bodyStart);
  if (typeof msg.method === 'string') {
    if (KNOWN_RPC.has(msg.method)) trace.rpc = msg.method;
    else if (SAFE_RPC.test(msg.method)) trace.rpc_method = msg.method;
  }

  recordRpc(res, trace);

  // MCP 2026-07-28 per-request protocol version negotiation & header validation
  const hdrVer = typeof req.headers['mcp-protocol-version'] === 'string' ? req.headers['mcp-protocol-version'].trim() : '';
  const metaVer = typeof msg.params?._meta?.['io.modelcontextprotocol/protocolVersion'] === 'string'
    ? msg.params._meta['io.modelcontextprotocol/protocolVersion'].trim() : '';
  let modern = false;
  if (msg.method === 'server/discover' || metaVer || hdrVer === MODERN_VERSION) {
    if (hdrVer && metaVer && hdrVer !== metaVer) {
      trace.rpc_error = -32020;
      return json(res, 400, { jsonrpc: '2.0', id: msg.id ?? null, error: { code: -32020, message: 'Header mismatch: MCP-Protocol-Version does not match _meta protocolVersion' } });
    }
    const reqVer = hdrVer || metaVer || MODERN_VERSION;
    if (SAFE_VER.test(reqVer)) trace.protocol_version = reqVer;
    if (!MCP_VERSIONS.includes(reqVer)) {
      trace.rpc_error = -32022;
      return json(res, 400, { jsonrpc: '2.0', id: msg.id ?? null, error: { code: -32022, message: 'Unsupported protocol version', data: { supported: MCP_VERSIONS, requested: reqVer } } });
    }
    modern = reqVer === MODERN_VERSION;
    if (modern) {
      const hdrMethod = req.headers['mcp-method'];
      if (typeof hdrMethod === 'string' && hdrMethod !== msg.method) {
        trace.rpc_error = -32020;
        return json(res, 400, { jsonrpc: '2.0', id: msg.id ?? null, error: { code: -32020, message: 'Header mismatch: Mcp-Method does not match body method' } });
      }
      const hdrName = req.headers['mcp-name'];
      if (typeof hdrName === 'string' && ['tools/call', 'resources/read', 'prompts/get'].includes(msg.method)) {
        const expected = msg.method === 'resources/read' ? msg.params?.uri : msg.params?.name;
        if (decodeMcpHeader(hdrName) !== expected) {
          trace.rpc_error = -32020;
          return json(res, 400, { jsonrpc: '2.0', id: msg.id ?? null, error: { code: -32020, message: 'Header mismatch: Mcp-Name does not match body parameter' } });
        }
      }
    }
  }

  const sessionStart = performance.now();
  // initialize: create session (legacy lifecycle 2024-11-05..2025-06-18)
  if (msg.method === 'initialize') {
    const session_id = crypto.randomUUID();
    statement('INSERT INTO sessions (session_id,client_id,created_at,last_seen) VALUES (?,?,?,?)').run(session_id, client.client_id, now(), now());
    trace.session_ms = elapsed(sessionStart);
    const asked = msg.params?.protocolVersion;
    log('INFO', `client ${client.client_id} connected`);
    return json(res, 200, {
      jsonrpc: '2.0', id: msg.id,
      result: {
        protocolVersion: LEGACY_VERSIONS.includes(asked) ? asked : LEGACY_VERSIONS[0],
        capabilities: SERVER_CAPABILITIES,
        serverInfo: { name: 'remote-mcp-gateway', version: VERSION },
      },
    }, { 'mcp-session-id': session_id });
  }

  let session;
  const activeSid = modern ? null : sid;
  if (activeSid) {
    session = statement('SELECT * FROM sessions WHERE session_id=? AND client_id=?').get(activeSid, client.client_id);
    if (!session) return json(res, 404, { jsonrpc: '2.0', id: msg.id ?? null, error: { code: -32000, message: 'Unknown session' } });
    const age = Date.now() - Date.parse(session.last_seen);
    trace.session_touch = !Number.isFinite(age) || age < 0 || age >= TOUCH_MS;
    if (trace.session_touch) statement('UPDATE sessions SET last_seen=? WHERE session_id=?').run(now(), activeSid);
  } else {
    // Modern MCP 2026-07-28 is stateless by design; also allow stateless authenticated legacy POSTs.
    session = { session_id: null, client_id: client.client_id, device_id: null };
    trace.stateless = true;
    trace.session_touch = false;
  }

  trace.session_ms = elapsed(sessionStart);
  if (msg.id === undefined) {
    if (activeSid && msg.method === 'notifications/cancelled') inFlight.get(callKey(activeSid, msg.params?.requestId))?.abort();
    res.writeHead(202, { 'content-length': 0 }); return res.end();
  }
  if (!['string','number'].includes(typeof msg.id)) return json(res, 400, {
    jsonrpc:'2.0', id:null, error:{ code:-32600, message:'Invalid request id' },
  });
  const key = activeSid ? callKey(activeSid, msg.id) : null;
  const controller = new AbortController();
  if (key) {
    if (inFlight.has(key)) return json(res, 400, { jsonrpc: '2.0', id: msg.id, error: { code: -32600, message: 'Duplicate active id' } });
    inFlight.set(key, controller);
  }
  const onClose = () => { if (!res.writableFinished) controller.abort(); };
  res.once('close', onClose);
  try {
    const mode = msg.method === 'tools/list'
      ? clientMode(client.client_id, new URL(req.url, 'http://x').searchParams.get('tools')) : undefined;
    const rpcStart = performance.now();
    const result = await handleRpc({ client, session, mode, modern, trace, signal: controller.signal, headerDevice: req.headers['x-remote-device'] }, msg);
    trace.rpc_ms = elapsed(rpcStart);
    json(res, 200, { jsonrpc: '2.0', id: msg.id, result });
  } catch (e) {
    if (e.rpc) trace.rpc_error = e.rpc.code;
    const httpStatus = modern && e.rpc?.code === -32601 ? 404 : 200;
    json(res, httpStatus, { jsonrpc: '2.0', id: msg.id, error: e.rpc ?? { code: -32603, message: 'Internal error' } });
    if (!e.rpc) log('ERROR', e.stack);
  } finally {
    res.off('close', onClose);
    if (key) inFlight.delete(key);
  }
}

/** Send the console-managed MCP server list to a connected agent (it reconciles: start/stop/update). */
function pushConfig(deviceId) {
  const dev = devices.get(deviceId); if (!dev) return false;
  const backends = statement('SELECT name,template,params,enabled,enabled_tools FROM device_backends WHERE device_id=? ORDER BY created_at').all(deviceId)
    .map((r) => ({ name: r.name, template: r.template, params: JSON.parse(r.params), enabled: !!r.enabled, enabled_tools: r.enabled_tools ? JSON.parse(r.enabled_tools) : null }));
  dev.ws.send(JSON.stringify({ type: 'config', backends }));
  return true;
}

function revokeDevice(id) {
  const n = statement('UPDATE devices SET revoked_at=? WHERE device_id=? AND revoked_at IS NULL').run(now(), id).changes;
  devices.get(id)?.ws.close(4003, 'revoked'); // drop the live connection; the agent exits on 4003
  return n;
}
const web = createWeb({ db, publicUrl: cfg.publicUrl, log, devices, listDevices, revokeDevice, pushConfig });

// ---- management API (admin token required) ---------------------------------
async function handleApi(req, res, url) {
  // Reached through a reverse proxy (it adds forwarding headers)? Then the management API does not exist.
  if (req.headers['x-forwarded-for'] || req.headers['x-real-ip'] || req.headers.forwarded) return json(res, 404, { error: 'not found' });
  const client = authClient(req);
  if (!client) return json(res, 401, { error: 'unauthorized' });
  if (!client.is_admin) return json(res, 403, { error: 'admin token required' });
  if (req.method === 'GET' && url.pathname === '/api/devices') return json(res, 200, listDevices());
  const m = /^\/api\/devices\/([^/]+)\/revoke$/.exec(url.pathname);
  if (req.method === 'POST' && m) {
    const n = revokeDevice(decodeURIComponent(m[1]));
    return json(res, n ? 200 : 404, { revoked: n > 0 });
  }
  json(res, 404, { error: 'not found' });
}

// ---- HTTP server -----------------------------------------------------------
const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    const trace = url.pathname === '/mcp' ? traceHttp(req, res) : null;
    if (url.pathname === '/health') return json(res, 200, { status: 'ok', version: VERSION });
    if (await screenshotDownloads.handle(req, res, url)) return;
    if (await web.handle(req, res, url)) return;
    if (await oauth.handle(req, res, url)) return;
    if (await pairing.handle(req, res, url)) return;
    if (url.pathname === '/mcp') {
      if (req.method === 'OPTIONS') { res.writeHead(204, { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'authorization, content-type, mcp-session-id, mcp-protocol-version, mcp-method, mcp-name', 'access-control-allow-methods': 'POST, DELETE, OPTIONS', 'access-control-expose-headers': 'mcp-session-id, www-authenticate' }); return res.end(); }
      return await handleMcp(req, res, trace);
    }
    if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url);
    json(res, 404, { error: 'not found' });
  } catch (e) {
    log('ERROR', e.message);
    if (!res.headersSent) json(res, 500, { error: 'internal error' });
  }
});

// ---- device WebSocket ------------------------------------------------------
const wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 * 1024 });

server.on('upgrade', (req, socket, head) => {
  const reject = (code, text) => { socket.write(`HTTP/1.1 ${code} ${text}\r\nConnection: close\r\n\r\n`); socket.destroy(); };
  if (new URL(req.url, 'http://x').pathname !== '/device') return reject(404, 'Not Found');
  const deviceId = req.headers['x-device-id'];
  const tok = bearer(req);
  if (!deviceId || !tok) return reject(401, 'Unauthorized');
  const row = statement('SELECT * FROM devices WHERE device_id=? AND revoked_at IS NULL').get(String(deviceId));
  const h = sha256(tok);
  if (!row || !safeEq(row.secret_hash, h)) { log('WARN', `device auth rejected for ${String(deviceId).slice(0, 64)}`); return reject(401, 'Unauthorized'); }
  wss.handleUpgrade(req, socket, head, (ws) => onDevice(ws, row));
});

function onDevice(ws, row) {
  const deviceId = row.device_id;
  let dev = null;
  const helloTimer = setTimeout(() => ws.close(4001, 'hello timeout'), 10000);

  ws.on('message', (raw) => {
    let m; try { m = JSON.parse(raw.toString()); } catch { return; }
    if (!m || typeof m !== 'object') return;
    if (!dev) {
      if (m.type !== 'hello' || m.device_id !== deviceId || m.protocol_version !== PROTOCOL_VERSION) return ws.close(4002, 'bad hello');
      clearTimeout(helloTimer);
      devices.get(deviceId)?.ws.close(4000, 'replaced'); // newest connection wins
      const session_id = crypto.randomUUID();
      dev = { ws, sessionId: session_id, lastSeen: Date.now(), lastWritten: performance.now(), tools: m.tools ?? [], pending: new Map(), backends: [], custom: m.custom_backends === true };
      devices.set(deviceId, dev);
      statement('UPDATE devices SET name=COALESCE(?,name), platform=?, hostname=?, capabilities=?, last_seen=? WHERE device_id=?')
        .run(m.name ?? null, m.platform ?? null, m.hostname ?? null, JSON.stringify((dev.tools).map((t) => t.name)), now(), deviceId);
      ws.send(JSON.stringify({ type: 'hello_ack', session_id }));
      pushConfig(deviceId);
      if (Array.isArray(m.builtin_tools) && m.builtin_tools.length && JSON.stringify(m.builtin_tools) !== getSetting('builtin_tools')) setSetting('builtin_tools', JSON.stringify(m.builtin_tools));
      log('INFO', `device ${deviceId} connected (${dev.tools.length} tools)`);
      return;
    }
    dev.lastSeen = Date.now();
    if (m.type === 'ping') {
      if (performance.now() - dev.lastWritten >= TOUCH_MS && devices.get(deviceId) === dev) {
        statement('UPDATE devices SET last_seen=? WHERE device_id=?').run(now(), deviceId);
        dev.lastWritten = performance.now();
      }
      return ws.send(JSON.stringify({ type: 'pong' }));
    }
    if (m.type === 'tools_changed') { if (Array.isArray(m.tools)) dev.tools = m.tools; return; }
    if (m.type === 'backends_status') { if (Array.isArray(m.backends)) dev.backends = m.backends.slice(0, 20); return; }
    if (m.type === 'response') {
      const p = dev.pending.get(m.request_id);
      if (!p) return;
      const error = m.error ? new RelayError(m.error.code || 'AGENT_ERROR', m.error.message || 'agent error', m.request_id) : null;
      p.finish(error, m.result, m.timing);
    }
  });

  ws.on('close', () => {
    clearTimeout(helloTimer);
    if (!dev) return;
    if (devices.get(deviceId) === dev) { devices.delete(deviceId); log('INFO', `device ${deviceId} disconnected`); }
    for (const [id, p] of dev.pending) p.finish(new RelayError('DEVICE_OFFLINE', 'Device disconnected', id));
    if (!devices.has(deviceId)) statement('UPDATE devices SET last_seen=? WHERE device_id=?').run(now(), deviceId);
  });
  ws.on('error', () => {});
}

// keepalive sweep: drop devices silent for > offline-timeout
setInterval(() => {
  for (const [id, dev] of devices) {
    if (Date.now() - dev.lastSeen > cfg.pingTimeoutMs) { log('WARN', `device ${id} timed out`); dev.ws.terminate(); }
  }
}, 5000).unref();

// Match Nginx upstream keepalive_timeout (60s) with headroom so Node never closes an idle pooled socket first.
server.keepAliveTimeout = 65_000;
server.headersTimeout = 66_000;

// Prune abandoned MCP sessions older than 30 days once per hour.
const SESSION_TTL_MS = 30 * 86400 * 1000;
setInterval(() => {
  try { statement('DELETE FROM sessions WHERE last_seen < ?').run(new Date(Date.now() - SESSION_TTL_MS).toISOString()); } catch {}
}, 3600_000).unref();

server.listen(cfg.port, cfg.host, () => log('INFO', `gateway ${VERSION} listening on ${cfg.host}:${cfg.port}`));
