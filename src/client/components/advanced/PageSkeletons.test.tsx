import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { Button, SearchInput } from '../basic/Controls';
import { Modal } from '../basic/Overlays';
import {
  ListRow,
  ListToolbar,
  PageActionsHost,
  PageActionsSlot,
  PageHeader,
  PagePanel
} from './PageSkeletons';
import { MOBILE_FORM_QUERY } from '@keeco/shared/hooks/useMobileForm';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('keeps the search and one filter entry on mobile and opens the rest in a sheet', async () => {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query === MOBILE_FORM_QUERY,
    media: query,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn()
  }));
  render(
    <ListToolbar
      actions={<button type="button">刷新</button>}
      primaryAction={<Button>新建</Button>}
    >
      <SearchInput aria-label="搜索" />
      <button type="button">状态</button>
    </ListToolbar>
  );
  expect(screen.getByLabelText('搜索')).toBeTruthy();
  expect(screen.getByRole('button', { name: '新建' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: '状态' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '筛选' }));
  const sheet = await screen.findByRole('dialog', { name: '筛选' });
  expect(sheet.textContent).toContain('状态');
  expect(sheet.textContent).toContain('刷新');
});

it('renders the title, description and actions in one header row', () => {
  render(
    <PageHeader
      title="插件"
      description="管理企业可用的插件。"
      actions={<button type="button">新建</button>}
    />
  );
  const main = document.querySelector('.keeco-page-header-main');
  const title = screen.getByRole('heading', { level: 1, name: '插件' });
  expect(main?.contains(title)).toBe(true);
  expect(main?.contains(screen.getByText('管理企业可用的插件。'))).toBe(true);
  expect(main?.contains(screen.getByRole('button', { name: '新建' }))).toBe(true);
});

it('places a leading control on the title row, outside the heading', () => {
  const { container } = render(
    <PageHeader leading={<button type="button">返回</button>} title="插件" />
  );
  const title = screen.getByRole('heading', { level: 1, name: '插件' });
  const back = screen.getByRole('button', { name: '返回' });
  const row = container.querySelector('.keeco-page-header-heading');
  expect(row?.contains(back)).toBe(true);
  expect(row?.contains(title)).toBe(true);
  expect(title.contains(back)).toBe(false);
});

it('uses the row appearance only for actions on the record', () => {
  render(
    <ListRow
      actions={
        <>
          <Button>导出</Button>
          <Button variant="outlined">安装</Button>
          <Modal open title="发布作品" footer={<Button>查看版本</Button>} />
        </>
      }
    >
      <span>我的作品</span>
    </ListRow>
  );
  expect(
    screen.getByRole('button', { name: '导出' }).classList.contains('ant-btn-variant-text')
  ).toBe(true);
  for (const name of ['安装', '查看版本']) {
    expect(
      screen.getByRole('button', { name }).classList.contains('ant-btn-variant-outlined')
    ).toBe(true);
  }
});

it('places page actions in the list toolbar, else the first panel header, else the content top', () => {
  const header = <PageHeader title="智能体" primaryAction={<Button>新建智能体</Button>} />;
  const placement = () =>
    screen.getByRole('button', { name: '新建智能体' }).closest('[data-place]');
  const { rerender } = render(
    <PageActionsHost>
      {header}
      <PagePanel title="概况" data-place="panel" />
      <div data-place="list">
        <PageActionsSlot />
      </div>
    </PageActionsHost>
  );
  expect(placement()?.getAttribute('data-place')).toBe('list');
  expect(screen.getByRole('heading', { level: 1, name: '智能体' })).toBeTruthy();
  rerender(
    <PageActionsHost>
      {header}
      <PagePanel title="概况" data-place="panel" />
    </PageActionsHost>
  );
  expect(placement()?.getAttribute('data-place')).toBe('panel');
  rerender(
    <PageActionsHost>
      <div data-place="top">{header}</div>
    </PageActionsHost>
  );
  expect(placement()?.getAttribute('data-place')).toBe('top');
});
