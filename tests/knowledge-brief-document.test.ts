import { assert, describe, expect, it, vi } from 'vitest';
import {
  briefDocument,
  deliverBrief
} from '../packages/plugins/src/modules/knowledge-subscription/engine/host-adapter.mjs';

const artifact = (n: number) => `01a2118f-808f-713e-aafe-${String(n).padStart(12, '0')}`;
const cover = { url: 'https://example.org/a.jpg', credit: '量子位', artifact_id: artifact(7) };
const brief = () => ({
  report: {
    title: "2026-11-25 科技趣闻日报：AI纯代码手搓MV、视觉泰斗弃'养老'二次创业",
    items: [
      {
        title: '智谱发布 GLM-5.4',
        text: ' 智谱于 11 月 24 日发布……\n',
        sources: ['S2', 'S2', 'S9']
      },
      { title: '权龙二次创业', text: '研究三维视觉近 40 年。', sources: ['S1'] }
    ]
  },
  articles: [
    {
      id: 'S1',
      source: '量子位',
      title: '华人计算机视觉泰斗二次创业',
      url: 'https://example.org/1',
      published_at: '2026-11-25T14:49:27+08:00',
      images: [{ url: 'https://example.org/b.jpg' }]
    },
    {
      id: 'S2',
      source: '量子位',
      title: '智谱刚刚发了 GLM-5.4',
      url: 'https://example.org/2',
      published_at: '2026-11-24T17:21:55+08:00',
      images: [cover]
    }
  ],
  markdown: { id: artifact(1), mime: 'text/markdown' },
  evidence: { id: artifact(2), mime: 'application/json' },
  warnings: [],
  content: '# ……'
});

describe('briefDocument', () => {
  it('maps a dated report onto stories, their cited originals and the picture each one uses', () => {
    expect(briefDocument(brief())).toEqual({
      kind: 'brief',
      layout: 'paper',
      title: '科技趣闻日报',
      deck: "AI纯代码手搓MV、视觉泰斗弃'养老'二次创业",
      date: '2026-11-25',
      items: [
        {
          headline: '智谱发布 GLM-5.4',
          body: '智谱于 11 月 24 日发布……',
          sources: ['S2'],
          image: { artifactId: artifact(7), credit: '量子位' }
        },
        { headline: '权龙二次创业', body: '研究三维视觉近 40 年。', sources: ['S1'] }
      ],
      sources: [
        {
          id: 'S1',
          url: 'https://example.org/1',
          publisher: '量子位',
          title: '华人计算机视觉泰斗二次创业',
          publishedAt: '2026-11-25T14:49:27+08:00'
        },
        {
          id: 'S2',
          url: 'https://example.org/2',
          publisher: '量子位',
          title: '智谱刚刚发了 GLM-5.4',
          publishedAt: '2026-11-24T17:21:55+08:00'
        }
      ]
    });
  });
  it('keeps an undated title whole and drops originals whose address is not a public article', () => {
    const source = brief();
    source.report.title = '本期观测';
    source.articles[0]!.url = 'javascript:alert(1)';
    const document = briefDocument(source);
    assert.isDefined(document);
    expect(document.title).toBe('本期观测');
    expect(document.date).toBeUndefined();
    expect(document.sources.map((entry) => entry.id)).toEqual(['S2']);
    expect(document.items[1]?.sources).toEqual([]);
  });
  it('yields no document for a report it cannot carry whole', () => {
    expect(briefDocument({ report: { title: 't', items: [] }, articles: [] })).toBeUndefined();
    const untitled = brief();
    untitled.report.items[0]!.title = ' ';
    expect(briefDocument(untitled)).toBeUndefined();
    const oversized = brief();
    oversized.report.items[0]!.text = '长'.repeat(20001);
    expect(briefDocument(oversized)).toBeUndefined();
  });
  it('takes the layout the agent chose and otherwise reads it off the content', () => {
    // Two stories are too few for cards, and a layout the host does not draw is no choice.
    expect(briefDocument(brief())?.layout).toBe('paper');
    expect(briefDocument(brief(), 'cards')?.layout).toBe('cards');
    expect(briefDocument(brief(), 'magazine')?.layout).toBe('paper');
    const batch = brief();
    batch.report.items = Array.from({ length: 5 }, (_, index) => ({
      title: `快讯 ${index + 1}`,
      text: '一句话说清这件事的来龙去脉。',
      sources: ['S1']
    }));
    expect(briefDocument(batch)?.layout).toBe('cards');
    expect(briefDocument(batch, 'paper')?.layout).toBe('paper');
    // One long story among short ones still scans as cards.
    batch.report.items[4]!.text = '长'.repeat(600);
    expect(briefDocument(batch)?.layout).toBe('cards');
    // Once most stories are long it reads as a paper.
    batch.report.items[3]!.text = '长'.repeat(600);
    batch.report.items[2]!.text = '长'.repeat(600);
    expect(briefDocument(batch)?.layout).toBe('paper');
    batch.report.items = batch.report.items.slice(0, 3);
    expect(briefDocument(batch)?.layout).toBe('paper');
  });
});

describe('deliverBrief', () => {
  const plain = (withPictures = true) => ({
    artifactId: artifact(1),
    evidenceId: artifact(2),
    title: '知识订阅 · 图文简报',
    partial: false,
    ...(withPictures ? { attachments: [{ artifactId: artifact(7) }] } : {})
  });
  it('delivers the copy together with the document and its pictures', async () => {
    const host = { call: vi.fn(async () => ({ delivered: true })) };
    await deliverBrief(host, brief());
    expect(host.call).toHaveBeenCalledExactlyOnceWith('artifacts.deliver', {
      ...plain(),
      document: briefDocument(brief())
    });
  });
  it('carries the layout the agent chose into the delivered document', async () => {
    const host = { call: vi.fn(async () => ({ delivered: true })) };
    await deliverBrief(host, brief(), 'cards');
    expect(host.call).toHaveBeenCalledExactlyOnceWith('artifacts.deliver', {
      ...plain(),
      document: briefDocument(brief(), 'cards')
    });
  });
  it('delivers the copy and its pictures alone when the host refuses the presentation', async () => {
    const host = {
      call: vi
        .fn()
        .mockRejectedValueOnce(new Error('app_host_delivery_invalid'))
        .mockResolvedValueOnce({ delivered: true })
    };
    await deliverBrief(host, brief());
    expect(host.call.mock.calls).toEqual([
      ['artifacts.deliver', { ...plain(), document: briefDocument(brief()) }],
      ['artifacts.deliver', plain()]
    ]);
  });
  it('propagates every other failure and asks nothing of a report without a document', async () => {
    const refused = {
      call: vi.fn(async () => {
        throw new Error('app_host_delivery_scope_denied');
      })
    };
    await expect(deliverBrief(refused, brief())).rejects.toThrow('app_host_delivery_scope_denied');
    expect(refused.call).toHaveBeenCalledTimes(1);
    const bare = brief();
    bare.report.items = [];
    const host = { call: vi.fn(async () => ({ delivered: true })) };
    await deliverBrief(host, bare);
    expect(host.call).toHaveBeenCalledExactlyOnceWith('artifacts.deliver', plain(false));
  });
});
