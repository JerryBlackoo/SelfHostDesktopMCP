#!/usr/bin/env bash
# Run from the graphical user's local terminal. Never send extension tokens to an agent.
set -euo pipefail
umask 077
here="$(cd -- "$(dirname -- "$0")/.." && pwd)"
conf="$HOME/.config/remote-mcp"
browser="$HOME/.local/share/remote-mcp/browser"
unit="$HOME/.config/systemd/user/remote-mcp-wayland.service"
mkdir -p "$conf" "$browser"
grant="$conf/browser-runtime.json"
if [[ "$(id -u)" == 0 ]]; then echo "Use the ordinary desktop user." >&2; exit 1; fi
require_tty() { [[ -t 0 && -t 1 ]] || { echo "Run this authorization step yourself in a local graphical terminal." >&2; exit 1; }; }
browser_grant() {
  require_tty
  echo "This authorizes the already paired Remote MCP client to control the selected browser. Continue? [yes/no]"
  read -r answer; [[ "$answer" == yes ]] || exit 1
  local mode="$1"
  if [[ "$mode" == extension ]]; then
    source "$here/scripts/normalize-extension-token.sh"
    echo "Copy using the official Playwright extension copy button."
    echo "Paste the entire copied line using Ctrl+Shift+V (or terminal Paste), then Enter."
    echo "Both the raw token and PLAYWRIGHT_MCP_EXTENSION_TOKEN=... are accepted. Input is hidden."
    while true; do
      IFS= read -rs raw_token || { printf '\n'; exit 1; }
      printf '\n'
      if token="$(normalize_extension_token "$raw_token")"; then
        unset raw_token
        break
      fi
      unset raw_token
      echo "Invalid or empty input. Copy the extension value again and paste it here; Ctrl+C cancels."
    done
    printf '%s' "$token" | secret-tool store --label="Remote MCP Playwright extension" application remote-mcp service playwright-extension
    unset token
  fi
  echo "Optional: enter an absolute directory that Remote MCP may upload files from; leave blank to prohibit file uploads."
  read -r upload_dir
  node --input-type=module - "$grant" "$mode" "$upload_dir" <<'JS'
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
const [file,mode,raw]=process.argv.slice(2);
const uploadRoots=[];
if(raw){
  if(!path.isAbsolute(raw))throw Error('Upload directory must be absolute');
  const dir=fs.realpathSync(raw);
  if(!fs.statSync(dir).isDirectory()||dir===path.parse(dir).root||dir===os.homedir())throw Error('Choose a specific project directory');
  uploadRoots.push(dir);
}
const tmp=file+'.'+process.pid+'.tmp';
fs.writeFileSync(tmp,JSON.stringify({enabled:true,mode,profile:'Default',uploadRoots})+'\n',{mode:0o600,flag:'wx'});
fs.renameSync(tmp,file);
JS
  rm -f "$browser/paused"
  systemctl --user restart remote-mcp-agent.service
  echo "Browser runtime configured. Use tools_list for browser-runtime. For extension mode, revoke clients in the extension UI as needed."
}
install_unit() {
  mkdir -p "$(dirname "$unit")"
  cat > "$unit" <<EOF
[Unit]
Description=Remote MCP Wayland Portal runtime
After=graphical-session-pre.target
PartOf=graphical-session.target

[Service]
Type=simple
ExecStart=/usr/bin/python3 "$here/agent/desktop/wayland/portal_runtime.py" --restore
Restart=on-abnormal
RestartSec=5

[Install]
WantedBy=graphical-session.target
EOF
  systemctl --user daemon-reload
}
case "${1:-}" in
  browser-extension) browser_grant extension ;;
  browser-profile) browser_grant persistent ;;
  browser-pause) touch "$browser/paused"; echo "New browser calls paused." ;;
  browser-resume) require_tty; rm -f "$browser/paused"; echo "Browser resumed." ;;
  browser-revoke)
    require_tty
    touch "$browser/paused"
    rm -f "$grant"
    secret-tool clear application remote-mcp service playwright-extension || true
    systemctl --user restart remote-mcp-agent.service
    echo "Local browser grant removed. Also revoke Remote MCP client in Playwright extension, if used."
    ;;
  desktop-enroll)
    require_tty
    echo "Choose one monitor and keyboard/pointer in the official GNOME dialog. Do not share unintended monitors."
    if [[ -e "$conf/desktop-stop" ]]; then echo "Local desktop stop exists. Review and clear it locally before enrollment."; exit 1; fi
    if systemctl --user is-active --quiet remote-mcp-wayland.service; then echo "Stop the existing runtime before enrolling again."; exit 1; fi
    echo "The foreground helper retains the approved session. If restore=true is printed, press Ctrl+C, then run desktop-start."
    /usr/bin/python3 "$here/agent/desktop/wayland/portal_runtime.py" --enroll
    ;;
  desktop-start)
    require_tty
    install_unit
    systemctl --user enable --now remote-mcp-wayland.service
    ;;
  desktop-revoke)
    require_tty
    touch "$conf/desktop-stop"
    systemctl --user disable --now remote-mcp-wayland.service 2>/dev/null || true
    /usr/bin/python3 "$here/agent/desktop/wayland/portal_runtime.py" --revoke
    echo "Desktop grant removed. Revoke any remaining OS sharing in GNOME."
    ;;
  status)
    node --input-type=module -e "import {detectSession} from '$here/agent/desktop/session-detector.js'; import {localGrant} from '$here/agent/browser/config.js'; console.log(JSON.stringify({session:detectSession(),browser:localGrant()?.mode||'not enrolled'},null,2))"
    systemctl --user is-active remote-mcp-wayland.service || true
    ;;
  *) echo "Usage: $0 browser-extension|browser-profile|browser-pause|browser-resume|browser-revoke|desktop-enroll|desktop-start|desktop-revoke|status"; exit 2 ;;
esac
