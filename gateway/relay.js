import { randomBytes } from 'node:crypto';
import { agentSample, elapsed } from './performance.js';

export class RelayError extends Error {
  constructor(code, message, request_id) {
    super(message);
    this.code = code;
    this.request_id = request_id;
  }
}

// One pending map per socket. A late response or callback cannot complete a newer call.
export function relayTo(dev, method, params, timeout, trace, signal) {
  const request_id = 'req_' + randomBytes(12).toString('hex');
  trace.request_id = request_id;
  trace.relay_span_id = randomBytes(8).toString('hex');
  return new Promise((resolve, reject) => {
    const error = (code, msg) => new RelayError(code, msg, request_id);
    if (!dev || dev.ws.readyState !== 1) return reject(error('DEVICE_OFFLINE', 'Device is offline'));
    const { ws, pending } = dev;
    Object.assign(trace, { pending: pending.size, buffered_bytes: ws.bufferedAmount });
    if (pending.size >= 64 || ws.bufferedAmount >= 4 * 1024 * 1024)
      return reject(error('DEVICE_BUSY', 'Device queue is full'));
    if (signal?.aborted) return reject(error('CANCELLED', 'Call cancelled'));

    const start = performance.now();
    const finish = (err, result, timing) => {
      if (!pending.delete(request_id)) return false;
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
      Object.assign(trace, { relay_ms: elapsed(start), settled_ms: Date.now(), agent: agentSample(timing) });
      if (err) reject(err);
      else resolve(result);
      return true;
    };
    const abort = (code, reason) => {
      if (!finish(error(code, reason)) || ws.readyState !== 1) return;
      try { ws.send(JSON.stringify({ type: 'cancel', request_id }), () => {}); } catch {}
    };
    const cancel = () => abort('CANCELLED', 'Call cancelled');
    const timer = setTimeout(() => abort('TIMEOUT', 'Device did not answer before deadline'), timeout);
    signal?.addEventListener('abort', cancel, { once: true });
    pending.set(request_id, { finish });
    const failed = () => finish(error('SEND_FAILED', 'Could not send device request'));
    try {
      trace.sent_ms = Date.now();
      ws.send(JSON.stringify({ type: 'request', request_id, trace_id: trace.trace_id, parent_span_id: trace.relay_span_id, method, params,
        ...(params?.name === 'desktop_screenshot' && { compact_image: true }) }),
        err => { if (err) failed(); else trace.send_ms = elapsed(start); });
    } catch { failed(); }
  });
}
