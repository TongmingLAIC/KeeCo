import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { expect, it, vi } from 'vitest';
import { LinkeeBrief, readIssue } from './LinkeeBrief';

const directory = { sources: ['技术新闻'], plans: [], videoAvailable: false };
const article = {
  title: '技术文档',
  description: '查看浏览器支持范围。',
  source: '技术新闻',
  url: 'https://news.example.org/browser'
};
const issue = {
  number: 1,
  title: '浏览器任务',
  topic: '前端工具',
  publishedAt: '2026-12-17T00:00:00Z',
  summary: '本期聚焦浏览器支持范围。',
  articles: [article, { ...article, source: '其他来源', url: 'https://example.org/other' }],
  production: [
    { agent: '采编助手', completedAt: '2026-12-16T23:40:00Z', description: '核对技术文档。' }
  ]
};
function show(linkeeBrief?: unknown) {
  const create = vi.fn();
  render(
    <MemoryRouter initialEntries={['/market/plugins?knowledgeView=linkee&knowledgePlan=chosen']}>
      <LinkeeBrief
        directory={{ ...directory, linkeeBrief }}
        create={create}
        busy={false}
        refresh={vi.fn()}
      />
    </MemoryRouter>
  );
  return create;
}
it('keeps a missing feed separate from a subscription, and offers a personal plan', async () => {
  const create = show();
  expect(screen.getByText('暂无可读期次')).toBeTruthy();
  expect(screen.getByRole('link', { name: '打开个人方案' }).getAttribute('href')).toContain(
    'knowledgeView=plans&knowledgePlan=chosen'
  );
  fireEvent.click(screen.getByRole('button', { name: '订阅到会话' }));
  expect(create).not.toHaveBeenCalled();
  const dialog = within(await screen.findByRole('dialog'));
  expect(dialog.getByText('当前工作区暂不支持自动投递灵玑快报。')).toBeTruthy();
  fireEvent.click(dialog.getByRole('button', { name: '新建个人订阅' }));
  expect(create).toHaveBeenCalledWith(undefined);
});
it('displays authorized issue records and only preselects matching local sources in a new draft', async () => {
  const create = show(issue);
  fireEvent.click(screen.getByRole('button', { name: '查看记录' }));
  const dialog = within(await screen.findByRole('dialog', { name: '本期制作记录' }));
  expect(dialog.getByText('采编助手')).toBeTruthy();
  expect(dialog.getByText('核对技术文档。')).toBeTruthy();
  const urls = dialog.getAllByRole('link').map((node) => node.getAttribute('href'));
  expect(urls).toEqual(issue.articles.map((item) => item.url));
  fireEvent.click(dialog.getByRole('button', { name: '按这个主题订阅' }));
  expect(create).toHaveBeenCalledWith({
    name: issue.topic,
    focus: issue.title,
    sources: ['技术新闻']
  });
});
it('keeps a failed subscription open for retry and requires confirmation before delivery', async () => {
  const update = vi
    .fn()
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce(undefined);
  render(
    <MemoryRouter>
      <LinkeeBrief
        directory={{ ...directory, linkeeBrief: issue }}
        create={vi.fn()}
        busy={false}
        refresh={vi.fn()}
        updateDelivery={update}
      />
    </MemoryRouter>
  );
  fireEvent.click(screen.getByRole('button', { name: '订阅到会话' }));
  const dialog = within(await screen.findByRole('dialog'));
  expect(update).not.toHaveBeenCalled();
  const confirm = dialog.getByRole('button', { name: '确认订阅' });
  fireEvent.click(confirm);
  await dialog.findByText('未能更新订阅，请检查插件和会话权限后重试。');
  fireEvent.click(confirm);
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(update.mock.calls).toEqual([[true], [true]]);
});
it.each([
  'not-a-url',
  'javascript:alert(0)',
  'http://news.example.org',
  'https://127.0.0.1/',
  'https://reader:secret@news.example.org'
])('rejects invalid article URLs without rendering or fetching them: %s', (url) => {
  expect(
    readIssue({ ...directory, linkeeBrief: { ...issue, articles: [{ ...article, url }] } })
  ).toBeUndefined();
});
