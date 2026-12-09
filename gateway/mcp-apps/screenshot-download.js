import { randomBytes } from 'node:crypto';
import { pngDimensions } from '../../lib/desktop-result.js';

export const DOWNLOAD_PATH = '/desktop-screenshot/download';
const TTL_MS = 180_000, MAX_FILES = 6, MAX_BYTES = 4 * 1024 * 1024;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;

export function createScreenshotDownloads(publicUrl, now = Date.now) {
  const origin = new URL(publicUrl).origin;
  const entries = new Map();
  const headers = { 'cache-control': 'no-store, private', 'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff' };
  function purge() {
    for (const [key, value] of entries) if (value.expires <= now()) entries.delete(key);
  }
  function issue(result) {
    const image = result?._meta?.screenshot;
    if (image?.mimeType !== 'image/png' || typeof image.data !== 'string' || image.data.length > Math.ceil(MAX_BYTES/3)*4) return null;
    const buffer = Buffer.from(image.data, 'base64');
    if (buffer.length > MAX_BYTES) return null;
    try { pngDimensions(buffer); } catch { return null; }
    purge();
    if (entries.size >= MAX_FILES) return null;
    const token = randomBytes(32).toString('base64url');
    const expires = now() + TTL_MS;
    entries.set(token, { buffer, expires });
    setTimeout(() => entries.delete(token), TTL_MS).unref();
    return { url: origin + DOWNLOAD_PATH + '#' + token, expires_at: new Date(expires).toISOString() };
  }
  function reply(res, code, body) {
    res.writeHead(code, { ...headers, 'content-type': 'text/plain; charset=utf-8' });res.end(body);
  }
  async function handle(req,res,url) {
    if (url.pathname !== DOWNLOAD_PATH) return false;
    if (req.method === 'GET') {
      const nonce = randomBytes(18).toString('base64');
      res.writeHead(200, { ...headers, 'referrer-policy': 'same-origin', 'content-type': 'text/html; charset=utf-8', 'content-security-policy': "default-src 'none'; script-src 'nonce-"+nonce+"'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'" });
      res.end('<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width, initial-scale=1"><title>保存桌面原图</title><style>html{color-scheme:light dark;font:17px/1.5 system-ui}main{max-width:440px;margin:15vh auto;padding:20px}button{font:inherit;padding:.6em 1em}</style><main><h1>保存桌面原图</h1><p id="msg">这个链接只能用一次，三分钟内有效。</p><form method="post" action="'+DOWNLOAD_PATH+'"><input type="hidden" name="code" id="code"><button id="save" disabled>下载 PNG</button></form></main><script nonce="'+nonce+'">const t=location.hash.slice(1);history.replaceState(null,"",location.pathname);if(/^[A-Za-z0-9_-]{43}$/.test(t)){document.getElementById("code").value=t;document.getElementById("save").disabled=false}else{document.getElementById("msg").textContent="链接无效，请返回对话重新准备原图。";}</script>');
      return true;
    }
    if (req.method !== 'POST') {reply(res,405,'仅支持 GET 和 POST。');return true;}
    if(req.headers.origin !== origin || !/^application\/x-www-form-urlencoded\b/i.test(req.headers['content-type']??'')){
      reply(res,403,'禁止访问。');return true;
    }
    let body='';
    try { for await(const chunk of req){if(body.length + chunk.length>256){reply(res,413,'请求太大。');return true;}body+=chunk.toString('utf8');} }
    catch{return true}
    const token=new URLSearchParams(body).get('code')??'';
    purge();
    const entry=TOKEN.test(token)?entries.get(token):null;
    if(!entry){reply(res,404,'链接已使用、已失效或无效，请回到对话重新准备原图。');return true;}
    entries.delete(token);
    res.writeHead(200, { ...headers, 'content-type':'image/png', 'content-length':entry.buffer.length, 'content-disposition':'attachment; filename="remote-desktop.png"' });
    res.end(entry.buffer);
    return true;
  }
  return { issue,handle };
}
