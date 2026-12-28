#!/usr/bin/env python3
"""Drive headless Chrome over DevTools for page checks.
usage: cdp.py URL WIDTH HEIGHT step [step ...]
  js:<expr>  evaluate (awaits promises, prints value) | wait:<sec> | shot:<path>
  nav:<url>  go to another page | net:offline / net:online  switch the network off or on
"""
import json, subprocess, time, urllib.request, base64, os, socket, sys
from urllib.parse import urlparse

url, w, h = sys.argv[1], int(sys.argv[2]), int(sys.argv[3])
chrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
prof = os.path.expanduser("~/.cache/cdp_prof")
subprocess.run(["rm", "-rf", prof])
p = subprocess.Popen([chrome, "--headless=new", "--disable-gpu", "--hide-scrollbars",
                      f"--window-size={w},{h}", "--remote-debugging-port=9336",
                      f"--user-data-dir={prof}", "about:blank"],
                     stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
try:
    for _ in range(80):
        try:
            tabs = json.load(urllib.request.urlopen("http://127.0.0.1:9336/json")); break
        except Exception:
            time.sleep(0.25)
    ws = [t for t in tabs if t.get("type") == "page"][0]["webSocketDebuggerUrl"]
    u = urlparse(ws); s = socket.create_connection((u.hostname, u.port))
    key = base64.b64encode(os.urandom(16)).decode()
    s.send((f"GET {u.path} HTTP/1.1\r\nHost: {u.hostname}:{u.port}\r\nUpgrade: websocket\r\n"
            f"Connection: Upgrade\r\nSec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n").encode())
    buf = b""
    while b"\r\n\r\n" not in buf:
        buf += s.recv(4096)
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
        out, pending[0] = pending[0][:k], pending[0][k:]
        return out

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

    call("Page.enable"); call("Page.navigate", {"url": url}); time.sleep(2)
    for arg in sys.argv[4:]:
        if arg.startswith("wait:"):
            time.sleep(float(arg[5:]))
        elif arg.startswith("nav:"):
            call("Page.navigate", {"url": arg[4:]}); time.sleep(2)
        elif arg.startswith("net:"):
            off = arg[4:] == "offline"
            call("Network.enable")
            call("Network.emulateNetworkConditions", {"offline": off, "latency": 0, "downloadThroughput": -1, "uploadThroughput": -1})
            print("network", "off" if off else "on", flush=True)
        elif arg.startswith("js:"):
            r = call("Runtime.evaluate", {"expression": arg[3:], "awaitPromise": True, "returnByValue": True})
            print("js ->", r.get("result", {}).get("result", {}).get("value", r.get("result")), flush=True)
        elif arg.startswith("shot:"):
            r = call("Page.captureScreenshot", {"format": "png", "captureBeyondViewport": False})
            open(arg[5:], "wb").write(base64.b64decode(r["result"]["data"]))
            print("saved", arg[5:], flush=True)
finally:
    p.terminate()
