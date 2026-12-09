# Remote Desktop MCP V2 runtime

## Status and design

The device agent discovers the active local graphical session through logind, not a guessed DISPLAY. On Wayland it uses a separate user-owned Portal runtime over a private Unix socket. Existing X11 code and MCP desktop tool names are retained. No public CDP port is needed.

Browser mode is explicitly enrolled by the operator. The official Playwright MCP package is pinned to 0.0.86; the launcher can reuse the installed Transporter package, not its credentials. Browser tools are advertised as a separate local backend, browser-runtime, with the rm_browser_ prefix. The agent keeps the stdio connection across Gateway reconnects; on an agent restart it reloads the local grant. A new Playwright process or extension connection may still request approval if the token is revoked/expired.

## Enable existing Chrome (one-time)

Use the local graphical user's terminal, not a remote Agent shell. Open the official Playwright extension in Chrome, review its permissions and obtain its extension token. Run:

    cd ~/Projects/SelfHostDesktopMCP
    bash scripts/runtime-v2.sh browser-extension

Enter yes, paste the token in the hidden local prompt, and optionally choose an upload directory. This stores only the separate Remote MCP credential in Secret Service and a mode-0600 local grant. Do not paste tokens into a chat, a remote tool, source code, or a command argument. No copying Transporter's token or cookies. If the extension requires additional approval, complete it locally. This is the official extension authorization mechanism, not an auto-clicker.

Alternative (separate persistent profile, safer isolation from the ordinary browser):

    bash scripts/runtime-v2.sh browser-profile

Log in to the sites yourself when needed. Do not copy credentials between profiles. Chrome sandbox remains enabled.

Verify:

    bash scripts/runtime-v2.sh status

From MCP, discover the backend with tools_list(server="browser-runtime"), then use the returned names (e.g. rm_browser_browser_navigate, rm_browser_browser_snapshot). The exact supported tool schemas depend on the pinned upstream release. Mutating tools remain mutating; ChatGPT and sites may still require their own confirmations. Upload is disabled unless the operator chooses a directory, then limited to canonical files beneath that directory, at most 20 MB each. No arbitrary code/evaluate/whole-browser close tools are exposed. These guardrails are not an isolation boundary against an already trusted shell client.

    bash scripts/runtime-v2.sh browser-pause
    bash scripts/runtime-v2.sh browser-resume
    bash scripts/runtime-v2.sh browser-revoke

Pause/revoke reject new calls, not necessarily already-running operations. Revocation removes the local grant and credential, restarts the agent; additionally revoke the client's access in the official extension.

## Enable Wayland

    bash scripts/runtime-v2.sh desktop-enroll

Choose exactly one monitor and the desired pointer/keyboard access in the real GNOME Portal dialog. The foreground process holds the approved session. If it prints restore=true, press Ctrl+C, then run:

    bash scripts/runtime-v2.sh desktop-start

This installs a user service tied to graphical-session.target; it uses the single-use restore token saved in Secret Service and rotates it when the Portal returns a new token. It refuses restore without a stored token. If the OS rejects or cannot restore the grant, normal user consent is still required. The Portal helper exits after explicit closure; it never silently approves a new grant.

    bash scripts/runtime-v2.sh desktop-revoke

This stops/disables the service, sets the local desktop stop file and removes the stored token. Also review the desktop's own sharing settings. Before re-enrolling, the operator must deliberately clear the local stop file.

The runtime uses RemoteDesktop Portal v2, ScreenCast Portal, PipeWire/GStreamer and the documented D-Bus Notify input methods, not EIS yet. Current scope: one granted monitor; logical geometry for input and actual pixel geometry for capture; printable ASCII, tab/newline, and key combinations. Unicode text, multiple monitors, global Wayland window enumeration/focus and EIS are not implemented. Locked/missing sessions fail closed. Screen pixels are returned only for requested captures; no persistent video recordings.

## Tests

    npm test
    node test/runtime-browser-live.js
    python3 -m py_compile agent/desktop/wayland/portal_runtime.py

The browser live test uses an independent temporary HOME/profile and loopback fixture; it checks navigation, clicking, cookie persistence after process reconnect, pause/resume, revocation and tool filtering. It does not use the operator's extension token or account. The real extension and Portal require explicit first consent; live screen capture, actual keyboard/pointer input, login/reboot restore must be tested after enrollment. Do not mistake passing unit tests for approved real desktop access.

## Scope and rollback

Existing backend configuration, authenticated Gateway and existing user services are not replaced by this source change. The Gateway UI includes a read-only local authorization status row when the updated Gateway is deployed. Old Gateway versions can still discover running prefixed tools from the updated device. No provider-side permission setting is changed. Do not suppress system or platform-required consent dialogs.
