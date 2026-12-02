#!/usr/bin/env python3
"""
Local HTTP server for the GTA 5 Web3D streaming map viewer.
Serves:
  /             -> viewer/
  /output/...   -> output/... (with automatic fallback to config/ for editable plain-text configs)
"""

import argparse
import http.server
import mimetypes
import os
import socketserver
from urllib.parse import unquote

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
VIEWER_DIR = os.path.join(BASE_DIR, "viewer")
OUTPUT_DIR = os.path.join(BASE_DIR, "output")
CONFIG_DIR = os.path.join(BASE_DIR, "config")

mimetypes.add_type("model/gltf-binary", ".glb")
mimetypes.add_type("model/gltf+json", ".gltf")
mimetypes.add_type("image/webp", ".webp")
mimetypes.add_type("application/javascript", ".js")
mimetypes.add_type("application/wasm", ".wasm")


def _safe_join(root, rel):
    rel_clean = unquote(rel).replace("\\", "/").lstrip("/")
    full = os.path.abspath(os.path.join(root, rel_clean))
    root_abs = os.path.abspath(root)
    if full != root_abs and not full.startswith(root_abs + os.sep):
        return os.path.join(root_abs, "__forbidden__")
    return full


class DualRootHandler(http.server.SimpleHTTPRequestHandler):
    def translate_path(self, path):
        clean_path = path.split("?", 1)[0].split("#", 1)[0]
        if clean_path.startswith("/output/"):
            rel = clean_path[len("/output/"):].lstrip("/")
            candidate = _safe_join(OUTPUT_DIR, rel)
            if not os.path.exists(candidate) and rel.startswith("config/"):
                fallback = _safe_join(CONFIG_DIR, rel[len("config/"):])
                if os.path.isfile(fallback):
                    return fallback
            return candidate
        rel = clean_path.lstrip("/")
        if not rel:
            rel = "index.html"
        return _safe_join(VIEWER_DIR, rel)

    def end_headers(self):
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Cache-Control", "no-cache")
        super().end_headers()

    def log_message(self, format, *args):
        # Suppress noisy 200/304 logs for cleaner terminal output
        if len(args) >= 2 and str(args[1]) not in ("200", "304"):
            super().log_message(format, *args)


class ReusableTCPServer(socketserver.ThreadingMixIn, socketserver.TCPServer):
    allow_reuse_address = True
    daemon_threads = True


def main():
    parser = argparse.ArgumentParser(description="GTA 5 Web3D Map Viewer Local Server")
    parser.add_argument("--host", default="127.0.0.1", help="Bind address (default: 127.0.0.1; use 0.0.0.0 for LAN)")
    parser.add_argument("--port", type=int, default=8085, help="HTTP port (default: 8085)")
    args = parser.parse_args()

    print(f"[GTA5 Web3D Server] Serving viewer at http://{args.host}:{args.port}/")
    print(f"  viewer -> {VIEWER_DIR}")
    print(f"  output -> {OUTPUT_DIR}")
    print(f"  config -> {CONFIG_DIR} (template fallback)")
    with ReusableTCPServer((args.host, args.port), DualRootHandler) as httpd:
        try:
            httpd.serve_forever()
        except KeyboardInterrupt:
            print("\n[GTA5 Web3D Server] Stopped.")


if __name__ == "__main__":
    main()
