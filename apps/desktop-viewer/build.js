#!/usr/bin/env node
import * as esbuild from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = path.dirname(fileURLToPath(import.meta.url));
const outdir = path.join(dir, 'dist');
fs.mkdirSync(outdir, { recursive: true });

const bundled = await esbuild.build({
  entryPoints: [path.join(dir, 'app.js')],
  bundle: true,
  format: 'esm',
  platform: 'browser',
  write: false,
  minify: true,
  legalComments: 'none',
});
const script = bundled.outputFiles[0].text.replace(/<\/script/gi, '<\\/script');
const css = fs.readFileSync(path.join(dir, 'style.css'), 'utf8');
const html = `<!doctype html>
<html lang="zh-CN">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Remote Desktop</title>
<style>${css}</style>
<body>
  <div id="desktop-viewer">
    <header class="bar">
      <div class="title">
        <span class="dot" aria-hidden="true"></span>
        <span id="status" data-state="wait">等待截图…</span>
      </div>
      <button id="refresh" type="button" title="刷新截图" aria-label="刷新截图" disabled>
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <polyline points="23 4 23 10 17 10"></polyline>
          <polyline points="1 20 1 14 7 14"></polyline>
          <path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"></path>
        </svg>
      </button>
    </header>
    <div class="stage">
      <p id="placeholder">等待截图…</p>
      <img id="screen" alt="Remote desktop screenshot" hidden>
    </div>
    <p id="meta" class="meta"></p>
  </div>
  <script type="module">${script}</script>
</body>
</html>
`;
const dest = path.join(outdir, 'viewer.html');
fs.writeFileSync(dest, html);
console.log('wrote', dest, html.length, 'bytes');
