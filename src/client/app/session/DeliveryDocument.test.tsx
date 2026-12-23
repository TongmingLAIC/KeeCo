import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { renderWithQueryClient } from '../../shared/test/renderWithQueryClient';
import type { PluginDeliveryDocument } from '@keeco/contracts';
import { DeliveryDocument, deliveryPublication } from './DeliveryDocument';

vi.mock('@keeco/shared/auth', () => ({
  useAuth: () => ({ user: { kind: 'local-owner', ownerId: 'owner' } })
}));

const id = (n: number) => `01900000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const brief = (): PluginDeliveryDocument => ({
  kind: 'brief',
  layout: 'paper',
  title: '科技趣闻日报',
  deck: 'AI 纯代码手搓 MV、视觉泰斗二次创业',
  date: '2026-11-25',
  items: [
    { headline: '智谱发布 GLM-5.4', body: '第一段。\n\n第二段。', sources: ['S2'] },
    { headline: '权龙二次创业', body: '研究三维视觉近 40 年。', sources: ['S1', 'S1'] }
  ],
  sources: [
    {
      id: 'S1',
      publisher: '量子位',
      title: '华人计算机视觉泰斗二次创业',
      url: 'https://example.org/a',
      publishedAt: '2026-11-25T14:49:27+08:00'
    },
    {
      id: 'S2',
      publisher: '量子位',
      title: '智谱刚刚发了 GLM-5.4',
      url: 'https://example.org/b',
      publishedAt: '2026-11-24T17:21:55+08:00'
    }
  ]
});
const media = () => ({
  artifactId: id(1),
  evidenceId: id(2),
  mediaType: 'text/markdown',
  fileName: 'brief.md',
  name: '知识订阅'
});
beforeEach(() => localStorage.clear());
afterEach(cleanup);

it('lays a brief out as a paper: masthead, numbered stories and the originals each cites', () => {
  const { container } = render(
    <DeliveryDocument document={brief()} title="知识订阅 · 图文简报" media={media()} />
  );
  const publication = container.querySelector<HTMLElement>('section.sess-pub')!;
  expect(publication.getAttribute('data-layout')).toBe('paper');
  expect(screen.getByText('知识订阅').className).toBe('sess-pub-brand');
  expect(screen.getByText('2026-11-25 · 2 条 · 2 个来源').className).toBe('sess-pub-meta');
  expect(screen.getByRole('heading', { level: 3, name: '科技趣闻日报' })).toBeTruthy();
  expect(screen.getByText('AI 纯代码手搓 MV、视觉泰斗二次创业').className).toBe('sess-pub-deck');
  const stories = publication.querySelectorAll('li.sess-pub-item');
  expect(stories).toHaveLength(2);
  expect(stories[0]!.querySelector('.sess-pub-number')!.textContent).toBe('01');
  expect(stories[0]!.querySelectorAll('.sess-pub-body p')).toHaveLength(2);
  expect(stories[0]!.querySelector('.sess-pub-body p')!.textContent).toBe('第一段。');
  const citation = screen.getByRole('link', {
    name: /S2\s*量子位 · 2026-11-24\s*智谱刚刚发了 GLM-5\.4/
  });
  expect(citation.getAttribute('href')).toBe('https://example.org/b');
  expect(citation.getAttribute('target')).toBe('_blank');
  // A source cited twice is one citation.
  expect(stories[1]!.querySelectorAll('.sess-pub-citation')).toHaveLength(1);
  const copy = screen.getByRole('link', { name: '下载简报' });
  expect(copy.getAttribute('download')).toBe('brief.md');
  expect(screen.getByRole('link', { name: '来源证据' }).getAttribute('href')).toContain(id(2));
});

it('switches to cards, remembers the choice over the next document, and folds long stories', () => {
  const document = brief();
  document.items[0]!.body = '长'.repeat(200);
  const view = render(<DeliveryDocument document={document} title="简报" media={media()} />);
  fireEvent.click(screen.getByRole('button', { name: '卡片版式' }));
  const publication = view.container.querySelector<HTMLElement>('section.sess-pub')!;
  expect(publication.getAttribute('data-layout')).toBe('cards');
  expect(localStorage.getItem('tlaic.app.deliveryLayout')).toBe('cards');
  expect(publication.querySelector('.sess-pub-number')!.textContent).toBe('01/02');
  const bodies = publication.querySelectorAll<HTMLElement>('.sess-pub-body');
  expect(bodies[0]!.hasAttribute('data-folded')).toBe(true);
  expect(bodies[1]!.hasAttribute('data-folded')).toBe(false);
  fireEvent.click(screen.getByRole('button', { name: '展开全文' }));
  expect(publication.querySelector('.sess-pub-body')!.hasAttribute('data-folded')).toBe(false);
  expect(screen.getByRole('button', { name: '收起' }).getAttribute('aria-expanded')).toBe('true');
  view.unmount();
  // The remembered layout outlives the document that suggested another one.
  const next = render(<DeliveryDocument document={brief()} title="简报" />);
  expect(next.container.querySelector('section.sess-pub')!.getAttribute('data-layout')).toBe(
    'cards'
  );
});

it('opens a single subscription story in place and keeps its original and downloads available', async () => {
  const document = brief();
  document.title = '科技趣闻简报｜本周新进展';
  const body = '这一段报道保留了每个句子。'.repeat(30);
  document.items = [{ ...document.items[0]!, body, image: { artifactId: id(7) } }];
  const { container } = renderWithQueryClient(
    <DeliveryDocument
      document={document}
      title="图文简报"
      media={{
        ...media(),
        packageKey: 'knowledge-subscription',
        operation: 'knowledge.brief',
        installationId: id(4),
        partial: false
      }}
      localDelivery={{ sessionId: id(3), archived: false }}
    />
  );
  expect(screen.getAllByRole('heading')).toHaveLength(1);
  expect(screen.getByRole('heading', { name: document.title }).textContent).toBe('本周新进展');
  expect(screen.getByText('科技趣闻简报')).toBeTruthy();
  expect(container.querySelector('header img.sess-pub-photo')?.getAttribute('src')).toContain(
    id(7)
  );
  expect(container.querySelector('.sess-pub-item img')).toBeNull();
  const expand = screen.getByRole('button', { name: '展开全文' });
  expect(expand.getAttribute('aria-expanded')).toBe('false');
  fireEvent.click(expand);
  expect(screen.getByRole('button', { name: '收起' }).getAttribute('aria-expanded')).toBe('true');
  expect(screen.getByRole('link', { name: /量子位.*智谱发布/ }).getAttribute('href')).toBe(
    'https://example.org/b'
  );
  expect(container.querySelectorAll('.sess-pub-body p').length).toBeGreaterThan(1);
  expect(container.querySelector('.sess-pub-body')!.textContent).toBe(body);
  fireEvent.click(screen.getByRole('button', { name: '更多操作' }));
  expect((await screen.findByRole('link', { name: '下载简报' })).getAttribute('download')).toBe(
    'brief.md'
  );
  expect(screen.getByRole('link', { name: '来源证据' }).getAttribute('href')).toContain(id(2));
  expect(screen.getByRole('link', { name: /华人计算机视觉/ })).toBeTruthy();
  expect(screen.queryByText('制作视频')).toBeNull();
  expect(screen.queryByRole('button', { name: '卡片版式' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '收起' }));
  expect(expand.getAttribute('aria-expanded')).toBe('false');
});

it('uses the first available photo once as the cover and keeps the others with their stories', async () => {
  const document = brief();
  document.items[0]!.image = { artifactId: id(7), credit: '量子位' };
  document.items[1]!.image = { artifactId: id(8) };
  const { container } = renderWithQueryClient(
    <DeliveryDocument
      document={document}
      title="图文简报"
      media={{
        ...media(),
        packageKey: 'knowledge-subscription',
        operation: 'knowledge.brief',
        installationId: id(4),
        partial: false
      }}
      localDelivery={{ sessionId: id(3), archived: false }}
    />
  );
  const cover = () => container.querySelector<HTMLImageElement>('header img.sess-pub-photo')!;
  expect(cover().src).toContain(id(7));
  expect(container.querySelectorAll('.sess-pub-item img')).toHaveLength(1);
  expect(container.querySelector('.sess-pub-item:last-child img')?.getAttribute('src')).toContain(
    id(8)
  );
  expect(screen.queryByRole('button', { name: /查看原图/ })).toBeNull();
  expect(screen.queryByText(/配图：/)).toBeNull();
  expect(
    screen.getAllByRole('link', { name: '量子位' }).map((a) => a.getAttribute('href'))
  ).toEqual(['https://example.org/b', 'https://example.org/a']);
  fireEvent.click(screen.getByRole('button', { name: '更多操作' }));
  fireEvent.click(await screen.findByRole('button', { name: '卡片版式' }));
  expect(container.querySelector('section.sess-pub')!.getAttribute('data-layout')).toBe('cards');
  fireEvent.error(cover());
  expect(cover().src).toContain(id(8));
  expect(container.querySelector('.sess-pub-item img')).toBeNull();
  fireEvent.error(cover());
  expect(container.querySelector('header img.brief-print')).toBeTruthy();
});

it('shows only what the document has', () => {
  const single = {
    kind: 'brief',
    title: '只有一条',
    items: [{ headline: '标题', body: '正文', image: { artifactId: id(3), credit: '量子位' } }],
    sources: []
  };
  const { container } = render(
    <DeliveryDocument document={deliveryPublication(single)!} title="单条" />
  );
  expect(container.querySelector('.sess-pub-number')).toBeNull();
  expect(container.querySelector('.sess-pub-meta')).toBeNull();
  expect(container.querySelector('.sess-pub-citations')).toBeNull();
  expect(container.querySelector('.sess-pub-footer')).toBeNull();
  expect(container.querySelector('.sess-pub-deck')).toBeNull();
  expect(container.querySelector('figure.sess-photo')).toBeTruthy();
});

it('accepts only a document the host can lay out', () => {
  const single = { kind: 'brief', title: '只有一条', items: [{ headline: '标题', body: '正文' }] };
  expect(deliveryPublication(single)?.items[0]?.sources).toEqual([]);
  expect(deliveryPublication({ ...single, kind: 'sheet' })).toBeNull();
  expect(
    deliveryPublication({ ...single, items: [{ headline: '标题', body: '正文', sources: ['S9'] }] })
  ).toBeNull();
  // A layout the host does not draw yet is kept; the reader falls back to its own.
  expect(deliveryPublication({ ...single, layout: 'timeline' })?.layout).toBe('timeline');
  expect(deliveryPublication({ ...single, layout: '' })).toBeNull();
  expect(deliveryPublication({ ...single, title: ' ' })).toBeNull();
  expect(deliveryPublication('# 简报')).toBeNull();
  expect(deliveryPublication(undefined)).toBeNull();
});
