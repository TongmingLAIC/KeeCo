"""Protocol/adapter tests only. No real models, speech or encoder are simulated as acceptance."""
import json
import tempfile
import unittest
from datetime import datetime
from pathlib import Path
from unittest.mock import patch

from knowledge_subscription.adapter import (
    Artifact, Brief, CapabilityUnavailable, FetchResult, HostWeb,
    discovery_query, generate_brief, generate_video, group_similar_articles, relevant_articles,
    retain_downloaded_images, upstream_renderer,
)
from knowledge_subscription.source_worker import Column
from tech_news.web import Source, ZONE

NOW = datetime(2026, 11, 11, 8, tzinfo=ZONE)
URL = "https://example.org/articles/1"
SOURCE = Source("示例", "https://example.org/", r"/articles/\d+")
PAGE = ('<meta property="article:published_time" content="2026-11-11T07:00:00+08:00">'
        '<h1>智能体工具</h1><article><p>' + '有来源的正文。' * 40 + '</p></article>').encode()
WORK_ID = "019a7000-0000-7000-8000-000000000001"
LAUNCH = (
    "星海团队发布新一代推理芯片支持图模型训练。"
    "工程师在发布会上介绍多卡互连方案，数据中心可以按业务负载调整带宽。"
    "公开基准测试使用统一功耗约束，并给出不同批量下的详细吞吐量。"
    "首批开发套件将于下月发货，合作伙伴需要升级驱动和编译工具。"
    "发布资料还列出了开发板的接口规格、内存配置及不同工作模式的温度上限。"
)
FOLLOW_UP = (
    "星海推理芯片开始接受第三方安全审计。"
    "独立实验室发现固件更新会导致旧版本缓存策略失效，项目方正在准备补丁。"
    "相关研究人员分析云环境中的租户隔离机制，并公布了修复后的复现步骤。"
    "监管机构建议部署单位更新维护流程和告警策略。"
)

class ContractHost:
    """Deterministic test authority with in-memory artifacts, not a host implementation."""
    def __init__(self):
        self.denied = set()
        self.calls = []
        self.model_options = []
        self.artifacts = {}
        self.answers = [
            {"content": json.dumps({"title": "简报", "items": [
                {"title": "工具更新", "text": "有出处的简报。", "sources": ["S1"]},
            ]})},
        ]

    def require(self, *capabilities):
        if self.denied.intersection(capabilities):
            raise CapabilityUnavailable("宿主能力不可用或已撤销")

    def fetch_public(self, url, **policy):
        self.calls.append(("fetch", policy))
        self.assert_policy(policy)
        body = PAGE if url == URL else b'<a href="/articles/1">Agent</a>'
        return FetchResult(url, "text/html", "utf-8", body)

    def assert_policy(self, policy):
        assert policy["hosts"] == {"example.org"}

    def chat(self, messages, max_tokens, **options):
        self.calls.append(("model", max_tokens))
        self.model_options.append(options)
        return self.answers.pop(0)

    def put_artifact(self, name, mime, data):
        reference = Artifact(f"019a7000-0000-7000-8000-{len(self.artifacts) + 1:012d}", mime)
        self.artifacts[reference.id] = data
        return reference

    def read_artifact(self, artifact, *, limit):
        return self.artifacts[artifact.id]

    def synthesize(self, text):
        self.calls.append(("speech", text))
        return self.put_artifact("audio.mp3", "audio/mpeg", b"protocol-audio")

    def align_subtitles(self, audio, text):
        self.calls.append(("align", audio.id))
        return self.put_artifact("subtitles.srt", "application/x-subrip",
                                 b"1\n00:00:00,000 --> 00:00:01,000\nfixture\n")


class AdapterTests(unittest.TestCase):
    def test_minhash_merges_reprints_but_preserves_follow_up_with_similar_title(self):
        first = {"title": "星海发布新一代推理芯片", "text": LAUNCH, "source": "甲"}
        reprint = {
            "title": "星海推出新一代推理芯片",
            "text": "据会议报道，" + LAUNCH.replace("首批开发套件", "第一批开发套件"),
            "source": "乙",
        }
        follow_up = {"title": first["title"], "text": FOLLOW_UP, "source": "丙"}
        self.assertEqual(group_similar_articles([first, reprint, follow_up]),
                         [[first, reprint], [follow_up]])
        self.assertEqual(group_similar_articles([first, dict(first)]), [[first], [first]])

    def test_reprints_share_one_summary_and_keep_both_real_citations(self):
        alternate = Source("转载站", "https://other.example.net/", r"/articles/\d+")
        alternate_url = "https://other.example.net/articles/1"
        missing_image = "https://example.org/story.png"
        available_image = "https://other.example.net/story.png"

        def fetch(url, **policy):
            if url == missing_image:
                raise OSError("image unavailable")
            if url == available_image:
                return FetchResult(url, "image/png", None, b"protocol-image")
            published = '<meta property="article:published_time" content="2026-11-11T07:00:00+08:00">'
            if url in {URL, alternate_url}:
                image = missing_image if url == URL else available_image
                body = (published + "<h1>星海推理芯片</h1><article><p>" + LAUNCH
                        + f'</p><img src="{image}"></article>')
            else:
                body = '<a href="/articles/1">星海推理芯片</a>'
            return FetchResult(url, "text/html", "utf-8", body.encode())

        for answer in ('{"title":"简报","items":[{"title":"芯片","text":"正文","sources":["S1"]}]}',
                       "unusable model output"):
            with self.subTest(answer=answer):
                host = ContractHost()
                host.fetch_public = fetch
                seen = []

                def chat(messages, *args):
                    seen.extend(json.loads(messages[-1]["content"])["articles"])
                    return {"content": answer}

                host.chat = chat
                result = generate_brief(host, [SOURCE, alternate], "生成简报", now=NOW)
                self.assertEqual([item["id"] for item in seen], ["S1"])
                self.assertTrue(seen[0]["image_available"])
                pictures = [image for article in result.articles for image in article["images"]]
                self.assertEqual([image["credit"] for image in pictures], ["转载站"])
                self.assertEqual(len(result.report["items"]), 1)
                self.assertEqual(result.report["items"][0]["sources"], ["S1", "S2"])
                self.assertIn(URL, result.content)
                self.assertIn(alternate_url, result.content)

    def test_discovery_query_ranks_with_short_chinese_topic_terms(self):
        query = discovery_query("整理最近三天医疗大模型的重要进展，生成图文简报")
        self.assertIn("医疗", query.split())
        self.assertIn("大模型", query.split())
        self.assertNotIn("生成", query.split())

    def test_explicit_topic_excludes_weakly_related_collected_articles(self):
        articles = [
            {"title": "医疗健康大模型发布"},
            {"title": "数据复合增长推动算力存储经济性"},
            {"title": "AI 公司资本市场动态"},
        ]
        selected = relevant_articles(articles, "AI芯片、算力基础设施和数据中心")
        self.assertEqual(selected, [articles[1]])

    def test_failed_images_are_not_rendered_as_empty_credit_blocks(self):
        articles = [{"images": [
            {"url": "https://cdn.example/blocked.png", "credit": "blocked"},
            {"url": "https://cdn.example/ok.png", "credit": "ok", "file": "S1.png"},
        ]}]
        retain_downloaded_images(articles)
        self.assertEqual(articles[0]["images"], [{
            "url": "https://cdn.example/ok.png", "credit": "ok", "file": "S1.png",
        }])

    def test_custom_source_accepts_only_terminal_slash_redirect_equivalence(self):
        source = Column("OpenAI", "https://openai.com/news.xml")
        source.articles["https://openai.com/index/example"] = "Example"
        self.assertTrue(source.matches("https://openai.com/index/example/"))
        self.assertFalse(source.matches("https://openai.com/index/example//"))
        self.assertFalse(source.matches("https://openai.com/index/example?view=full"))
        self.assertFalse(source.matches("https://blog.google/index/example/"))

    def test_search_results_are_interleaved_across_sources(self):
        host = ContractHost()
        grouped = [
            {"url": "https://a.example/1", "title": "A1", "source": "A"},
            {"url": "https://a.example/2", "title": "A2", "source": "A"},
            {"url": "https://b.example/1", "title": "B1", "source": "B"},
            {"url": "https://b.example/2", "title": "B2", "source": "B"},
        ]
        with patch("tech_news.web.Web.search", return_value=grouped):
            results = HostWeb(host, [], 3, 3, NOW).search("智能体")
        self.assertEqual([item["title"] for item in results], ["A1", "B1", "A2", "B2"])

    def test_text_checkpoint_survives_final_publication_failure(self):
        host = ContractHost()
        stages = []
        host.progress = lambda stage, message: stages.append(stage)
        original = host.put_artifact

        def fail_evidence(name, mime, data):
            if name == "evidence.json":
                raise OSError("artifact service unavailable")
            return original(name, mime, data)

        host.put_artifact = fail_evidence
        with self.assertRaises(OSError):
            generate_brief(host, [SOURCE], '简报', now=NOW)
        self.assertEqual(len(host.artifacts), 1)
        checkpoint = next(iter(host.artifacts.values())).decode()
        self.assertIn('部分结果', checkpoint)
        self.assertIn(URL, checkpoint)
        self.assertIn('deliver', stages)

    def test_text_checkpoint_survives_interrupted_image_processing(self):
        host = ContractHost()
        host.progress = lambda *args: None
        with patch("knowledge_subscription.adapter.save_images", side_effect=TimeoutError):
            with self.assertRaises(TimeoutError):
                generate_brief(host, [SOURCE], "简报", now=NOW)
        self.assertEqual(len(host.artifacts), 1)
        checkpoint = next(iter(host.artifacts.values())).decode()
        self.assertIn(URL, checkpoint)
        self.assertIn("有来源的正文", checkpoint)
        self.assertNotIn("![", checkpoint)

    def test_original_search_fetch_and_citations_use_only_host_ports(self):
        host = ContractHost()
        with patch("tech_news.agent.json_request", side_effect=AssertionError("direct model")), \
             patch("tech_news.web.json_request", side_effect=AssertionError("direct search")), \
             patch("tech_news.web.PublicConnection", side_effect=AssertionError("direct fetch")), \
             patch.dict("os.environ", {"BRAVE_SEARCH_API_KEY": "fixture-must-not-be-used"}):
            result = generate_brief(host, [SOURCE], "生成简报", now=NOW)
        evidence = json.loads(host.artifacts[result.evidence.id])
        self.assertEqual(evidence["report"]["items"][0]["sources"], ["S1"])
        self.assertEqual(evidence["articles"][0]["url"], URL)
        self.assertIn(URL, host.artifacts[result.markdown.id].decode())
        self.assertEqual([kind for kind, _ in host.calls],
                         ["fetch", "fetch", "model"])

    def test_summary_model_never_receives_crawl_tools(self):
        host = ContractHost()
        generate_brief(host, [SOURCE], "生成简报", now=NOW)
        self.assertEqual(host.model_options, [{}])

    def test_missing_host_capability_fails_before_any_effect(self):
        host = ContractHost()
        host.denied.add("model.chat")
        with self.assertRaises(CapabilityUnavailable):
            generate_brief(host, [SOURCE], "简报", now=NOW)
        self.assertEqual(host.calls, [])
        self.assertEqual(host.artifacts, {})

    def test_look_back_window_spans_one_to_ninety_days(self):
        # A plan may look back a quarter; the window is checked before any
        # effect, so a wider one is refused without a single host call.
        host = ContractHost()
        generate_brief(host, [SOURCE], "简报", now=NOW, days=90)
        self.assertGreater(len(host.calls), 0)
        for days in (0, 91):
            host = ContractHost()
            with self.assertRaises(ValueError):
                generate_brief(host, [SOURCE], "简报", now=NOW, days=days)
            self.assertEqual(host.calls, [])

    def test_model_revocation_is_checked_after_crawl_before_summary(self):
        host = ContractHost()
        original = host.fetch_public

        def revoke(url, **kwargs):
            result = original(url, **kwargs)
            if url == URL:
                host.denied.add("model.chat")
            return result

        host.fetch_public = revoke
        with self.assertRaises(CapabilityUnavailable):
            generate_brief(host, [SOURCE], "简报", now=NOW)
        self.assertEqual(sum(kind == "model" for kind, _ in host.calls), 0)
        self.assertEqual(host.artifacts, {})

    def test_invalid_model_citations_fall_back_to_cited_extracts(self):
        host = ContractHost()
        host.answers[-1]["content"] = host.answers[-1]["content"].replace("S1", "S99")
        brief = generate_brief(host, [SOURCE], "简报", now=NOW)
        self.assertEqual(brief.report["items"][0]["sources"], ["S1"])
        self.assertTrue(any("确定性摘录" in warning for warning in brief.warnings))
        self.assertIn(URL, brief.content)
        self.assertNotIn("抓取说明", brief.content)
        evidence = json.loads(host.artifacts[brief.evidence.id])
        self.assertTrue(any("确定性摘录" in warning for warning in evidence["warnings"]))

    def test_out_of_scope_host_response_is_rejected(self):
        host = ContractHost()
        host.fetch_public = lambda *a, **k: FetchResult(
            "https://other.example.org/", "text/html", "utf-8", PAGE)
        with self.assertRaisesRegex(ValueError, "超出订阅域名"):
            HostWeb(host, [SOURCE], 1, 3, NOW).fetch(URL)

    def test_video_uses_host_media_and_preserves_evidence(self):
        host = ContractHost()
        brief = generate_brief(host, [SOURCE], "简报", now=NOW)
        image = host.put_artifact("image.png", "image/png", b"protocol-image")
        invocations = []

        def renderer(**arguments):
            invocations.append(arguments)
            self.assertEqual(Path(arguments["prepared_media"]["audio_path"]).read_bytes(),
                             b"protocol-audio")
            self.assertEqual(arguments["prepared_media"]["title"], "简报")
            self.assertNotIn("username", arguments)
            return {"video_bytes": b"protocol-video"}

        with tempfile.TemporaryDirectory() as directory:
            video = generate_video(host, brief, [image], work_id=WORK_ID,
                                   workspace=Path(directory), renderer=renderer)
        self.assertEqual(video.evidence, brief.evidence)
        self.assertEqual(host.artifacts[video.media.id], b"protocol-video")
        self.assertEqual(len(invocations), 1)

    def test_unavailable_speech_does_not_fallback_to_video_provider(self):
        host = ContractHost()
        brief = generate_brief(host, [SOURCE], "简报", now=NOW)
        image = host.put_artifact("image.png", "image/png", b"fixture")
        host.denied.add("speech.synthesize")
        with tempfile.TemporaryDirectory() as directory, self.assertRaises(CapabilityUnavailable):
            generate_video(host, brief, [image], work_id=WORK_ID,
                           workspace=Path(directory), renderer=lambda **k: self.fail("fallback"))
        self.assertFalse(any(kind == "speech" for kind, _ in host.calls))

    def test_renderer_failure_is_not_retried(self):
        host = ContractHost()
        brief = generate_brief(host, [SOURCE], "简报", now=NOW)
        image = host.put_artifact("image.png", "image/png", b"fixture")
        calls = []

        def renderer(**arguments):
            calls.append(arguments)
            raise RuntimeError("worker disconnected; effect unknown")

        with tempfile.TemporaryDirectory() as directory, self.assertRaisesRegex(RuntimeError, "unknown"):
            generate_video(host, brief, [image], work_id=WORK_ID,
                           workspace=Path(directory), renderer=renderer)
        self.assertEqual(len(calls), 1)

    def test_kernel_cannot_return_an_external_output_path(self):
        with tempfile.TemporaryDirectory() as directory:
            render_video = upstream_renderer(lambda **k: {"filename": "../outside.mp4"},
                                             Path(directory))
            with self.assertRaisesRegex(ValueError, "无效的成片文件名"):
                render_video()


if __name__ == "__main__":
    unittest.main()
