"""Subscription-scoped web search and article extraction."""
import http.client
import ipaddress
import json
import os
import re
import socket
from dataclasses import dataclass
from datetime import datetime
from urllib.error import HTTPError
from urllib.parse import quote, urlencode, urljoin, urlsplit, urlunsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener
from zoneinfo import ZoneInfo

from bs4 import BeautifulSoup

ZONE = ZoneInfo("Asia/Shanghai")
USER_AGENT = "TechNewsCrawler/0.1"
IMAGE_TYPES = {"image/jpeg": ".jpg", "image/png": ".png", "image/webp": ".webp",
               "image/gif": ".gif", "image/avif": ".avif"}
NETWORK_FETCH_ATTEMPTS = 3


def network_fetch_retryable(exc):
    if type(exc) is ValueError:
        return False
    message = str(exc)
    if "app_host_network_scope_denied" in message:
        return False
    if "cancelled" in message:
        return False
    if isinstance(exc, HTTPError):
        return exc.code >= 500
    return isinstance(exc, (OSError, http.client.HTTPException))


@dataclass(frozen=True)
class Source:
    name: str
    listing: str
    article_path: str = r"/.+"
    body: str = "article, main, [itemprop=articleBody]"
    date: str = "time"

    @property
    def host(self):
        return urlsplit(self.listing).hostname

    def matches(self, url):
        parts = urlsplit(url)
        return parts.hostname == self.host and bool(re.fullmatch(self.article_path, parts.path))


def public_url(value, base=""):
    parts = urlsplit(urljoin(base, value.strip()))
    if (parts.scheme != "https" or not parts.hostname or parts.username is not None
            or parts.port not in (None, 443) or "\\" in parts.netloc):
        raise ValueError("只支持公开 HTTPS URL")
    return urlunsplit(parts._replace(fragment=""))


def public_addresses(host):
    addresses = socket.getaddrinfo(host, 443, type=socket.SOCK_STREAM)
    ips = [ipaddress.ip_address(item[4][0]) for item in addresses]
    if not ips or any(not ip.is_global or ip.is_multicast or ip.is_reserved for ip in ips):
        raise ValueError("目标未解析到公开地址")
    return addresses


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def json_request(url, headers, payload=None):
    data = json.dumps(payload, ensure_ascii=False).encode() if payload is not None else None
    request = Request(url, data=data, headers=headers)
    with build_opener(ProxyHandler({}), NoRedirect()).open(request, timeout=25) as response:
        body = response.read(2_000_001)
        if len(body) > 2_000_000:
            raise ValueError("API 响应超出大小上限")
        return json.loads(body)


def connect_public(host, timeout):
    # Connect to the same address that was checked. TLS still verifies the URL hostname.
    for family, kind, proto, _, address in public_addresses(host):
        conn = socket.socket(family, kind, proto)
        try:
            conn.settimeout(timeout)
            conn.connect(address)
            return conn
        except OSError:
            conn.close()
    raise OSError("无法连接公开地址")


class PublicConnection(http.client.HTTPSConnection):
    def __init__(self, host):
        super().__init__(host, timeout=8)
        self._create_connection = lambda address, timeout, source: connect_public(address[0], timeout)


class Web:
    def __init__(self, sources, max_fetches, days, now):
        self.sources = sources
        self.max_fetches = max_fetches
        self.days = days
        self.now = now
        self.articles = {}
        self.attempted = set()
        self.listings = {}
        self.brave_key = os.getenv("BRAVE_SEARCH_API_KEY")
        self.warnings = []

    def request(self, url, limit, hosts=None):
        for _ in range(4):
            url = public_url(url)
            parts = urlsplit(url)
            if hosts is not None and parts.hostname not in hosts:
                raise ValueError("跳转超出订阅域名")
            path = quote(parts.path or "/", safe="/%:@!$&'()*+,;=-._~")
            if parts.query:
                path += "?" + quote(parts.query, safe="&=%+/:;?@,-._~")
            error = None
            redirected = None
            for _attempt in range(NETWORK_FETCH_ATTEMPTS):
                connection = PublicConnection(parts.hostname)
                try:
                    connection.request("GET", path, headers={
                        "User-Agent": USER_AGENT, "Accept-Language": "zh-CN,zh;q=0.9",
                    })
                    response = connection.getresponse()
                    if response.status in (301, 302, 303, 307, 308):
                        redirected = urljoin(url, response.getheader("Location", ""))
                        break
                    if response.status != 200:
                        raise HTTPError(url, response.status, response.reason, response.headers, None)
                    data = response.read(limit + 1)
                    if len(data) > limit:
                        raise ValueError("响应超出大小上限")
                    mime = response.headers.get_content_type()
                    return url, mime, response.headers.get_content_charset(), data
                except ValueError:
                    raise
                except (OSError, http.client.HTTPException) as exc:
                    if not network_fetch_retryable(exc):
                        raise
                    error = exc
                finally:
                    connection.close()
            else:
                raise error
            url = redirected
        raise ValueError("跳转次数超限")

    def listing(self, source):
        if source.host not in self.listings:
            url, _, charset, raw = self.request(source.listing, 2_000_000, {source.host})
            page = BeautifulSoup(raw, "html.parser", from_encoding=charset or "utf-8")
            self.listings[source.host] = [
                (link.get("href"), link.get_text(" ", strip=True))
                for link in page.select("a[href]")
            ]
        return self.listings[source.host]

    def search(self, query):
        """Search each subscription independently to retain coverage across sources."""
        results = []
        terms = re.findall(r"[a-z0-9-]+|[\u4e00-\u9fff]+", query.casefold())
        for source in self.sources:
            candidates = []
            if self.brave_key:
                # Brave's fixed windows stop at a month; a longer look-back is
                # stated as the exact date range so a 90-day plan does not widen to a year.
                since = (self.now - timedelta(days=self.days)).date().isoformat()
                until = self.now.date().isoformat()
                params = urlencode({"q": f"{query} site:{source.host}", "count": 8,
                                    "freshness": f"{since}to{until}"})
                try:
                    data = json_request(f"https://api.search.brave.com/res/v1/web/search?{params}",
                                        {"X-Subscription-Token": self.brave_key})
                    candidates = [(item["url"], item["title"])
                                  for item in data.get("web", {}).get("results", [])]
                except (OSError, ValueError, KeyError, http.client.HTTPException) as exc:
                    self.warnings.append(f"{source.name} 搜索失败 ({type(exc).__name__})")
            seen = set()
            matches = self.search_results(source, candidates, seen)
            if not matches:
                try:
                    links = self.listing(source)
                    candidates = sorted(links, key=lambda item: -sum(
                        term in item[1].casefold() for term in terms))
                    matches = self.search_results(source, candidates, seen)
                except (OSError, ValueError, http.client.HTTPException) as exc:
                    self.warnings.append(f"{source.name} 订阅页不可用 ({type(exc).__name__})")
            if not matches:
                self.warnings.append(f"{source.name} 暂无可抓取的搜索结果")
            results.extend(matches)
        return results

    @staticmethod
    def search_results(source, candidates, seen):
        matches = []
        for href, title in candidates:
            try:
                url = public_url(href, source.listing)
            except ValueError:
                continue
            if title and url not in seen and source.matches(url):
                matches.append({"url": url, "title": title[:180], "source": source.name})
                seen.add(url)
                if len(matches) == 4:
                    break
        return matches

    def fetch(self, url):
        url = public_url(url)
        source = next((source for source in self.sources if source.matches(url)), None)
        if source is None:
            raise ValueError("URL 不在订阅文章范围内")
        if url in self.articles:
            return self.articles[url]
        if url in self.attempted:
            raise ValueError("本次已经尝试过该 URL")
        if len(self.attempted) >= self.max_fetches:
            raise ValueError("抓取预算已用完")
        self.attempted.add(url)
        final, mime, charset, data = self.request(url, 2_000_000, {source.host})
        if mime not in {"text/html", "application/xhtml+xml"} or not source.matches(final):
            raise ValueError("目标不是订阅文章页面")
        article = extract(final, source, data, charset)
        if not article["published_at"]:
            raise ValueError("文章缺少可验证的发布时间")
        published = datetime.fromisoformat(article["published_at"])
        age = (self.now - published).total_seconds()
        if not 0 <= age <= self.days * 86400:
            raise ValueError("文章超出发布时间窗口")
        article["id"] = f"S{len(self.articles) + 1}"
        self.articles[url] = article
        return article


def extract(url, source, data, charset=None):
    page = BeautifulSoup(data, "html.parser", from_encoding=charset or "utf-8")

    def meta(*keys):
        for key in keys:
            node = page.find("meta", attrs={"property": key}) or page.find("meta", attrs={"name": key})
            if node and node.get("content"):
                return node["content"]
        return ""

    title_node = page.find("h1") or page.title
    title = meta("og:title") or (title_node.get_text(" ", strip=True) if title_node else "")
    body = page.select_one(source.body) or page.body or page
    date_node = page.select_one(source.date)
    raw_date = meta("article:published_time", "publishdate", "datePublished", "pubdate")
    if not raw_date and date_node:
        raw_date = date_node.get("datetime") or date_node.get_text(" ", strip=True)
    if not raw_date:
        match = re.search(r'"(?:datePublished|publishTime)"\s*:\s*"([^"]+)"', str(page))
        raw_date = match[1] if match else ""
    published = None
    match = re.search(r"\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?", raw_date)
    if match:
        try:
            published = datetime.fromisoformat(match[0].replace("Z", "+00:00"))
            if published.tzinfo is None:
                published = published.replace(tzinfo=ZONE)
        except ValueError:
            pass
    for node in body.select("script, style, nav, footer, aside, form, noscript"):
        node.decompose()
    paragraphs = [p.get_text(" ", strip=True) for p in body.select("p, h2, h3")]
    content = "\n\n".join(dict.fromkeys(p for p in paragraphs if p))
    if len(content) < 120:
        raise ValueError("正文不可用或页面需要浏览器渲染")
    images = {}
    for href in [meta("og:image", "twitter:image"), *[
        node.get("data-src") or node.get("data-original") or node.get("src", "")
        for node in body.select("img")
    ]]:
        if not href:
            continue
        try:
            image = public_url(href, url)
        except ValueError:
            continue
        if re.search(r"(?:^|[/_.-])(?:logo|qrcode|avatar)(?:[/_.-]|$)",
                     urlsplit(image).path, re.IGNORECASE):
            continue
        images[image] = {"url": image, "credit": source.name}
        if len(images) >= 10:
            break
    return {"url": url, "source": source.name, "title": title[:200], "text": content[:20_000],
            "published_at": published.isoformat() if published else None,
            "images": list(images.values())}
