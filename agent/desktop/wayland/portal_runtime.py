#!/usr/bin/python3
"""User-approved GNOME Wayland RemoteDesktop/ScreenCast session. Local Unix IPC only."""
import base64
import fcntl
import io
import json
import os
from pathlib import Path
import signal
import socket
import subprocess
import sys
import threading
import time
import uuid
import gi
gi.require_version("Gst", "1.0")
gi.require_version("GstVideo", "1.0")
gi.require_version("Gdk", "3.0")
from gi.repository import Gio, GLib, Gst, GstVideo, Gdk
from PIL import Image

DEST = "org.freedesktop.portal.Desktop"
OBJ = "/org/freedesktop/portal/desktop"
RD = "org.freedesktop.portal.RemoteDesktop"
SC = "org.freedesktop.portal.ScreenCast"
V = GLib.Variant
UID = os.getuid()
ROOT = Path("/run/user") / str(UID) / "remote-mcp"
SOCK = ROOT / "wayland.sock"
STOP = Path.home() / ".config/remote-mcp/desktop-stop"
ATTR = ["application", "remote-mcp", "service", "wayland-portal"]
BUTTON = {"left": 272, "right": 273, "middle": 274}
MAX_IMAGE = 800 * 1024

def command(args, **kw):
    return subprocess.run(args, capture_output=True, text=True, timeout=3, **kw)

def session():
    """Only an active local, unlocked graphical session owned by this user."""
    rows = command(["loginctl", "list-sessions", "--no-legend", "--no-pager"])
    for row in rows.stdout.splitlines():
        fields = row.split()
        if len(fields) < 2 or fields[1] != str(UID):
            continue
        p = command(["loginctl", "show-session", fields[0], "-p", "User", "-p", "Type", "-p", "Active", "-p", "Remote", "-p", "LockedHint"])
        data = dict(line.split("=", 1) for line in p.stdout.splitlines() if "=" in line)
        if data.get("User") == str(UID) and data.get("Type") == "wayland" and data.get("Active") == "yes" and data.get("Remote") != "yes":
            if data.get("LockedHint") != "no":
                raise RuntimeError("Desktop is locked; unlock locally")
            return fields[0]
    raise RuntimeError("No active local Wayland session")

def lookup_token():
    try:
        result = command(["secret-tool", "lookup", *ATTR])
        return result.stdout.strip() if result.returncode == 0 else ""
    except Exception:
        return ""

def clear_token():
    try:
        command(["secret-tool", "clear", *ATTR])
    except Exception:
        pass

def save_token(token):
    if not token:
        return False
    try:
        result = command(["secret-tool", "store", "--label=Remote MCP Wayland permission", *ATTR], input=token)
        return result.returncode == 0
    except Exception:
        return False

class Portal:
    def __init__(self):
        self.bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)
        self.handle = None
        self.pipe = None
        self.sink = None
        self.devices = 0
        self.stream = None
        self.logical = None
        self.persisted = False
        self.loop = GLib.MainLoop()
        self.session_id = session()
        self.closing = False
        self.stop_server = False
        self.deadline = 0
        self.last_session_check = 0

    def call(self, iface, method, signature, values, obj=OBJ, timeout=5000):
        return self.bus.call_sync(DEST, obj, iface, method, V(signature, values), None, Gio.DBusCallFlags.NONE, timeout, None)

    def request(self, iface, method, signature, args, opts):
        token = "r" + uuid.uuid4().hex
        sender = self.bus.get_unique_name()[1:].replace(".", "_")
        expected = "/org/freedesktop/portal/desktop/request/" + sender + "/" + token
        loop = GLib.MainLoop()
        response = []
        def received(_bus, _sender, path, _iface, _sig, params):
            if path == expected:
                response.append(params.unpack())
                loop.quit()
        sub = self.bus.signal_subscribe(DEST, "org.freedesktop.portal.Request", "Response", expected, None, Gio.DBusSignalFlags.NONE, received)
        timer = None
        try:
            opts = dict(opts, handle_token=V("s", token))
            actual = self.call(iface, method, signature, (*args, opts)).unpack()[0]
            if actual != expected:
                raise RuntimeError("Unexpected Portal request handle")
            timer = GLib.timeout_add_seconds(90, lambda: (loop.quit(), False)[1])
            if not response:
                loop.run()
            if not response:
                try:
                    self.call("org.freedesktop.portal.Request", "Close", "()", (), expected)
                except Exception:
                    pass
                raise RuntimeError("Portal authorization timed out")
            code, result = response[0]
            if code != 0:
                raise RuntimeError("Portal authorization declined or unavailable")
            return result
        finally:
            if timer:
                GLib.source_remove(timer)
            self.bus.signal_unsubscribe(sub)

    def start(self, restore):
        if STOP.exists():
            raise RuntimeError("Local desktop stop is active")
        token = lookup_token() if restore else ""
        if restore and not token:
            raise RuntimeError("No stored Portal grant; run local enrollment")
        result = self.request(RD, "CreateSession", "(a{sv})", (), {"session_handle_token": V("s", "s"+uuid.uuid4().hex)})
        self.handle = result["session_handle"]
        self.bus.signal_subscribe(DEST, "org.freedesktop.portal.Session", "Closed", self.handle, None, Gio.DBusSignalFlags.NONE, self.closed)
        opts = {"types": V("u", 3), "persist_mode": V("u", 2)}
        if token:
            opts["restore_token"] = V("s", token)
        self.request(RD, "SelectDevices", "(oa{sv})", (self.handle,), opts)
        self.request(SC, "SelectSources", "(oa{sv})", (self.handle,), {"types": V("u", 1), "multiple": V("b", False), "cursor_mode": V("u", 2)})
        result = self.request(RD, "Start", "(osa{sv})", (self.handle, ""), {})
        self.devices = int(result.get("devices", 0))
        streams = result.get("streams", [])
        if len(streams) != 1:
            raise RuntimeError("Select exactly one monitor for this version")
        self.stream, meta = streams[0]
        self.logical = meta.get("logical_size") or meta.get("size")
        if not self.logical or min(self.logical) <= 0:
            raise RuntimeError("Portal did not provide monitor geometry")
        # Rotation: old restore token is single use.
        self.persisted = save_token(result.get("restore_token", ""))
        if not self.persisted and token:
            clear_token()
        ret, fdlist = self.bus.call_with_unix_fd_list_sync(
            DEST, OBJ, SC, "OpenPipeWireRemote", V("(oa{sv})", (self.handle, {})), V("(h)", (0,)).get_type(),
            Gio.DBusCallFlags.NONE, 5000, None, None)
        fd = fdlist.get(ret.unpack()[0])
        # One portal-authorized PipeWire stream, no persistent video files.
        self.pipe = Gst.parse_launch("pipewiresrc fd=%d path=%d do-timestamp=true ! videoconvert ! video/x-raw,format=RGB ! appsink name=frame max-buffers=1 drop=true sync=false" % (fd, self.stream))
        self.sink = self.pipe.get_by_name("frame")
        if self.pipe.set_state(Gst.State.PLAYING) == Gst.StateChangeReturn.FAILURE:
            raise RuntimeError("PipeWire stream failed")
        print("Wayland portal ready; keyboard=%s pointer=%s restore=%s" % (bool(self.devices&1),bool(self.devices&2),self.persisted), flush=True)

    def closed(self, *_):
        self.handle = None
        if not self.closing:
            # Do not silently regain permission after compositor/user closes a session.
            clear_token()
            self.stop_server = True
            self.loop.quit()

    def check(self, device=0):
        if not self.handle or self.stop_server:
            raise RuntimeError("Portal session closed")
        if STOP.exists():
            raise RuntimeError("Desktop stopped by local operator")
        now = time.monotonic()
        if self.deadline and now > self.deadline:
            raise RuntimeError("Portal operation deadline exceeded")
        if now - self.last_session_check > 0.3:
            if session() != self.session_id:
                raise RuntimeError("Session changed, locked or stopped")
            self.last_session_check = now
        if device and self.devices & device != device:
            raise RuntimeError("Device not granted by Portal")

    def geometry(self):
        w,h = map(int,self.logical)
        return dict(platform="linux-wayland", width=w, height=h, origin_x=0, origin_y=0,
                    authorization="active", persistent=self.persisted, monitor_id="portal-monitor",
                    monitors=[dict(monitor_id="portal-monitor",primary=True,width=w,height=h,origin_x=0,origin_y=0)],
                    capabilities=dict(screenshot=True, pointer=bool(self.devices&2), keyboard=bool(self.devices&1), windows=False))

    def shot(self, args):
        if args.get("monitor_id") not in (None,"portal-monitor"):
            raise RuntimeError("Requested monitor not granted")
        sample = self.sink.emit("try-pull-sample", 3 * Gst.SECOND)
        if not sample:
            raise RuntimeError("No fresh PipeWire frame")
        info = GstVideo.VideoInfo.new_from_caps(sample.get_caps())
        buf = sample.get_buffer()
        ok, mapping = buf.map(Gst.MapFlags.READ)
        if not ok:
            raise RuntimeError("Frame map failed")
        try:
            w,h = info.width,info.height
            im = Image.frombytes("RGB", (w,h), bytes(mapping.data)[info.offset[0]:], "raw", "RGB",info.stride[0],1)
        finally:
            buf.unmap(mapping)
        maximum = min(4096,max(32,int(args.get("max_width",1280))))
        im.thumbnail((maximum, 100000), Image.Resampling.LANCZOS)
        fmt = "PNG" if args.get("format") == "png" else "JPEG"
        out = io.BytesIO()
        im.save(out, fmt, quality=min(100,max(1,int(args.get("quality",70)))))
        if len(out.getbuffer()) > MAX_IMAGE:
            raise RuntimeError("Image too large; reduce width or choose JPEG")
        return dict(self.geometry(), image=base64.b64encode(out.getvalue()).decode("ascii"),
                    image_width=im.width,image_height=im.height,mime_type="image/png" if fmt=="PNG" else "image/jpeg")

    def notify(self, method, suffix, args, device):
        self.check(device)
        self.call(RD, method, "(oa{sv}"+suffix+")", (self.handle,{},*args), timeout=2000)

    def move(self,x,y):
        w,h = self.logical
        if not (0 <= x < w and 0 <= y < h):
            raise RuntimeError("Pointer outside granted monitor")
        self.notify("NotifyPointerMotionAbsolute","udd",(self.stream,float(x),float(y)),2)

    def button(self,b,state):
        self.notify("NotifyPointerButton","iu",(BUTTON[b],state),2)

    def key(self,k,state):
        self.notify("NotifyKeyboardKeysym","iu",(int(k),state),1)

    def release(self,method,suffix,args):
        # Always attempt release after partial failures, without a new press.
        if self.handle:
            try:
                self.call(RD,method,"(oa{sv}"+suffix+")",(self.handle,{},*args),timeout=2000)
            except Exception:
                pass

    def handle_call(self, data):
        self.deadline = time.monotonic() + 25
        self.last_session_check = 0
        self.check()
        op = data.get("op")
        a = data.get("args",{})
        if op == "status": return self.geometry()
        if op == "screenshot": return self.shot(a)
        if op == "move": self.move(int(a["px"]),int(a["py"]))
        elif op == "click":
            b=a.get("button","left")
            for i in range(2 if a.get("click_count")==2 else 1):
                try: self.button(b,1)
                finally: self.release("NotifyPointerButton","iu",(BUTTON[b],0))
                if i==0: time.sleep(.06)
        elif op == "drag":
            b=a.get("button","left")
            self.move(a["from"]["px"],a["from"]["py"])
            try:
                self.button(b,1)
                self.move(a["to"]["px"],a["to"]["py"])
            finally: self.release("NotifyPointerButton","iu",(BUTTON[b],0))
        elif op == "scroll":
            for axis,delta in [(0,a.get("dy",0)),(1,a.get("dx",0))]:
                if delta:
                    self.notify("NotifyPointerAxisDiscrete","ui",(axis,max(-20,min(20,int(delta)))),2)
        elif op == "keys":
            aliases={"ctrl":"Control_L","control":"Control_L","alt":"Alt_L","shift":"Shift_L","super":"Super_L","meta":"Meta_L","cmd":"Super_L","Enter":"Return","Esc":"Escape","Backspace":"BackSpace","Space":"space"}
            for combo in a["keys"]:
                values=[Gdk.keyval_from_name(aliases.get(k,k)) for k in combo.split("+")]
                if any(v in (0,0xffffff) for v in values):
                    raise RuntimeError("Unsupported key")
                pressed=[]
                try:
                    for v in values:
                        self.key(v,1);pressed.append(v)
                finally:
                    for v in reversed(pressed): self.release("NotifyKeyboardKeysym","iu",(v,0))
        elif op == "text":
            t=a["text"]
            if not isinstance(t,str) or len(t)>2000 or any(not (32<=ord(c)<=126) and c not in "\n\t" for c in t):
                raise RuntimeError("Wayland text injection currently supports printable ASCII, tab and newline only")
            for c in t:
                v=Gdk.keyval_from_name("Return" if c=="\n" else "Tab") if c in "\n\t" else Gdk.unicode_to_keyval(ord(c))
                try: self.key(v,1)
                finally: self.release("NotifyKeyboardKeysym","iu",(v,0))
        else:
            raise RuntimeError("Unsupported operation")
        return {"ok": True}

    def serve(self, server):
        def worker():
            server.settimeout(0.5)
            while not self.stop_server:
                try: conn,_ = server.accept()
                except socket.timeout: continue
                except OSError: break
                with conn:
                    try:
                        conn.settimeout(5)
                        data = conn.makefile("rb").readline(65537)
                        if len(data)>65536 or not data.endswith(b"\n"):
                            raise RuntimeError("Invalid request")
                        req=json.loads(data)
                        result=[]
                        finished=threading.Event()
                        cancelled=threading.Event()
                        def dispatch():
                            if cancelled.is_set():
                                finished.set()
                                return False
                            try: result.append({"result": self.handle_call(req)})
                            except Exception as exc: result.append({"error":str(exc)[:200]})
                            finally: finished.set()
                            return False
                        GLib.idle_add(dispatch)
                        if not finished.wait(30):
                            cancelled.set()
                            raise RuntimeError("Portal call timed out; do not blindly retry")
                        conn.sendall((json.dumps(result[0])+"\n").encode())
                    except Exception as exc:
                        try: conn.sendall((json.dumps({"error":str(exc)[:200]})+"\n").encode())
                        except OSError: pass
        threading.Thread(target=worker,daemon=True).start()
        self.loop.run()

    def close(self):
        self.closing=True
        self.stop_server=True
        if self.pipe:
            self.pipe.set_state(Gst.State.NULL)
        if self.handle:
            try: self.call("org.freedesktop.portal.Session","Close","()",(),self.handle)
            except Exception: pass

def main():
    os.umask(0o077)
    if UID == 0: raise RuntimeError("Run as graphical user")
    if len(sys.argv)!=2 or sys.argv[1] not in ("--enroll","--restore","--revoke"):
        raise RuntimeError("Use --enroll locally, --restore, or --revoke")
    if sys.argv[1]=="--revoke":
        clear_token()
        print("Stored Wayland restore grant cleared; stop the runtime and revoke in desktop settings as well.")
        return
    ROOT.mkdir(mode=0o700,exist_ok=True)
    if ROOT.is_symlink() or ROOT.stat().st_uid!=UID or ROOT.stat().st_mode & 0o077:
        raise RuntimeError("Unsafe runtime directory")
    with open(ROOT/"wayland.lock","a") as lock:
        fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
        Gst.init(None)
        portal=Portal()
        server=socket.socket(socket.AF_UNIX,socket.SOCK_STREAM)
        try:
            portal.start(sys.argv[1]=="--restore")
            SOCK.unlink(missing_ok=True)
            server.bind(str(SOCK));os.chmod(SOCK,0o600);server.listen(4)
            for sig in (signal.SIGTERM,signal.SIGINT):
                GLib.unix_signal_add(GLib.PRIORITY_DEFAULT,sig,lambda:(portal.loop.quit(),False)[1])
            portal.serve(server)
        finally:
            server.close()
            SOCK.unlink(missing_ok=True)
            portal.close()
if __name__=="__main__":
    try: main()
    except Exception as exc:
        print("Wayland runtime: "+str(exc)[:200],file=sys.stderr)
        sys.exit(1)
