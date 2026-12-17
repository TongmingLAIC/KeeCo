"""Run the pinned upstream HTTP server on an OS-assigned loopback port owned by this child."""
import json
import os
import sys
import threading
from pathlib import Path

config = json.loads(sys.stdin.readline())
root = Path.cwd()
os.environ.update({
    "LINKEE_DATA_ROOT": str(root / "memory"),
    "SKILL_EVOLUTION_DATA_DIR": str(root / "evolution"),
    "LINKEE_MCP_TOKEN": config["token"],
    "ANONYMIZED_TELEMETRY": "False",
})

from linkeemem.http_server import Handler, LinKeeHTTPServer
from linkeemem.http_transport import HttpTransport
from linkeemem.server import build_app
from library_views import LibraryBrowserServer

class HostedTransport(HttpTransport):
    def handle(self, method, path, headers, body):
        response = super().handle(method, path, headers, body)
        # The upstream HTTP handler writes the final byte length. The ASGI SDK can
        # also supply Content-Length, which strict HTTP clients reject in duplicate.
        response.headers = {k: v for k, v in response.headers.items() if k.lower() != "content-length"}
        return response


with LinKeeHTTPServer(("127.0.0.1", 0), Handler) as server:
    server.transport = HostedTransport(LibraryBrowserServer(build_app()), config["token"], set())

    def parent_closed():
        sys.stdin.buffer.read()
        server.shutdown()

    threading.Thread(target=parent_closed, daemon=True).start()
    print(json.dumps({"port": server.server_port}), flush=True)
    server.serve_forever()
