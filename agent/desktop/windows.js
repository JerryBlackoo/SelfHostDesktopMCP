import { actionResult, assertCanInput, noteGuiFailure, noteGuiSuccess, serialize } from './session.js';

export async function windowsList(adapter) {
  try {
    const windows = await adapter.listWindows();
    return actionResult({
      status: 'ok',
      message: `Found ${windows.length} window(s).`,
      tool: 'desktop_windows_list',
      windows,
    });
  } catch (e) {
    return actionResult({ status: 'error', message: String(e.message || e).slice(0, 200), isError: true, error_code: e.code || 'INPUT_ERROR' });
  }
}

export async function windowFocus(adapter, args = {}) {
  return serialize(async () => {
    try {
      assertCanInput();
      const id = String(args.window_id || args.id || '').trim();
      if (!id) return actionResult({ status: 'error', message: 'window_id is required', isError: true, error_code: 'INVALID_ARGUMENT' });
      await adapter.focusWindow(id);
      noteGuiSuccess();
      return actionResult({ status: 'ok', message: `Focused window ${id}.`, tool: 'desktop_window_focus', window_id: id });
    } catch (e) {
      noteGuiFailure();
      return actionResult({ status: 'error', message: String(e.message || e).slice(0, 200), isError: true, error_code: e.code || 'INPUT_ERROR' });
    }
  });
}
