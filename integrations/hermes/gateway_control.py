"""Task-scoped process cancellation inside the gateway's PID namespace."""
import hmac
import json
import os
import signal
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from bridge import Bridge


def start_control(token, host="0.0.0.0", port=3400):
    if len(token) < 32:
        raise ValueError("A dedicated gateway-control credential is required")

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_args):
            pass

        def do_GET(self):
            self.send_response(200 if self.path == "/health" else 404)
            self.end_headers()
            self.wfile.write(b'{"status":"ok"}')

        def do_POST(self):
            if self.path != "/v1/stop" or not hmac.compare_digest(self.headers.get("Authorization", ""), "Bearer " + token):
                self.send_error(403)
                return
            try:
                size = int(self.headers.get("Content-Length", "0"))
                if not 0 < size <= 10000:
                    raise ValueError()
                body = json.loads(self.rfile.read(size))
                task_id, pids = body["taskId"], body["pids"]
                if not isinstance(task_id, str) or not task_id or not isinstance(pids, list) or len(pids) > 100 or any(type(pid) is not int for pid in pids):
                    raise ValueError()
                for sig in (signal.SIGTERM, signal.SIGKILL):
                    for pid in pids:
                        if Bridge.group_alive(pid) and Bridge.owned_group(pid, task_id):
                            os.killpg(pid, sig)
                    deadline = time.monotonic() + 2
                    while any(pid > 0 and Bridge.group_alive(pid) for pid in pids) and time.monotonic() < deadline:
                        time.sleep(0.05)
                stopped = all(pid > 0 and not Bridge.pid_alive(pid) and not Bridge.group_alive(pid) for pid in pids)
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(json.dumps({"stopped": stopped}).encode())
            except (ValueError, KeyError, OSError):
                self.send_error(400)

    server = ThreadingHTTPServer((host, port), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server
