import base64
import unittest
from unittest.mock import patch
from urllib.error import HTTPError
from knowledge_subscription.worker import Host


class WorkerBoundaryTests(unittest.TestCase):
    def host(self, responses):
        host = Host()
        calls = []
        def call(operation, arguments):
            self.assertEqual(operation, "network.request")
            calls.append(arguments["url"])
            status, body, location = responses[arguments["url"]]
            return {"url": arguments["url"], "status": status, "contentType": "text/html; charset=utf-8",
                    "body": base64.b64encode(body).decode(), "location": location}
        host.call = call
        return host, calls

    def test_original_redirect_rechecks_scope_before_next_socket(self):
        host, calls = self.host({
            "https://example.org/a": (302, b"", "https://elsewhere.org/a")
        })
        with patch("tech_news.web.PublicConnection", host.connection):
            with self.assertRaises(ValueError):
                host.fetch_public("https://example.org/a", limit=200, hosts={"example.org"})
        self.assertEqual(calls, ["https://example.org/a"])

    def test_original_size_limit_and_http_status_are_preserved(self):
        host, _ = self.host({"https://example.org/a": (200, b"123456", None)})
        with patch("tech_news.web.PublicConnection", host.connection):
            with self.assertRaisesRegex(ValueError, "大小"):
                host.fetch_public("https://example.org/a", limit=5, hosts={"example.org"})
        host, _ = self.host({"https://example.org/a": (404, b"", None)})
        with patch("tech_news.web.PublicConnection", host.connection):
            with self.assertRaises(HTTPError):
                host.fetch_public("https://example.org/a", limit=200, hosts={"example.org"})
