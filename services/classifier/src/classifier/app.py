"""`GET /health` and `GET /status`.

`/health` matches `packages/service-core/src/health.ts`: 200 means the
process is up; it does not check the database, Ozone, or the media CDN.
"""

from __future__ import annotations

import json
import os
import time
from collections.abc import Callable
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

SERVICE_NAME = "classifier"


def health_report(started_at: float) -> dict[str, Any]:
    return {
        "status": "ok",
        "service": SERVICE_NAME,
        "version": os.environ.get("SERVICE_VERSION", "0.0.0"),
        "uptimeSeconds": int(time.time() - started_at),
    }


def create_server(
    host: str, port: int, status: Callable[[], dict[str, Any]]
) -> ThreadingHTTPServer:
    started_at = time.time()

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            if self.path == "/health":
                self._json(200, health_report(started_at))
            elif self.path == "/status":
                try:
                    self._json(200, status())
                except Exception as error:
                    self._json(503, {"error": str(error)})
            else:
                self._json(404, {"error": "NotFound"})

        def _json(self, code: int, body: dict[str, Any]) -> None:
            payload = json.dumps(body).encode()
            self.send_response(code)
            self.send_header("content-type", "application/json; charset=utf-8")
            self.send_header("content-length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

        def log_message(self, format: str, *args: Any) -> None:
            # Health probes every 10 s would drown the structured log.
            pass

    return ThreadingHTTPServer((host, port), Handler)
