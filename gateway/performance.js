import { randomBytes } from 'node:crypto';
import { monitorEventLoopDelay, PerformanceObserver, performance } from 'node:perf_hooks';

const enabled = process.env.RMCP_PERF === '1';
const emit = event => console.log(JSON.stringify(event));
export const elapsed = start => Math.round((performance.now() - start) * 1000) / 1000;

// Only a fixed set of metrics crosses the device trust boundary.
export function agentSample(value) {
  const fields = ['received_ms', 'finished_ms', 'agent_ms', 'backend_ms', 'buffered_bytes', 'image_bytes_saved'];
  const out = Object.fromEntries(fields.filter(k => Number.isFinite(value?.[k]) && value[k] >= 0)
    .map(k => [k, value[k]]));
  for (const key of ['span_id', 'parent_span_id']) {
    if (typeof value?.[key] === 'string' && /^[a-f0-9]{16}$/.test(value[key])) out[key] = value[key];
  }
  return out;
}

const requests = new WeakMap();
const responses = new WeakMap();
export function recordResponse(res, start, bytes) {
  const trace = responses.get(res);
  if (!trace) return;
  Object.assign(trace, { serialization_ms: elapsed(start), response_bytes: bytes });
  if (enabled && trace.kind) res.setHeader('X-RMCP-Tool-Kind', trace.kind);
}
// Only the allowlisted category is sent to the proxy, never arbitrary RPC names.
export function recordRpc(res, trace) {
  if (enabled) res.setHeader('X-RMCP-RPC', trace.rpc);
}
export function traceHttp(req, res) {
  const start = performance.now();
  const header = req.headers['x-request-id'];
  requests.set(req.socket, (requests.get(req.socket) ?? 0) + 1);
  const trace = {
    type: 'mcp_http', connection_requests: requests.get(req.socket), trace_id: /^[a-f0-9]{32}$/.test(header ?? '') ? header : randomBytes(16).toString('hex'),
    received_ms: Date.now(), method: req.method, rpc: 'other', gateway_span_id: randomBytes(8).toString('hex'),
  };
  responses.set(res, trace);
  res.setHeader('X-Request-ID', trace.trace_id);
  if (enabled) {
    let done = false;
    function finish(aborted) {
      if (done) return;
      done = true;
      recordResourceTraffic(trace.request_bytes ?? 0, trace.response_bytes ?? 0);
      emit({ ...trace, status: res.statusCode, aborted, finished_ms: Date.now(), gateway_ms: elapsed(start) });
    }
    res.once('finish', () => finish(false));
    res.once('close', () => finish(!res.writableFinished));
  }
  return trace;
}

export function monitorLoop(interval = 30000, output = emit) {
  const h = monitorEventLoopDelay({ resolution: 10 });
  h.enable();
  const timer = setInterval(() => {
    if (h.count) {
      const ms = p => Math.round(h.percentile(p) / 1000) / 1000;
      output({ type: 'mcp_loop', at_ms: Date.now(), resolution_ms: 10, p50_ms: ms(50), p95_ms: ms(95), p99_ms: ms(99) });
    }
    h.reset();
  }, interval).unref();
  return () => { clearInterval(timer); h.disable(); };
}
// Application-level JSON bytes, not on-wire TLS/compressed network bytes.
const traffic = { requests: 0, request_bytes: 0, response_bytes: 0 };
export function recordResourceTraffic(requestBytes, responseBytes) {
  traffic.requests++;
  traffic.request_bytes += requestBytes;
  traffic.response_bytes += responseBytes;
}

export function monitorResources(interval = 30000, output = emit) {
  let last = performance.now(), cpu = process.cpuUsage(), previous = { ...traffic };
  let gcCount = 0, gcMs = 0;
  const observer = new PerformanceObserver(list => {
    for (const entry of list.getEntries()) {
      gcCount++;
      gcMs += entry.duration;
    }
  });
  observer.observe({ entryTypes: ['gc'] });
  const timer = setInterval(() => {
    const now = performance.now(), span = Math.max(now - last, 1);
    const current = process.cpuUsage(), memory = process.memoryUsage();
    const delta = Object.fromEntries(Object.keys(traffic).map(key => [key, traffic[key] - previous[key]]));
    output({
      type: 'mcp_resources', at_ms: Date.now(), interval_ms: Math.round(span),
      // CPU percent is per one logical core; multiple cores can exceed 100%.
      cpu_pct_one_core: Math.round((current.user + current.system - cpu.user - cpu.system) / span / 10 * 1000) / 1000,
      rss_bytes: memory.rss, heap_used_bytes: memory.heapUsed, heap_total_bytes: memory.heapTotal,
      external_bytes: memory.external, gc_count: gcCount, gc_ms: Math.round(gcMs * 1000) / 1000,
      ...delta, request_bytes_per_s: Math.round(delta.request_bytes * 1000 / span),
      response_bytes_per_s: Math.round(delta.response_bytes * 1000 / span),
    });
    last = now; cpu = current; previous = { ...traffic }; gcCount = 0; gcMs = 0;
  }, interval).unref();
  return () => { clearInterval(timer); observer.disconnect(); };
}

if (enabled) { monitorLoop(); monitorResources(); }
