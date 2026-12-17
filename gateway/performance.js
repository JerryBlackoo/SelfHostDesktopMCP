import { randomBytes } from 'node:crypto';
import { monitorEventLoopDelay } from 'node:perf_hooks';

const enabled = process.env.RMCP_PERF === '1';
const emit = event => console.log(JSON.stringify(event));
export const elapsed = start => Math.round((performance.now() - start) * 1000) / 1000;

// Only a fixed set of metrics crosses the device trust boundary.
export function agentSample(value) {
  const fields = ['received_ms', 'finished_ms', 'agent_ms', 'backend_ms', 'buffered_bytes', 'image_bytes_saved'];
  return Object.fromEntries(fields.filter(k => Number.isFinite(value?.[k]) && value[k] >= 0)
    .map(k => [k, value[k]]));
}

const requests = new WeakMap();
export function traceHttp(req, res) {
  const start = performance.now();
  const header = req.headers['x-request-id'];
  requests.set(req.socket, (requests.get(req.socket) ?? 0) + 1);
  const trace = {
    type: 'mcp_http', connection_requests: requests.get(req.socket), trace_id: /^[a-f0-9]{32}$/.test(header ?? '') ? header : randomBytes(16).toString('hex'),
    received_ms: Date.now(), method: req.method, rpc: 'other',
  };
  res.setHeader('X-Request-ID', trace.trace_id);
  if (enabled) {
    let done = false;
    function finish(aborted) {
      if (done) return;
      done = true;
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
if (enabled) monitorLoop();
