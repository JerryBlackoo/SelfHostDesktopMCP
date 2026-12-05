import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DESKTOP_UI_URI, pngDimensions, shanghaiNow, frameId, screenshotResult } from '../../lib/desktop-result.js';

const TEST_PNG = path.join(path.dirname(fileURLToPath(import.meta.url)), 'test-preview.png');

const UI_META = {
  ui: { resourceUri: DESKTOP_UI_URI },
  'openai/outputTemplate': DESKTOP_UI_URI,
  'ui/resourceUri': DESKTOP_UI_URI,
};

export const PREVIEW_SCREENSHOT_TOOL = {
  name: 'preview_screenshot',
  title: 'Get fixed screenshot test image',
  description: 'Return a fixed non-private sample for diagnostics, without creating a chat card. To show a test card to the user, use show_desktop_screenshot with test_image:true instead.',
  inputSchema: { type: 'object', properties: {} },
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
};

export const DESKTOP_SCREENSHOT_TOOL = {
  name: 'desktop_screenshot',
  title: 'Read desktop screenshot without a card',
  description: 'Capture a real screenshot for analysis and return data only. This does not show a card. When the user asks to see their desktop, use show_desktop_screenshot once instead.',
  inputSchema: {
    type: 'object',
    properties: {
      device_id: { type: 'string', description: 'Target device (optional if one is selected).' },
      monitor_id: { type: 'string' },
      format: { type: 'string', enum: ['png', 'jpeg'] },
      max_width: { type: 'number', description: 'Shrink the image if it is wider than this (default 1280).' },
      quality: { type: 'number', description: 'JPEG quality 1–100.' },
      target: { type: 'string', enum: ['model', 'ui', 'both'] },
    },
  },
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
};

export const SHOW_DESKTOP_SCREENSHOT_TOOL = {
  ...DESKTOP_SCREENSHOT_TOOL,
  name: 'show_desktop_screenshot',
  title: 'Show one desktop screenshot card',
  description: 'Capture and show one screenshot in the chat. Call this once for a user-facing screenshot, without a separate capture, test, or diagnostics call. Set test_image:true only if the user asks to see the fixed non-private test image instead.',
  inputSchema: { type: 'object', properties: {
    device_id: DESKTOP_SCREENSHOT_TOOL.inputSchema.properties.device_id,
    monitor_id: DESKTOP_SCREENSHOT_TOOL.inputSchema.properties.monitor_id,
    test_image: { type: 'boolean' },
  }, additionalProperties: false },
  _meta: {
    ...UI_META,
    'openai/toolInvocation/invoking': 'Capturing desktop…',
    'openai/toolInvocation/invoked': 'Desktop preview ready.',
  },
};

// Data-only internal actions must never have a UI resource binding; otherwise
// ChatGPT may mount another card for every refresh or attempted download.
export const VIEWER_REFRESH_TOOL = {
  name: 'desktop_viewer_refresh',
  description: 'Update the existing screenshot viewer, optionally preparing a one-time PNG download.',
  inputSchema: { type: 'object', properties: {
    device_id: { type: 'string' },
    download: { type: 'boolean' },
  }, required: ['device_id'] },
  annotations: { readOnlyHint: true, destructiveHint: false },
  _meta: { ui: { visibility: ['app'] } },
};

export function handlePreviewScreenshot() {
  const image = fs.readFileSync(TEST_PNG);
  const { width, height } = pngDimensions(image);
  return screenshotResult({
    status: 'ok',
    source: 'fixed_test',
    tool: 'preview_screenshot',
    frame_id: frameId(),
    width,
    height,
    captured_at: shanghaiNow(),
    mime_type: 'image/png',
    image,
  });
}

export async function handleDesktopScreenshot(deps, ctx, args = {}) {
  const { resolveDevice, relay, listDevices, RelayError } = deps;
  const deviceId = resolveDevice(ctx, args);
  if (!deviceId) {
    return screenshotResult({
      status: 'error', source: 'device', tool: 'desktop_screenshot',
      message: 'No device selected; call devices_list then device_select', isError: true,
    });
  }
  const info = listDevices().find((d) => d.device_id === deviceId);
  if (!info) {
    return screenshotResult({
      status: 'error', source: 'device', tool: 'desktop_screenshot',
      device_id: deviceId, message: `Unknown device ${deviceId}`, isError: true,
    });
  }
  if (info.status !== 'online') {
    return screenshotResult({
      status: 'offline', source: 'device', tool: 'desktop_screenshot',
      device_id: deviceId, device_name: info.name, isError: true,
    });
  }
  const forward = {};
  if (args.monitor_id) forward.monitor_id = String(args.monitor_id);
  if (args.format === 'png' || args.format === 'jpeg') forward.format = args.format;
  const maxWidth = Number(args.max_width);
  if (Number.isFinite(maxWidth)) forward.max_width = maxWidth;
  const quality = Number(args.quality);
  if (Number.isFinite(quality)) forward.quality = quality;
  try {
    const result = await relay(deviceId, 'tools/call', { name: 'desktop_screenshot', arguments: forward }, 45_000);
    return enrichDeviceResult(result, { device_id: deviceId, device_name: info.name, uiOnly: args.target === 'ui' });
  } catch (e) {
    if (e instanceof RelayError && e.code === 'DEVICE_OFFLINE') {
      return screenshotResult({
        status: 'offline', source: 'device', tool: 'desktop_screenshot',
        device_id: deviceId, device_name: info.name, isError: true,
      });
    }
    if (e instanceof RelayError && (e.code === 'UNKNOWN_TOOL' || /unknown tool/i.test(e.message || ''))) {
      return screenshotResult({
        status: 'error', source: 'device', tool: 'desktop_screenshot',
        device_id: deviceId, device_name: info.name,
        message: 'This device agent does not yet support desktop_screenshot.', isError: true,
      });
    }
    throw e;
  }
}

function enrichDeviceResult(result, { device_id, device_name, uiOnly }) {
  const sc = {
    ...(result?.structuredContent ?? {}),
    device_id,
    device_name,
    tool: 'desktop_screenshot',
    source: result?.structuredContent?.source ?? 'device',
  };
  const imageItem = Array.isArray(result?.content) ? result.content.find((c) => c.type === 'image') : null;
  const metaShot = result?._meta?.screenshot ?? (imageItem ? { mimeType: imageItem.mimeType, data: imageItem.data } : null);
  // Widget polling does not need to send image bytes to the model or duplicate
  // them in structuredContent. Keep diagnostics and device scope unchanged.
  if (uiOnly) {
    const fallback = /^data:(image\/(?:png|jpeg));base64,([A-Za-z0-9+/=]+)$/.exec(sc.image_data_url ?? '');
    const shot = metaShot?.data ? metaShot : (fallback ? { mimeType: fallback[1], data: fallback[2] } : null);
    delete sc.image_data_url;
    return {
      content: (result?.content ?? []).filter((c) => c.type !== 'image'),
      structuredContent: sc,
      _meta: { ...(result?._meta ?? {}), ...(shot ? { screenshot: shot } : {}) },
      isError: !!result?.isError,
    };
  }
  if (metaShot?.data && !sc.image_data_url) sc.image_data_url = `data:${metaShot.mimeType || 'image/png'};base64,${metaShot.data}`;
  return {
    content: result?.content ?? [],
    structuredContent: sc,
    _meta: { ...(result?._meta ?? {}), ...(metaShot ? { screenshot: metaShot } : {}) },
    isError: !!result?.isError,
  };
}

const ACTION = (name, description, properties, required, { readOnly = false } = {}) => ({
  name,
  description,
  inputSchema: { type: 'object', properties: { device_id: { type: 'string', description: 'Target device (optional if one is selected).' }, ...properties }, required },
  annotations: { readOnlyHint: readOnly, destructiveHint: false, openWorldHint: false },
});

export const DESKTOP_ACTION_TOOLS = [
  ACTION('desktop_mouse_move', 'Move the remote mouse to a normalized (0–1) point on the last screenshot of the selected device.', { x: { type: 'number' }, y: { type: 'number' }, frame_id: { type: 'string' }, monitor_id: { type: 'string' } }, ['x', 'y']),
  ACTION('desktop_mouse_click', 'Click the remote mouse at a normalized (0–1) point on the last screenshot. button: left/right/middle; click_count 1 or 2.', { x: { type: 'number' }, y: { type: 'number' }, button: { type: 'string', enum: ['left', 'right', 'middle'] }, click_count: { type: 'number' }, frame_id: { type: 'string' }, monitor_id: { type: 'string' } }, ['x', 'y']),
  ACTION('desktop_mouse_drag', 'Drag the remote mouse from (x,y) to (x2,y2) in normalized 0–1 screenshot coordinates.', { x: { type: 'number' }, y: { type: 'number' }, x2: { type: 'number' }, y2: { type: 'number' }, button: { type: 'string', enum: ['left', 'right', 'middle'] }, frame_id: { type: 'string' } }, ['x', 'y', 'x2', 'y2']),
  ACTION('desktop_mouse_scroll', 'Scroll the remote mouse wheel. dy>0 is down, dx>0 is right. Optional (x,y) moves first.', { dx: { type: 'number' }, dy: { type: 'number' }, x: { type: 'number' }, y: { type: 'number' }, frame_id: { type: 'string' } }, []),
  ACTION('desktop_keyboard_type', 'Type text into the focused remote window. Typed characters are not written to logs.', { text: { type: 'string' } }, ['text']),
  ACTION('desktop_keyboard_press', 'Press a key or combination on the remote desktop, e.g. Return or ctrl+c. Key names are allow-listed.', { keys: { type: 'array', items: { type: 'string' } }, key: { type: 'string' } }, []),
  ACTION('desktop_windows_list', 'List visible windows on the selected device.', {}, [], { readOnly: true }),
  ACTION('desktop_window_focus', 'Focus a window by window_id from desktop_windows_list.', { window_id: { type: 'string' } }, ['window_id']),
  ACTION('desktop_display_info', 'Return the selected device display platform, resolution, and monitor layout.', {}, [], { readOnly: true }),
  ACTION('desktop_control_stop', 'Stop remote mouse and keyboard control on the selected device until desktop_control_start.', {}, []),
  ACTION('desktop_control_start', 'Start or reset a desktop control session (clears the 20-step and failure limits). Screenshots still work while stopped.', {}, []),
];

export const DESKTOP_ACTION_NAMES = new Set(DESKTOP_ACTION_TOOLS.map((t) => t.name));

export async function handleDesktopAction(deps, ctx, name, args = {}) {
  const { resolveDevice, relay, listDevices, RelayError } = deps;
  const deviceId = resolveDevice(ctx, args);
  if (!deviceId) {
    return { content: [{ type: 'text', text: 'No device selected; call devices_list then device_select' }], structuredContent: { status: 'error', message: 'No device selected' }, isError: true };
  }
  const info = listDevices().find((d) => d.device_id === deviceId);
  if (!info) {
    return { content: [{ type: 'text', text: `Unknown device ${deviceId}` }], structuredContent: { status: 'error', device_id: deviceId, message: `Unknown device ${deviceId}` }, isError: true };
  }
  if (info.status !== 'online') {
    return { content: [{ type: 'text', text: `电脑离线：设备 ${deviceId} 当前未连接。` }], structuredContent: { status: 'offline', device_id: deviceId, device_name: info.name }, isError: true };
  }
  const forward = { ...args };
  delete forward.device_id;
  try {
    const result = await relay(deviceId, 'tools/call', { name, arguments: forward }, 20_000);
    const sc = { ...(result?.structuredContent ?? {}), device_id: deviceId, device_name: info.name, tool: name };
    return { content: result?.content ?? [], structuredContent: sc, _meta: result?._meta ?? {}, isError: !!result?.isError };
  } catch (e) {
    if (e instanceof RelayError && e.code === 'DEVICE_OFFLINE') {
      return { content: [{ type: 'text', text: `电脑离线：设备 ${deviceId} 当前未连接。` }], structuredContent: { status: 'offline', device_id: deviceId, device_name: info.name }, isError: true };
    }
    if (e instanceof RelayError && (e.code === 'UNKNOWN_TOOL' || /unknown tool/i.test(e.message || ''))) {
      return { content: [{ type: 'text', text: 'This device agent does not yet support this desktop control tool.' }], structuredContent: { status: 'error', device_id: deviceId, device_name: info.name, message: 'Agent does not support this tool' }, isError: true };
    }
    throw e;
  }
}
