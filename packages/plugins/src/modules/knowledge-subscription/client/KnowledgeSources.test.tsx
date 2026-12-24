import { fireEvent, render, screen, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { expect, it, vi } from 'vitest';
import type { SubscriptionPlan } from '@keeco/contracts';
import { KnowledgeSources } from './KnowledgeSources';

const request = vi.hoisted(() => vi.fn());
vi.mock('@keeco/shared/api/client', async (original) => ({
  ...(await original()),
  apiCommand: request
}));

function mount(initial: string[]) {
  const saveSources = vi.fn().mockResolvedValue(true);
  const plan: SubscriptionPlan = {
    id: 'p',
    name: '每周简报',
    version: 1,
    sources: initial,
    orientation: 'follow',
    days: 7,
    focus: ''
  };
  render(
    <QueryClientProvider client={new QueryClient()}>
      <KnowledgeSources
        plan={plan}
        directory={{
          plans: [plan],
          sources: ['示例'],
          videoAvailable: false,
          builtinSources: [{ name: '示例', hostname: 'example.org' }]
        }}
        saveSources={saveSources}
        saving={false}
        error=""
        close={vi.fn()}
        manage={vi.fn()}
      />
    </QueryClientProvider>
  );

  return saveSources;
}
it('removes obsolete choices before saving and requires one valid source', () => {
  const save = mount(['已移除']);
  const done = screen.getByRole('button', { name: '完成' });
  expect((done as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(screen.getByText('已移除'));
  expect((done as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(screen.getByText('example.org'));
  fireEvent.click(done);
  expect(save).toHaveBeenCalledWith(['示例']);
});
it('invalidates previews on URL change and requires explicit host approval', async () => {
  const listing = 'https://news.example.org/feed';
  request.mockResolvedValueOnce({
    listing,
    articles: [1, 2, 3].map((i) => ({
      title: '近期文章 ' + i,
      url: 'https://news.example.org/post/' + i
    })),
    imageHosts: ['cdn.example.org']
  });
  mount(['示例']);
  const input = screen.getByLabelText('添加公开网址');
  fireEvent.change(input, { target: { value: listing } });
  fireEvent.click(screen.getByRole('button', { name: '预览' }));
  const list = await screen.findByRole('list', { name: '可采集的文章' });
  const links = within(list).getAllByRole('link');
  expect(links.map((link) => [link.textContent, link.getAttribute('href')])).toEqual(
    [1, 2, 3].map((i) => ['近期文章 ' + i, 'https://news.example.org/post/' + i])
  );
  expect((screen.getByLabelText('cdn.example.org') as HTMLInputElement).checked).toBe(false);
  fireEvent.change(input, { target: { value: listing + '/rss' } });
  expect(list.isConnected).toBe(false);
  expect(screen.queryByText('添加来源')).toBeNull();
  expect(request).toHaveBeenCalledTimes(1);
});
