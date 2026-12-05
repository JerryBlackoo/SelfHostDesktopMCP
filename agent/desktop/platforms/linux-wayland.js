/** Stub: linux-wayland support is a later (P4) milestone. */
function unavailable(method) {
  const err = new Error(`当前平台尚未实现桌面控制（需要 linux-wayland 适配）。`);
  err.code = 'UNSUPPORTED_PLATFORM';
  err.method = method;
  throw err;
}

export async function displayInfo() { return unavailable('displayInfo'); }
export async function moveMouse() { return unavailable('moveMouse'); }
export async function click() { return unavailable('click'); }
export async function drag() { return unavailable('drag'); }
export async function scroll() { return unavailable('scroll'); }
export async function typeText() { return unavailable('typeText'); }
export async function pressKeys() { return unavailable('pressKeys'); }
export async function listWindows() { return unavailable('listWindows'); }
export async function focusWindow() { return unavailable('focusWindow'); }
