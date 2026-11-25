"""Command-line entry point for collection, briefs, and a minimal model probe."""
import argparse
import html
import http.client
import json
import re
import sys
import tempfile
from datetime import datetime
from importlib.resources import files
from pathlib import Path
from urllib.parse import quote, urlsplit

from .agent import Model, run_agent
from .web import IMAGE_TYPES, ZONE, Source, Web, public_url

SLOTS = {"daily": "日报", "morning": "早报", "noon": "午报", "evening": "晚报"}


def load_sources(path):
    config = path or files("tech_news").joinpath("sources.json")
    data = json.loads(config.read_text(encoding="utf-8-sig"))
    if not isinstance(data, list) or not 1 <= len(data) <= 12:
        raise ValueError("订阅配置需要包含 1 至 12 个媒体")
    sources = [Source(**entry) for entry in data]
    for source in sources:
        public_url(source.listing)
        re.compile(source.article_path)
    return sources


def escape(text):
    return re.sub(r"([\\#*_\[\]~|])", r"\\\1", html.escape(text, quote=False))


def link(url):
    return quote(url, safe=":/?&=%#@!+,;~-._")


def save_images(web, articles, folder, publish_limit=13, per_article=None):
    """Download candidate images across articles within the host budget.

    Each article keeps its candidates in discovery order; ``publish_limit``
    bounds successfully downloaded images across all articles because the host
    allows at most 16 ``artifacts.write`` calls per invocation and the partial
    checkpoint, the evidence JSON and the final brief each consume one (16-3).
    ``per_article`` further caps how many images a single article contributes
    during this pass (the brief pass uses 1; the video pass re-downloads the
    remaining candidates through the evidence's pending URL list). Articles
    are visited round-robin over their candidate lists so one image-heavy
    article cannot consume the whole budget before other articles get their
    first usable picture.
    """
    seen = {}
    per_article_count = {}
    downloaded = 0
    for article, image in round_robin_images(articles):
        if downloaded >= publish_limit:
            return
        if per_article is not None and per_article_count.get(article["id"], 0) >= per_article:
            continue
        url = image["url"]
        if url not in seen:
            try:
                _, mime, _, data = web.request(url, 4_000_000)
                suffix = IMAGE_TYPES.get(mime)
                if suffix is None:
                    raise ValueError("非受支持的图片类型")
                name = f"{article['id']}-{len(seen):03d}{suffix}"
                path = Path("images") / name
                (folder / path).parent.mkdir(exist_ok=True)
                (folder / path).write_bytes(data)
                seen[url] = path.as_posix()
            except (OSError, ValueError, http.client.HTTPException) as exc:
                reason = str(exc) if type(exc) is ValueError else type(exc).__name__
                web.warnings.append(f"{article['id']} 图片下载失败（{reason}）")
                seen[url] = None
        if seen[url]:
            image["file"] = seen[url]
            downloaded += 1
            per_article_count[article["id"]] = per_article_count.get(article["id"], 0) + 1


def round_robin_images(articles):
    """Yield (article, image) pairs, cycling one candidate per article."""
    queues = [(article, list(article["images"])) for article in articles]
    while any(queue for _, queue in queues):
        for article, queue in queues:
            if queue:
                yield article, queue.pop(0)


def render(report, articles):
    output = [f"# {escape(report['title'])}", ""]
    lookup = {a["id"]: a for a in articles}
    used = {}
    for item in report["items"]:
        output.extend([f"## {escape(item['title'])}", "", escape(item["text"]), ""])
        ids = list(dict.fromkeys(item["sources"]))
        output.extend(["来源 " + " · ".join(f"[{i}]({link(lookup[i]['url'])})" for i in ids), ""])
        used.update((i, lookup[i]) for i in ids)
        candidates = [image for i in ids for image in lookup[i]["images"]]
        image = next(
            (image for image in candidates if image.get("file")),
            candidates[0] if candidates else None,
        )
        if image:
            if image.get("file"):
                output.extend([f"![来源配图]({image['file']})", ""])
            output.extend([f"配图出处 [{escape(image['credit'])}]({link(image['url'])})", ""])
    output.extend(["## 原文", ""])
    for key, article in used.items():
        date = datetime.fromisoformat(article["published_at"]).astimezone(ZONE)
        output.append(f"- {key} · {date:%Y-%m-%d} · {escape(article['source'])} · "
                      f"[{escape(article['title'])}]({link(article['url'])})")
    return "\n".join(output) + "\n"


def collect(args, web):
    if args.url:
        urls = args.url
    else:
        # Round-robin by source so a single outlet cannot consume the fetch budget.
        by_source = {}
        for item in web.search(args.query):
            by_source.setdefault(item["source"], []).append(item["url"])
        urls = [group[index] for index in range(4) for group in by_source.values() if index < len(group)]
    for url in urls:
        if len(web.attempted) >= web.max_fetches:
            break
        try:
            web.fetch(url)
        except (OSError, ValueError, http.client.HTTPException) as exc:
            web.warnings.append(f"{urlsplit(url).hostname}: "
                                f"{str(exc) if type(exc) is ValueError else type(exc).__name__}")
    if not web.articles:
        raise ValueError("本次没有采集到时间窗口内的文章")


def execute(args):
    if args.command == "probe":
        if not Model().probe():
            raise ValueError("接口未按要求返回 web_search 工具调用")
        print("模型接口工具调用探测成功（1 次请求，最多 64 输出 token）")
        return
    now = datetime.now(ZONE)
    web = Web(load_sources(args.sources), args.max_fetches, args.days, now)
    folder = args.output / now.date().isoformat()
    name = f"{args.slot}-{args.mode}" if args.command == "generate" else f"collect-{now:%H%M%S%f}"
    target = folder / name
    folder.mkdir(parents=True, exist_ok=True)
    if target.exists():
        print(f"本期已有产物 {target}")
        return
    lock = folder / f".{name}.lock"
    try:
        lock.mkdir()
    except FileExistsError:
        raise ValueError(f"已有任务正在生成 {target.name}") from None
    try:
        if target.exists():
            print(f"本期已有产物 {target}")
            return
        report = None
        if args.command == "collect":
            collect(args, web)
        else:
            report = run_agent(Model(), web, args.request, args.mode, SLOTS[args.slot], args.model_calls)
        articles = list(web.articles.values())
        with tempfile.TemporaryDirectory(dir=folder) as temp:
            stage = Path(temp) / "result"
            stage.mkdir()
            if args.download_images:
                save_images(web, articles, stage)
            bundle = {"collected_at": now.isoformat(), "articles": articles, "warnings": web.warnings}
            (stage / "articles.json").write_text(json.dumps(bundle, ensure_ascii=False, indent=2) + "\n",
                                                  encoding="utf-8")
            if report:
                (stage / "brief.md").write_text(render(report, articles), encoding="utf-8")
            stage.rename(target)
        print(f"已保存 {len(articles)} 篇来源至 {target}")
    finally:
        lock.rmdir()
        for message in dict.fromkeys(web.warnings):
            print(message, file=sys.stderr)


def bounded(minimum, maximum):
    def parse(value):
        number = int(value)
        if not minimum <= number <= maximum:
            raise argparse.ArgumentTypeError(f"需要 {minimum} 至 {maximum} 之间的整数")
        return number
    return parse


def main():
    parser = argparse.ArgumentParser(prog="tech-news")
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("probe", help="单次低用量工具调用探测")
    for name in ("collect", "generate"):
        command = commands.add_parser(name)
        command.add_argument("--sources", type=Path, help="自定义订阅 JSON")
        command.add_argument("--output", type=Path, default=Path("output"))
        command.add_argument("--max-fetches", type=bounded(1, 12), default=6)
        command.add_argument("--days", type=bounded(1, 30), default=5)
        command.add_argument("--download-images", action="store_true")
        if name == "collect":
            command.add_argument("--query", default="AI 智能体 Agent 大模型")
            command.add_argument("--url", action="append", help="抓取指定的订阅文章，可重复")
        else:
            command.add_argument("--request", required=True, help="自然语言选题与写作要求")
            command.add_argument("--mode", choices=("brief", "rewrite", "merge"), default="brief")
            command.add_argument("--slot", choices=SLOTS, default="daily")
            command.add_argument("--model-calls", type=bounded(3, 6), default=4)
    args = parser.parse_args()
    try:
        execute(args)
    except (OSError, ValueError, TypeError, http.client.HTTPException, re.error) as exc:
        parser.exit(1, f"运行失败：{exc}\n")


if __name__ == "__main__":
    main()
