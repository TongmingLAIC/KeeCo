"""Private stdio worker. All effects are synchronous calls to the host parent."""
import base64
import json
import sys
from dataclasses import asdict
from datetime import datetime
from email.message import Message
from pathlib import Path
from urllib.parse import urlsplit

from tech_news import web as upstream
from tech_news.cli import load_sources
from .adapter import Artifact, CapabilityUnavailable, FetchResult, generate_brief


def emit(value):
    print(json.dumps(value, ensure_ascii=False), flush=True)


class Host:
    def __init__(self):
        self.sequence = 0
        self.web = upstream.Web([], 12, 30, datetime.now(upstream.ZONE))

    def call(self, operation, arguments):
        self.sequence += 1
        emit({"id": self.sequence, "operation": operation, "arguments": arguments})
        line = sys.stdin.readline(8_000_001)
        if not line or len(line) > 8_000_000:
            raise OSError("宿主连接中断")
        response = json.loads(line)
        if response.get("id") != self.sequence or "error" in response:
            raise OSError("宿主能力调用失败：" + str(response.get("error", "invalid_response")))
        return response["value"]

    def require(self, *capabilities):
        supported = self.call("capabilities", {})
        aliases = {"network.public-fetch": "network.request", "artifacts.write": "artifacts.write"}
        if any(aliases.get(c, c) not in supported for c in capabilities):
            raise CapabilityUnavailable("所需能力尚未由宿主提供")

    def fetch_public(self, url, *, limit, hosts, robots):
        # Keep upstream robots, 4-hop redirect and scope logic unchanged.
        self.limit = limit
        result = self.web.request(url, limit, hosts, check_robots=robots)
        return FetchResult(*result)

    def chat(self, messages, max_tokens, **options):
        return self.call("model.chat", {"messages": messages, "max_tokens": max_tokens, **options})

    def progress(self, stage, message):
        self.call("progress.report", {"stage": stage, "message": message})

    def put_artifact(self, name, mime, data):
        return Artifact(**self.call("artifacts.write", {
            "name": name, "mime": mime, "body": base64.b64encode(data).decode()
        }))

    def connection(self, hostname):
        host = self
        class Connection:
            def request(self, method, path, headers):
                if method != "GET":
                    raise ValueError("只支持 GET")
                self.url = f"https://{hostname}{path}"
            def getresponse(self):
                # robots recursion may change the current limit; the upper bound
                # is host enforced and the original Web.request checks its own limit.
                raw = host.call("network.request", {"url": self.url, "limit": 4_000_000})
                class Response:
                    status = raw["status"]
                    reason = "host response"
                    headers = Message()
                    headers["Content-Type"] = raw["contentType"]
                    if raw.get("location"):
                        headers["Location"] = raw["location"]
                    def getheader(self, key, default=None):
                        return self.headers.get(key, default)
                    def read(self, limit):
                        return base64.b64decode(raw["body"], validate=True)[:limit]
                return Response()
            def close(self):
                pass
        return Connection()


def main():
    initial = json.loads(sys.stdin.readline(100000))
    host = Host()
    upstream.PublicConnection = host.connection
    # Prevent accidental direct I/O by future upstream code. This worker is
    # trusted pinned code, not a sandbox for arbitrary downloaded plugins.
    import socket
    def denied(*args, **kwargs):
        raise OSError("worker_direct_network_denied")
    socket.socket = denied
    sources = load_sources(Path(initial["sourcesPath"]) if initial.get("sourcesPath") else None)
    args = initial["arguments"]
    selected = args.get("sources") or initial.get("defaultSources")
    if selected:
        sources = [s for s in sources if s.name in selected]
    brief = generate_brief(host, sources, args["request"], now=datetime.now(upstream.ZONE),
                           days=args.get("days", 3), max_fetches=5)
    emit({"result": asdict(brief)})


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        # Do not print upstream responses, credentials or arbitrary HTML to stderr.
        emit({"error": type(exc).__name__ + ": " + (str(exc) if isinstance(exc, (ValueError, OSError, CapabilityUnavailable)) else "生成失败")})
        sys.exit(1)
