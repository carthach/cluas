#!/usr/bin/env python3
"""Tiny static server + caching proxy for the Luas forecast API.

The RPA forecast endpoint doesn't send CORS headers, so the browser can't call
it directly. This serves the app and proxies two endpoints:

  /api/list              -> all stops with coordinates (cached 24h)
  /api/forecast?stop=XXX -> live forecast for one stop (cached 10s)
  /api/config            -> {"mapsKey": $GOOGLE_MAPS_API_KEY}

Usage:  GOOGLE_MAPS_API_KEY=... python3 server.py [port]
"""
import http.server
import json
import os
import re
import sys
import threading
import time
import urllib.parse
import urllib.request

BASE = "https://luasforecasts.rpa.ie/xml/get.ashx"
ROOT = os.path.dirname(os.path.abspath(__file__))
_cache = {}
_lock = threading.Lock()


def fetch_cached(params, ttl):
    key = urllib.parse.urlencode(sorted(params.items()))
    now = time.time()
    with _lock:
        hit = _cache.get(key)
        if hit and now - hit[0] < ttl:
            return hit[1]
    req = urllib.request.Request(BASE + "?" + key, headers={"User-Agent": "luas-sonification/1.0"})
    with urllib.request.urlopen(req, timeout=10) as r:
        body = r.read()
    with _lock:
        _cache[key] = (now, body)
    return body


class Handler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *a, **kw):
        super().__init__(*a, directory=ROOT, **kw)

    def log_message(self, fmt, *args):
        if not self.path.startswith("/api/forecast"):
            super().log_message(fmt, *args)

    def send_body(self, body, ctype, status=200):
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        u = urllib.parse.urlparse(self.path)
        q = urllib.parse.parse_qs(u.query)
        try:
            if u.path == "/api/list":
                body = fetch_cached({"action": "list", "encrypt": "false"}, 86400)
                return self.send_body(body, "text/xml; charset=utf-8")
            if u.path == "/api/forecast":
                stop = (q.get("stop") or [""])[0].upper()
                if not re.fullmatch(r"[A-Z]{2,4}", stop):
                    return self.send_body(b"bad stop", "text/plain", 400)
                body = fetch_cached({"action": "forecast", "stop": stop, "encrypt": "false"}, 10)
                return self.send_body(body, "text/xml; charset=utf-8")
            if u.path == "/api/config":
                cfg = {"mapsKey": os.environ.get("GOOGLE_MAPS_API_KEY", "")}
                return self.send_body(json.dumps(cfg).encode(), "application/json")
        except Exception as e:  # upstream hiccup: let the client retry later
            return self.send_body(str(e).encode(), "text/plain", 502)
        return super().do_GET()


if __name__ == "__main__":
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8000
    srv = http.server.ThreadingHTTPServer(("127.0.0.1", port), Handler)
    print(f"Luas sonification → http://localhost:{port}")
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass
