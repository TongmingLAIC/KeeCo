import { fireEvent, render, screen, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { expect, it, onTestFinished, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import type { BriefHistoryPage } from '@keeco/contracts';
import { KnowledgeBriefHistory } from './KnowledgeBriefHistory';

const get = vi.hoisted(() => vi.fn<(path: string) => Promise<BriefHistoryPage>>());
vi.mock('@keeco/shared/api/client', () => ({ apiGet: get }));
vi.mock('@keeco/shared/auth', () => ({ useAuth: () => ({ user: null }) }));

it('compares the selected week with the previous week and links to each original delivery', async () => {
  vi.setSystemTime(new Date('2026-12-17T03:00:00Z'));
  onTestFinished(() => {
    vi.useRealTimers();
  });
  get.mockImplementation(async (path) => {
    const match = /[?&]day=(2026-12-(?:10|17))(?:&|$)/.exec(path);
    if (!match) return { issues: [], next: null };
    const day = match[1]!;
    return {
      issues: [
        {
          id: day,
          sessionId: 'brief-session',
          itemId: 'delivery:' + day,
          artifactId: 'brief-' + day,
          publishedAt: day + 'T03:00:00Z',
          title: '简报 ' + day,
          headlines: ['新闻 ' + day]
        }
      ],
      next: null
    };
  });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>
        <KnowledgeBriefHistory />
      </MemoryRouter>
    </QueryClientProvider>
  );
  fireEvent.change(screen.getByLabelText('截至日期（北京时间）'), {
    target: { value: '2026-12-17' }
  });
  const selected = within(screen.getByRole('region', { name: '所选七天' }));
  expect(await selected.findByText('新闻 2026-12-17')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '对比上一周' }));
  const previous = within(screen.getByRole('region', { name: '此前七天' }));
  expect(await previous.findByText('新闻 2026-12-10')).toBeTruthy();
  expect(previous.getByRole('link', { name: '打开原简报' }).getAttribute('href')).toBe(
    '/session/brief-session?highlightItem=delivery%3A2026-12-10'
  );
});
