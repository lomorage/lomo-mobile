"""Test-only proxy for the disk health card (Settings > Disk Health).

The bundled e2e lomod has no GET /system/diskhealth (405), so the card stays hidden: that
is the "old server" case. To see the card, run lomod on 8775 instead of 8765 and this
proxy on 8765: it forwards every request to lomod and answers /system/diskhealth with one
healthy and one "needs attention" disk. The phone keeps using 10.0.2.2:8765.
"""
import http.client, json
from http.server import ThreadingHTTPServer, BaseHTTPRequestHandler
UP = ("127.0.0.1", 8775)
SAMPLE = {"disks": [
  {"name": "WD Elements", "mountpoint": "D:\\", "status": "good", "reasons": ["healthy"], "powerOnYears": 2.1,
   "freeMB": 1500000, "totalMB": 3800000, "temperatureC": 38, "details": {"model": "WDC WD40EDAZ", "reallocated": 0}},
  {"name": "Old Seagate", "mountpoint": "E:\\", "status": "warning", "reasons": ["old_disk", "space_low"], "powerOnYears": 7.7,
   "freeMB": 40000, "totalMB": 1000000, "temperatureC": 51, "details": {"model": "ST1000DM003", "reallocated": 0}}]}
class H(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    def _go(self):
        if self.command == "GET" and self.path.split("?")[0] == "/system/diskhealth":
            b = json.dumps(SAMPLE).encode()
            self.send_response(200); self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(b))); self.end_headers(); self.wfile.write(b); return
        n = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(n) if n else None
        c = http.client.HTTPConnection(*UP, timeout=300)
        hdrs = {k: v for k, v in self.headers.items() if k.lower() not in ("host", "connection")}
        c.request(self.command, self.path, body=body, headers=hdrs)
        r = c.getresponse(); data = r.read()
        self.send_response(r.status)
        for k, v in r.getheaders():
            if k.lower() not in ("transfer-encoding", "connection", "content-length"): self.send_header(k, v)
        if self.command == "HEAD":
            self.send_header("Content-Length", r.getheader("Content-Length") or "0"); self.end_headers(); return
        self.send_header("Content-Length", str(len(data))); self.end_headers(); self.wfile.write(data)
    do_GET = do_POST = do_PUT = do_DELETE = do_HEAD = do_PATCH = do_OPTIONS = _go
    def log_message(self, *a): pass
# Loopback only: 10.0.2.2 on the emulator is the host loopback.
ThreadingHTTPServer(("127.0.0.1", 8765), H).serve_forever()
