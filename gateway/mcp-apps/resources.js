import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DESKTOP_UI_URI } from '../../lib/desktop-result.js';

export { DESKTOP_UI_URI };

// A ChatGPT transcript can persist the exact URI recorded at tool invocation.
const LEGACY_URIS = new Set([
  'ui://remote-desktop/viewer.html',
  'ui://remote-desktop/viewer-v2.html',
  'ui://remote-desktop/viewer-v3.html',
]);
const here = path.dirname(fileURLToPath(import.meta.url));
const VIEWER_CANDIDATES = [
  path.resolve(here, '../../apps/desktop-viewer/dist/viewer.html'),
];

export function listAppResources() {
  return [{
    uri: DESKTOP_UI_URI,
    name: 'Remote Desktop Viewer',
    description: 'Display remote desktop screenshots with resolution and capture time.',
    mimeType: 'text/html;profile=mcp-app',
  }];
}

export function readAppResource(uri, publicUrl) {
  if (uri !== DESKTOP_UI_URI && !LEGACY_URIS.has(uri)) return null;
  const file = VIEWER_CANDIDATES.find((p) => fs.existsSync(p));
  if (!file) {
    const err = new Error('Viewer HTML is not built (run npm run build:viewer)');
    err.rpc = { code: -32603, message: err.message };
    throw err;
  }
  return {
    contents: [{
      uri,
      mimeType: 'text/html;profile=mcp-app',
      text: fs.readFileSync(file, 'utf8'),
      _meta: {
        ui: { prefersBorder: true },
        'openai/ui': { availableDisplayModes: ['inline'] },
        ...(publicUrl ? { 'openai/widgetCSP': { redirect_domains: [new URL(publicUrl).origin] } } : {}),
        'openai/widgetPrefersBorder': true,
      },
    }],
  };
}
