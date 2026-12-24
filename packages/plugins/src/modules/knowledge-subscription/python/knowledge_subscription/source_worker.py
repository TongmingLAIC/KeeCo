"""User-approved website columns and feeds. All reads use the same host network policy as briefs."""
import json
import socket
import sys
from dataclasses import asdict, dataclass, field
from datetime import datetime
from email.utils import parsedate_to_datetime
from http.client import HTTPException
from pathlib import Path
from urllib.parse import urlsplit
from xml.etree import ElementTree

from bs4 import BeautifulSoup
from tech_news import web as upstream
from tech_news.cli import load_sources
from . import adapter
from .worker import Host, emit


@dataclass(frozen=True)
class Column(upstream.Source):
    articles: dict = field(default_factory=dict, compare=False)
    published: dict = field(default_factory=dict, compare=False)

    def matches(self, url):
        key = article_key(url)
        return any(key == article_key(candidate) for candidate in self.articles)


def article_key(url):
    """Compare only safe, same-resource URL variants discovered in a column.

    A terminal slash is routinely added by 301/308 canonical redirects. Keep
    the host and query exact so this does not broaden a subscription's network
    scope or treat genuinely different article URLs as equivalent.
    """
    parts = urlsplit(upstream.public_url(url))
    return parts.hostname, parts.path.removesuffix('/'), parts.query


def entry_date(entry):
    # Channel build times and Atom updates can refer to edits of old stories.
    rss = entry.findtext('{*}pubDate')
    atom = entry.findtext('{*}published')
    try:
        if rss:
            date = parsedate_to_datetime(rss.strip())
        elif atom:
            date = datetime.fromisoformat(atom.strip().replace('Z', '+00:00'))
        else:
            return None
        return date.isoformat() if date.tzinfo else None
    except (OverflowError, ValueError, TypeError):
        return None


def feed_links(raw):
    class FeedTree(ElementTree.TreeBuilder):
        def doctype(self, name, pubid, system):
            raise ValueError("不支持含文档类型声明的订阅文件")
    root = ElementTree.fromstring(raw, parser=ElementTree.XMLParser(target=FeedTree()))
    if root.tag.rsplit('}', 1)[-1] not in ('rss', 'RDF', 'feed'):
        raise ValueError("需要 RSS 或 Atom 订阅地址")
    for entry in root.iter():
        if entry.tag.rsplit('}', 1)[-1] not in ('item', 'entry'):
            continue
        title = entry.findtext('{*}title') or ''
        for link in entry.findall('{*}link'):
            if link.get('rel', 'alternate') == 'alternate':
                yield link.get('href') or link.text or '', title, entry_date(entry)
                break


def column_links(web, source):
    final, mime, charset, raw = web.request(source.listing, 2_000_000, {source.host})
    if 'xml' in mime and 'xhtml' not in mime or raw.lstrip().startswith((b'<?xml', b'<rss', b'<feed')):
        try:
            links = list(feed_links(raw))
        except ElementTree.ParseError as error:
            raise ValueError("无法读取订阅内容") from error
    elif mime in ('text/html', 'application/xhtml+xml'):
        page = BeautifulSoup(raw, 'html.parser', from_encoding=charset or 'utf-8')
        for node in page.select('nav, footer, aside, form, script, style'):
            node.decompose()
        priority = page.select('article a[href], h1 a[href], h2 a[href], h3 a[href]')
        links = ((a['href'], a.get_text(' ', strip=True) or a.get('aria-label', ''), None)
                 for a in [*priority, *page.select('a[href]')])
    else:
        raise ValueError("需要公开的网页栏目、RSS 或 Atom 订阅地址")
    for href, title, published in links:
        try:
            url = upstream.public_url(href, final)
        except ValueError:
            continue
        title = ' '.join(title.split())
        if (title and urlsplit(url).hostname == source.host and url not in (source.listing, final)
                and urlsplit(url).path not in ('', '/')):
            source.articles.setdefault(url, title[:180])
            if published:
                source.published.setdefault(article_key(url), published)
        if len(source.articles) >= 60:
            break
    return list(source.articles.items())


class ColumnWeb(adapter.HostWeb):
    def listing(self, source):
        if isinstance(source, Column):
            if source.listing not in self.listings:
                self.listings[source.listing] = column_links(self, source)
            return self.listings[source.listing]
        return super().listing(source)

    def fetch(self, url):
        host = urlsplit(upstream.public_url(url)).hostname
        for source in self.sources:
            if isinstance(source, Column) and source.host == host and source.listing not in self.listings:
                try:
                    self.listing(source)
                except (ValueError, OSError, HTTPException):
                    self.warnings.append(f"{source.name} 订阅页不可用")
        return super().fetch(url)


def main():
    initial = json.loads(sys.stdin.readline(100000))
    host = Host()
    upstream.PublicConnection = host.connection
    extract = upstream.extract

    def extract_column(url, source, data, charset=None):
        article = extract(url, source, data, charset)
        if isinstance(source, Column) and not article['published_at']:
            article['published_at'] = source.published.get(article_key(url))
        return article

    # Preview and collection run in separate disposable workers. Use the same
    # entry-specific fallback before the upstream collector enforces its date window.
    upstream.extract = extract_column

    def denied(*args, **kwargs):
        raise OSError("worker_direct_network_denied")
    socket.socket = denied
    if 'preview' in initial:
        source = Column('', initial['preview'])
        articles = []
        image_hosts = set()
        try:
            candidates = column_links(host.web, source)
        except (OSError, HTTPException, ValueError):
            emit({'result': {'articles': [], 'reason': 'listing'}})
            return
        for url, _ in candidates[:5]:
            try:
                final, mime, charset, body = host.web.request(url, 2_000_000, {source.host})
                if mime not in ('text/html', 'application/xhtml+xml'):
                    continue
                article = upstream.extract(final, source, body, charset)
                if article['published_at'] and article['title']:
                    articles.append({'url': url, 'title': article['title'][:180]})
                    for image in article['images']:
                        image_host = urlsplit(image['url']).hostname
                        if image_host and image_host != source.host and len(image_host) <= 253:
                            image_hosts.add(image_host)
                if len(articles) == 3:
                    break
            except (ValueError, OSError, HTTPException):
                continue
        emit({'result': {'articles': articles, 'imageHosts': sorted(image_hosts)}})
        return
    args = initial['arguments']
    custom = [Column(row['name'], row['listing']) for row in args['customSources']]
    available = load_sources(Path(initial['sourcesPath']) if initial.get('sourcesPath') else None) + custom
    by_name = {s.name: s for s in available}
    sources = [by_name[name] for name in args['sources']]
    # This disposable process uses the column-aware discovery adapter for this brief only.
    adapter.HostWeb = ColumnWeb
    brief = adapter.generate_brief(host, sources, args['request'], now=datetime.now(upstream.ZONE),
                                   days=args.get('days', 5), max_fetches=max(5, len(sources)))
    emit({'result': asdict(brief)})


if __name__ == '__main__':
    try:
        main()
    except Exception as exc:
        emit({'error': type(exc).__name__})
        sys.exit(1)
