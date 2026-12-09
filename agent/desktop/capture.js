import { spawn } from 'node:child_process';
import { detectSession, sessionEnvironment } from './session-detector.js';
import { screenshot as waylandScreenshot } from './platforms/linux-wayland.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pngDimensions, shanghaiNow, frameId, screenshotResult } from '../../lib/desktop-result.js';

const FIXTURE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../gateway/mcp-apps/test-preview.png');
const MAX_BYTES = 800 * 1024;
const DEFAULT_MAX_WIDTH = 1280;

export function desktopEnv() {
  const env = process.platform === 'linux' ? sessionEnvironment() : { ...process.env };
  const uid = typeof process.getuid === 'function' ? process.getuid() : 1000;
  const home = os.homedir();
  // No blind fallback to Xwayland or an unrelated user's display.
  if (!env.XAUTHORITY) {
    const cands = [
      `/run/user/${uid}/gdm/Xauthority`,
      `/run/user/${uid}/.Xauthority`,
      path.join(home, '.Xauthority'),
    ];
    const found = cands.find((p) => { try { return fs.existsSync(p); } catch { return false; } });
    if (found) env.XAUTHORITY = found;
  }
  return env;
}

export function which(cmd, env) {
  for (const dir of (env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    const p = path.join(dir, cmd);
    try { fs.accessSync(p, fs.constants.X_OK); return p; } catch { /* continue */ }
  }
  return null;
}

export function run(cmd, args, { env, timeout = 20_000, operation = path.basename(cmd), failureCode = 'CAPTURE_FAILED' } = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
    const out = [], err = [];
    const timer = setTimeout(() => { p.kill('SIGKILL'); reject(Object.assign(new Error(operation + ' timed out'), { code: 'TIMEOUT' })); }, timeout);
    p.stdout.on('data', (d) => out.push(d));
    p.stderr.on('data', (d) => err.push(d));
    p.on('error', (e) => { clearTimeout(timer); reject(e); });
    p.on('close', (code) => {
      clearTimeout(timer);
      const stdout = Buffer.concat(out);
      const stderr = Buffer.concat(err).toString('utf8');
      if (code !== 0) reject(Object.assign(new Error((stderr || `${cmd} exited ${code}`).slice(0, 200)), { code: failureCode }));
      else resolve(stdout);
    });
  });
}

function logShot(width, height, format, bytes) {
  // Metadata only — never the image bytes or Base64.
  console.log(`[INFO] desktop_screenshot ${width}x${height} ${format} ${bytes} bytes`);
}

export async function mockScreenshot() {
  const image = fs.readFileSync(FIXTURE);
  const { width, height } = pngDimensions(image);
  return screenshotResult({
    status: 'ok', source: 'mock', tool: 'desktop_screenshot',
    frame_id: frameId(), width, height, captured_at: shanghaiNow(),
    mime_type: 'image/png', image,
  });
}

export async function captureScreenshot(args = {}) {
  const env = desktopEnv();
  const format = args.format === 'png' ? 'png' : 'jpeg';
  const maxWidth = Number.isFinite(Number(args.max_width)) ? Math.max(32, Math.min(4096, Number(args.max_width))) : DEFAULT_MAX_WIDTH;
  const quality = Number.isFinite(Number(args.quality)) ? Math.max(1, Math.min(100, Number(args.quality))) : 70;

  if (process.platform === 'linux' && detectSession().type === 'wayland') {
    try {
      const frame = await waylandScreenshot({ ...args, max_width: maxWidth, quality, format });
      const image = Buffer.from(frame.image, 'base64');
      if (image.length > MAX_BYTES) return screenshotResult({ status: 'too_large', source: 'device', tool: 'desktop_screenshot', isError: true });
      logShot(frame.image_width, frame.image_height, format, image.length);
      const result = screenshotResult({status:'ok', source:'device', tool:'desktop_screenshot', frame_id:frameId(), width:frame.image_width, height:frame.image_height, display_width:frame.width, display_height:frame.height, origin_x:0, origin_y:0, mime_type:frame.mime_type, image});
      result.structuredContent.platform = 'linux-wayland';
      result.structuredContent.monitors = frame.monitors;
      result.structuredContent.monitor_id = frame.monitor_id;
      return result;
    } catch (e) {
      return screenshotResult({status:'error', source:'device', tool:'desktop_screenshot', message:String(e.message).slice(0,200), isError:true});
    }
  }
  if (!env.DISPLAY && !env.WAYLAND_DISPLAY) {
    return screenshotResult({ status: 'no_display', source: 'device', tool: 'desktop_screenshot', isError: true });
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rmcp-shot-'));
  const raw = path.join(tmp, 'raw.png');
  const out = path.join(tmp, format === 'jpeg' ? 'out.jpg' : 'out.png');
  try {
    const importBin = which('import', env);
    const grimBin = which('grim', env);
    const scrotBin = which('scrot', env);
    if (env.DISPLAY && importBin) {
      await run(importBin, ['-display', env.DISPLAY, '-window', 'root', raw], { env });
    } else if (env.WAYLAND_DISPLAY && grimBin) {
      await run(grimBin, [raw], { env });
    } else if (scrotBin) {
      await run(scrotBin, ['-o', raw], { env });
    } else {
      return screenshotResult({
        status: 'no_display', source: 'device', tool: 'desktop_screenshot',
        message: '没有可用的截图工具（需要 import、grim 或 scrot）。', isError: true,
      });
    }

    const convertBin = which('convert', env) || which('magick', env);
    if (convertBin) {
      const convArgs = convertBin.endsWith('magick')
        ? ['convert', raw, '-resize', `${maxWidth}x>`]
        : [raw, '-resize', `${maxWidth}x>`];
      if (format === 'jpeg') convArgs.push('-quality', String(quality), out);
      else convArgs.push(out);
      await run(convertBin, convArgs, { env });
    } else {
      fs.copyFileSync(raw, out);
    }

    const image = fs.readFileSync(out);
    if (image.length > MAX_BYTES) {
      return screenshotResult({ status: 'too_large', source: 'device', tool: 'desktop_screenshot', isError: true });
    }

    let width, height;
    if (format === 'png') ({ width, height } = pngDimensions(image));
    else {
      const identify = which('identify', env);
      if (identify) {
        const info = (await run(identify, ['-format', '%w %h', out], { env })).toString().trim().split(/\s+/);
        width = Number(info[0]); height = Number(info[1]);
      }
    }
    logShot(width, height, format, image.length);
    return screenshotResult({
      status: 'ok', source: 'device', tool: 'desktop_screenshot',
      frame_id: frameId(), width, height, captured_at: shanghaiNow(),
      mime_type: format === 'jpeg' ? 'image/jpeg' : 'image/png', image,
    });
  } catch (e) {
    if (/no display|cannot open display|connection refused|authorization|no protocol specified/i.test(e.message || '')) {
      return screenshotResult({ status: 'no_display', source: 'device', tool: 'desktop_screenshot', isError: true });
    }
    return screenshotResult({
      status: 'error', source: 'device', tool: 'desktop_screenshot',
      message: String(e.message || e).slice(0, 200), isError: true,
    });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
