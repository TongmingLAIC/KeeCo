import { fireEvent, render, screen, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { expect, it, onTestFinished, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import { KnowledgeBriefHistory } from './KnowledgeBriefHistory';

const get = vi.hoisted(() =>
  vi.fn<(path: string, options: { query: { day: string; before?: string } }) => Promise<unknown>>()
);
vi.mock('@keeco/shared/api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@keeco/shared/api/client')>()),
  apiGet: get
}));
vi.mock('@keeco/shared/auth', () => ({ useAuth: () => ({ user: null }) }));

function mountHistory() {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>
        <KnowledgeBriefHistory />
      </MemoryRouter>
    </QueryClientProvider>
  );
}

it('compares the selected week with the previous week and links to each original delivery', async () => {
  vi.setSystemTime(new Date('2026-12-18T03:00:00Z'));
  onTestFinished(() => {
    vi.useRealTimers();
  });
  get.mockImplementation(async (path, { query: { day } }) => {
    expect(path).toBe('/api/v1/knowledge-subscription/history');
    if (day !== '2026-12-10' && day !== '2026-12-17') return { issues: [], next: null };
    return {
      issues: [
        {
          id: day,
          sessionId: '019a7000-0000-7000-8000-000000000001',
          itemId: 'delivery:' + day,
          artifactId: '019a7000-0000-7000-8000-000000000002',
          publishedAt: day + 'T03:00:00Z',
          title: '简报 ' + day,
          headlines: ['新闻 ' + day]
        }
      ],
      next: null
    };
  });
  mountHistory();
  fireEvent.change(screen.getByLabelText('截至日期（北京时间）'), {
    target: { value: '2026-12-17' }
  });
  const selected = within(screen.getByRole('region', { name: '所选七天' }));
  expect(await selected.findByText('新闻 2026-12-17')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '对比上一周' }));
  const previous = within(screen.getByRole('region', { name: '此前七天' }));
  expect(await previous.findByText('新闻 2026-12-10')).toBeTruthy();
  expect(previous.getByRole('link', { name: '下载 Markdown' }).hasAttribute('download')).toBe(true);
  expect(previous.getByRole('link', { name: '打开原简报' }).getAttribute('href')).toBe(
    '/session/019a7000-0000-7000-8000-000000000001?highlightItem=delivery%3A2026-12-10'
  );
  const forward = screen.getByRole('button', { name: '下一个七天' });
  fireEvent.click(screen.getByRole('button', { name: '上一个七天' }));
  expect(await selected.findByText('新闻 2026-12-10')).toBeTruthy();
  expect(await previous.findByText('这个日期范围内没有简报。')).toBeTruthy();
  fireEvent.click(forward);
  expect(await previous.findByText('新闻 2026-12-10')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '收起对照' }));
  expect(screen.queryByRole('region', { name: '此前七天' })).toBeNull();
  fireEvent.click(forward);
  expect(forward.hasAttribute('disabled')).toBe(true);
  expect(await selected.findByText('这个日期范围内没有简报。')).toBeTruthy();
});

it('shows a retryable history error if the endpoint returns an unexpected payload', async () => {
  get.mockResolvedValueOnce([]).mockResolvedValue({ issues: [], next: null });
  mountHistory();
  expect((await screen.findByRole('alert')).textContent).toContain('简报历史读取失败。');
  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  expect(await screen.findByText('这个日期范围内没有简报。')).toBeTruthy();
});

it('never asks for one plan when mounted without a plan, and mounts exactly once', async () => {
  // The plugin settings page has no plan selected: it always shows every
  // plan's briefs, so no request may carry a plan filter.
  get.mockClear();
  get.mockResolvedValue({ issues: [], next: null });
  mountHistory();
  await screen.findAllByText('这个日期范围内没有简报。');
  expect(get).toHaveBeenCalled();
  for (const call of get.mock.calls) {
    const query = call[1].query as Record<string, unknown>;
    expect(query).not.toHaveProperty('planId');
  }
  expect(screen.getAllByRole('region', { name: '简报历史' })).toHaveLength(1);
});

it('asks for the selected plan only, and only when one is given', async () => {
  get.mockClear();
  get.mockResolvedValue({ issues: [], next: null });
  const planId = '019a7000-0000-7000-8000-0000000000aa';
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>
        <KnowledgeBriefHistory planId={planId} />
      </MemoryRouter>
    </QueryClientProvider>
  );
  await screen.findAllByText('这个日期范围内没有简报。');
  expect(get).toHaveBeenCalled();
  for (const call of get.mock.calls) {
    expect((call[1].query as Record<string, unknown>).planId).toBe(planId);
  }
  expect(screen.getAllByRole('region', { name: '简报历史' })).toHaveLength(1);
});
