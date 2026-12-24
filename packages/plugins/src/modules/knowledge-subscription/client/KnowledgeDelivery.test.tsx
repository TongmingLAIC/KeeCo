import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { expect, it, vi } from 'vitest';
import { KnowledgeDelivery } from './KnowledgeDelivery';
import { currentBrief, planPublication } from './deliveredBrief';

const read = vi.hoisted(() => vi.fn());
vi.mock('@keeco/shared/api/client', async (original) => ({ ...(await original()), apiGet: read }));
vi.mock('./KnowledgeSubscriptionPlans', () => ({
  useKnowledgePlans: () => ({
    data: { plans: [{ id: 'mine', name: '我的订阅' }] }
  })
}));

const delivery = {
  sessionId: 'original',
  installationId: 'install',
  artifactId: 'brief',
  time: '2026-12-17T08:30:00+08:00',
  archived: false
};
const item = (id: string, partial = false) => ({
  sessionId: delivery.sessionId,
  payload: {
    lastEventType: 'plugin.delivery',
    pluginDelivery: {
      operation: 'knowledge.brief',
      packageKey: 'knowledge-subscription',
      installationId: 'install',
      mediaType: 'text/markdown',
      artifactId: id,
      partial
    }
  }
});
function Location() {
  const l = useLocation();
  return <output>{JSON.stringify({ path: l.pathname, state: l.state })}</output>;
}
function show(planId?: string, archived = false, artifactId = delivery.artifactId) {
  return render(
    <MemoryRouter initialEntries={['/session/original']}>
      <KnowledgeDelivery
        delivery={{ ...delivery, planId, archived, artifactId }}
        document={{
          kind: 'brief',
          title: '本期',
          items: [{ headline: '标题', body: '正文', sources: [] }],
          sources: []
        }}
        controls={null}
        citations="原文入口"
        downloads="下载"
      >
        正文
      </KnowledgeDelivery>
      <Location />
    </MemoryRouter>
  );
}
it('keeps a local illustration across reopens and varies it for another issue with the same title', () => {
  function cover(artifactId: string, archived = false) {
    const view = show('mine', archived, artifactId);
    const image = view.container.querySelector('header img')!;
    expect(image.getAttribute('alt')).toBe('');
    const src = image.getAttribute('src');
    view.unmount();
    return src;
  }
  const first = cover('first');
  expect(first).toMatch(/^data:image\/svg\+xml/);
  expect(cover('first', true)).toBe(first);
  expect(cover('next')).not.toBe(first);
});

it('opens the matching plan from its name with the original delivery', () => {
  show('mine');
  const plan = screen.getByRole('link', { name: '我的订阅' });
  expect(plan.getAttribute('href')).toContain('knowledgePlan=mine');
  fireEvent.click(plan);
  expect(JSON.parse(screen.getByRole('status').textContent!).state.knowledgeBrief).toEqual({
    sessionId: delivery.sessionId,
    planId: 'mine',
    artifactId: delivery.artifactId
  });
});
it('never substitutes a different plan or a newer edition', async () => {
  show('removed');
  expect(screen.queryByRole('link')).toBeNull();
  read.mockResolvedValueOnce({ items: [item('brief'), item('newer')] });
  expect(await currentBrief(delivery)).toBe(false);
});
it('keeps archived briefs readable and rejects a delivery from another installation', async () => {
  read.mockResolvedValueOnce({ items: [item('brief')] });
  expect(await currentBrief({ ...delivery, installationId: 'other' })).toBe(false);
  show(undefined, true);
  expect(screen.queryByText('制作视频')).toBeNull();
  expect(screen.getByText('正文')).toBeTruthy();
});

it('counts the brief stories in the masthead, matching the publication layout', () => {
  render(
    <MemoryRouter initialEntries={['/session/original']}>
      <KnowledgeDelivery
        delivery={delivery}
        document={{
          kind: 'brief',
          title: '本期',
          items: [
            { headline: '一', body: '甲', sources: [] },
            { headline: '二', body: '乙', sources: [] }
          ],
          sources: [
            { id: 'a', url: 'https://example.org/a' },
            { id: 'b', url: 'https://example.org/b' }
          ]
        }}
        controls={null}
        citations="原文入口"
        downloads="下载"
      >
        正文
      </KnowledgeDelivery>
    </MemoryRouter>
  );
  // DeliveryDocument's publication masthead shows "N 条 · N 个来源"; the brief
  // masthead must keep the story count too, not only the source count.
  const name = window.document.querySelector('.brief-edition')!;
  expect(name.textContent).toContain('2 条');
  expect(name.textContent).toContain('2 篇原文');
});

it('checks older pages only within the same visibility revision', async () => {
  const first = { items: [], before: 50, hasMore: true, policyRevision: 2 };
  read
    .mockResolvedValueOnce(first)
    .mockResolvedValueOnce({ items: [item('brief')], policyRevision: 2 });
  expect(await currentBrief(delivery)).toBe(true);
  read
    .mockResolvedValueOnce(first)
    .mockResolvedValueOnce({ items: [item('brief')], policyRevision: 3 });
  expect(await currentBrief(delivery)).toBe(false);
});

it('shows the original plan publication only for a matching, valid, complete delivery', async () => {
  const original = item('brief');
  const document = {
    kind: 'brief',
    title: '本周精选',
    items: [{ headline: '新文章', body: '摘要', sources: ['a'] }],
    sources: [{ id: 'a', url: 'https://example.org/article' }]
  };
  const record = {
    ...original,
    payload: {
      ...original.payload,
      document,
      pluginDelivery: { ...original.payload.pluginDelivery, subscriptionPlanId: 'mine' }
    }
  };
  read.mockResolvedValue({ items: [record, item('unfinished', true)] });
  expect(await planPublication(delivery.sessionId, 'mine', 'brief')).toMatchObject({
    document,
    artifactId: 'brief'
  });
  expect(await planPublication(delivery.sessionId, 'other')).toBeNull();
  expect(await planPublication(delivery.sessionId, 'mine', 'outdated')).toBeNull();
  document.sources[0]!.url = 'javascript:alert(1)';
  expect(await planPublication(delivery.sessionId, 'mine')).toBeNull();
  read.mockReset();
});
