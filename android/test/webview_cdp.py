#!/usr/bin/env python3
"""Drive the app's WebView (debug build) on a connected device or emulator over DevTools.
usage: webview_cdp.py step [step ...]
  js:<expr>  evaluate in the page (awaits promises, prints value) | wait:<sec>
  shot:<path>  screenshot of the whole phone screen (adb screencap)
  adb:<shell command>  run on the device, e.g. adb:svc wifi disable
  reload  reload the page
"""
import base64, json, os, socket, subprocess, sys, time, urllib.request
from urllib.parse import urlparse

ADB = os.path.expanduser("~/Library/Android/sdk/platform-tools/adb")
def adb(*a): return subprocess.run([ADB, *a], capture_output=True, text=True).stdout
pid = adb("shell", "pidof", "com.edbeesley.fplsorted").strip()
sock = f"webview_devtools_remote_{pid}"
if sock not in adb("shell", "cat", "/proc/net/unix"):
    sys.exit(f"no WebView DevTools socket for pid {pid!r} (is the debug build running?)")
subprocess.run([ADB, "forward", "tcp:9337", f"localabstract:{sock}"], check=True, capture_output=True)
tabs = json.load(urllib.request.urlopen("http://127.0.0.1:9337/json"))
ws = [t for t in tabs if t.get("type") == "page"][0]["webSocketDebuggerUrl"]
u = urlparse(ws); s = socket.create_connection((u.hostname or "127.0.0.1", u.port or 9337))
key = base64.b64encode(os.urandom(16)).decode()
s.send((f"GET {u.path} HTTP/1.1\r\nHost: 127.0.0.1:9337\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
        f"Sec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n").encode())
buf = b""
while b"\r\n\r\n" not in buf: buf += s.recv(4096)
pending = [buf.split(b"\r\n\r\n", 1)[1]]
def send(obj):
    data = json.dumps(obj).encode(); hdr = bytearray([0x81]); mask = os.urandom(4); n = len(data)
    if n < 126: hdr.append(0x80 | n)
    elif n < 65536: hdr += bytes([0x80 | 126]) + n.to_bytes(2, "big")
    else: hdr += bytes([0x80 | 127]) + n.to_bytes(8, "big")
    s.send(bytes(hdr) + mask + bytes(b ^ mask[i % 4] for i, b in enumerate(data)))
def need(k):
    while len(pending[0]) < k:
        chunk = s.recv(1 << 20)
        if not chunk: raise ConnectionError("closed")
        pending[0] += chunk
    out, pending[0] = pending[0][:k], pending[0][k:]; return out
def recv():
    b0, b1 = need(2); n = b1 & 0x7F
    if n == 126: n = int.from_bytes(need(2), "big")
    elif n == 127: n = int.from_bytes(need(8), "big")
    return json.loads(need(n))
mid = [0]
def call(m, params=None):
    mid[0] += 1; send({"id": mid[0], "method": m, "params": params or {}})
    while True:
        r = recv()
        if r.get("id") == mid[0]: return r
for arg in sys.argv[1:]:
    if arg.startswith("wait:"): time.sleep(float(arg[5:]))
    elif arg.startswith("js:"):
        r = call("Runtime.evaluate", {"expression": arg[3:], "awaitPromise": True, "returnByValue": True})
        print("js ->", r.get("result", {}).get("result", {}).get("value", r.get("result")), flush=True)
    elif arg.startswith("adb:"):
        print("adb ->", adb("shell", *arg[4:].split()).strip(), flush=True)
    elif arg == "reload":
        call("Page.reload", {"ignoreCache": True}); time.sleep(3)
    elif arg.startswith("shot:"):
        open(arg[5:], "wb").write(subprocess.run([ADB, "exec-out", "screencap", "-p"], capture_output=True).stdout); print("saved", arg[5:], flush=True)
