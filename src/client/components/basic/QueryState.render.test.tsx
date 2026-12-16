import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ApiError } from '../../shared/api';
import { QueryState } from './QueryState';

afterEach(cleanup);

it('announces the pending resource and never replaces an access failure with a busy placeholder', () => {
  const props = {
    loadingLabel: '正在读取企业详情',
    isLoading: true,
    data: undefined,
    isEmpty: () => false,
    children: () => <p>企业详情</p>
  };
  const view = render(<QueryState {...props} error={null} />);
  expect(screen.getByRole('status', { name: props.loadingLabel })).toBeTruthy();
  view.rerender(<QueryState {...props} error={new ApiError(403, '权限已变更')} />);
  expect(screen.queryByRole('status')).toBeNull();
  expect(screen.getByRole('alert').textContent).toContain('权限已变更');
});

it('retains loaded content and offers retry after a transient read failure', () => {
  const retry = vi.fn();
  render(
    <QueryState
      isLoading={false}
      error={new ApiError(503, 'temporarily unavailable')}
      data={['stale']}
      isEmpty={(rows) => rows.length === 0}
      onRetry={retry}
    >
      {(rows) => <p>{rows.join(',')}</p>}
    </QueryState>
  );
  expect(screen.getByRole('alert').textContent).toContain('依赖服务暂不可用');
  expect(screen.getByText('stale')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  expect(retry).toHaveBeenCalledOnce();
});

it('preserves a page-specific empty action and renders content when data arrives', () => {
  const props = { isLoading: false, error: null, isEmpty: (rows: string[]) => !rows.length };
  const { rerender } = render(
    <QueryState {...props} data={[]} empty={<a href="/market">浏览应用</a>}>
      {(rows) => <p>{rows.join(',')}</p>}
    </QueryState>
  );
  expect(screen.getByRole('link', { name: '浏览应用' }).getAttribute('href')).toBe('/market');
  rerender(
    <QueryState {...props} data={['工作区']} empty={<a href="/market">浏览应用</a>}>
      {(rows) => <p>{rows.join(',')}</p>}
    </QueryState>
  );
  expect(screen.getByText('工作区')).toBeTruthy();
  expect(screen.queryByRole('link', { name: '浏览应用' })).toBeNull();
});

it('keeps existing controls mounted while data refreshes', () => {
  const props = { error: null, data: ['record'], isEmpty: (rows: string[]) => !rows.length };
  const content = () => <input aria-label="草稿" defaultValue="未保存" />;
  const { rerender } = render(
    <QueryState {...props} isLoading={false}>
      {content}
    </QueryState>
  );
  const input = screen.getByRole('textbox');
  fireEvent.change(input, { target: { value: '继续编辑' } });
  rerender(
    <QueryState {...props} isLoading>
      {content}
    </QueryState>
  );
  expect(screen.getByRole('textbox')).toBe(input);
  expect((input as HTMLInputElement).value).toBe('继续编辑');
});

it.each([401, 403, 404, 409])(
  'removes cached content after a domain or access error %s',
  (status) => {
    render(
      <QueryState
        isLoading={false}
        error={new ApiError(status, '资源无法访问')}
        data={['private']}
        isEmpty={() => false}
      >
        {(rows) => <p>{rows.join(',')}</p>}
      </QueryState>
    );
    expect(screen.queryByText('private')).toBeNull();
    expect(screen.getByRole('alert')).toBeTruthy();
  }
);

it('preserves the same draft and result region through refresh failure and recovery', () => {
  const props = { isLoading: false, data: ['record'], isEmpty: () => false };
  const content = () => <input aria-label="草稿" defaultValue="未保存" />;
  const view = render(
    <QueryState {...props} error={null}>
      {content}
    </QueryState>
  );
  const input = screen.getByRole('textbox');
  fireEvent.change(input, { target: { value: '编辑中的内容' } });
  const region = input.closest('.query-state');
  view.rerender(
    <QueryState {...props} error={new ApiError(503, 'unavailable')}>
      {content}
    </QueryState>
  );
  expect(screen.getByRole('textbox')).toBe(input);
  expect(input.closest('.query-state')).toBe(region);
  view.rerender(
    <QueryState {...props} error={null}>
      {content}
    </QueryState>
  );
  expect(screen.getByRole('textbox')).toBe(input);
  expect((input as HTMLInputElement).value).toBe('编辑中的内容');
});
