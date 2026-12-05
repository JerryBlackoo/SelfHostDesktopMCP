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
const template = fs.readFileSync(path.join(dir, 'index.html'), 'utf8');
function inline(html, marker, value) {
  if (html.split(marker).length !== 2) throw new Error('Expected one template marker: ' + marker);
  return html.replace(marker, () => value);
}
const html = inline(
  inline(template, '<link rel="stylesheet" href="./style.css">', '<style>' + css + '</style>'),
  '<script type="module" src="./app.js"></script>',
  '<script type="module">' + script + '</script>',
);
const dest = path.join(outdir, 'viewer.html');
fs.writeFileSync(dest, html);
console.log('wrote', dest, html.length, 'bytes');
