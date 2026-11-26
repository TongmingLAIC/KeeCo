import { StrictMode } from 'react';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { LoadFailure, LoadFailureScope } from './LoadFailure';
import { StatusNotice } from './StatusNotice';
import { Modal } from './Overlays';
import { QueryState } from './QueryState';
import { ApiError } from '../../shared/api/errors';

afterEach(cleanup);

it('dismisses the current failures without retrying and shows a newly reported failure', () => {
  const retry = vi.fn();
  const tree = (newFailure: boolean) => (
    <LoadFailureScope dismissible summary="部分内容暂时无法加载">
      <LoadFailure title="会话连接已中断" primary onRetry={() => retry()} />
      {newFailure && <LoadFailure title="目录读取失败" />}
    </LoadFailureScope>
  );
  const view = render(tree(false));
  fireEvent.click(screen.getByRole('button', { name: '关闭错误提示' }));
  expect(retry).not.toHaveBeenCalled();
  view.rerender(tree(false));
  expect(screen.queryByRole('alert')).toBeNull();
  view.rerender(tree(true));
  expect(screen.getAllByRole('alert')).toHaveLength(1);
});

it('deduplicates messages and retry callbacks independently, then drops recovered and unmounted reads', async () => {
  let finish!: () => void;
  const pending = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const retry = vi.fn(() => pending);
  const otherRetry = vi.fn().mockRejectedValue(new Error('still unavailable'));
  const tree = (failed: boolean) => (
    <StrictMode>
      <LoadFailureScope>
        <input aria-label="备注" />
        {failed && <LoadFailure title="目录读取失败" onRetry={retry} />}
        {failed && <LoadFailure title="目录读取失败" onRetry={otherRetry} />}
        <LoadFailure title="连接状态读取失败" onRetry={retry} />
      </LoadFailureScope>
    </StrictMode>
  );
  const { rerender } = render(tree(true));
  const draft = screen.getByRole('textbox');
  fireEvent.change(draft, { target: { value: '草稿' } });
  const notice = within(screen.getByRole('alert'));
  expect(notice.getByText('有 2 项内容加载失败').closest('details')?.open).toBe(false);
  expect(notice.getAllByText('目录读取失败')).toHaveLength(1);
  const button = notice.getByRole('button', { name: '重试' });
  fireEvent.click(button);
  fireEvent.click(button);
  expect(retry).toHaveBeenCalledOnce();
  expect(otherRetry).toHaveBeenCalledOnce();
  await act(async () => finish());
  rerender(tree(false));
  expect(screen.queryByText('目录读取失败')).toBeNull();
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
  });
  expect(retry).toHaveBeenCalledTimes(2);
  expect(otherRetry).toHaveBeenCalledOnce();
  expect(screen.getByRole('textbox')).toBe(draft);
  expect((draft as HTMLInputElement).value).toBe('草稿');
});

it('keeps dialog queries and command failures at their own recovery locations', async () => {
  const dialogRetry = vi.fn();
  const pageRetry = vi.fn();
  const error = new ApiError(503, 'unavailable');
  render(
    <LoadFailureScope>
      <QueryState
        isLoading={false}
        error={error}
        data={undefined}
        isEmpty={() => true}
        onRetry={pageRetry}
      >
        {() => null}
      </QueryState>
      <Modal open title="设置" footer={null}>
        <LoadFailure title="无法加载连接" onRetry={dialogRetry} />
        <StatusNotice tone="error">保存失败</StatusNotice>
      </Modal>
    </LoadFailureScope>
  );
  const dialog = within(await screen.findByRole('dialog'));
  expect(dialog.getAllByRole('alert')).toHaveLength(2);
  expect(dialog.queryByText('依赖服务暂不可用')).toBeNull();
  expect(screen.getByText('依赖服务暂不可用')).toBeTruthy();
  expect(dialog.getByText('保存失败')).toBeTruthy();
  await act(async () => {
    fireEvent.click(dialog.getByRole('button', { name: '重试' }));
  });
  expect(dialogRetry).toHaveBeenCalledOnce();
  expect(pageRetry).not.toHaveBeenCalled();
});
