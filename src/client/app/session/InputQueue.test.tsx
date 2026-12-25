import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import InputQueue from './InputQueue';
import type { SessionInputView } from './types';
const input: SessionInputView = {
  id: 'q',
  inputSeq: 2,
  kind: 'queue',
  status: 'queued',
  text: '十点出发',
  targetRunId: null,
  claim: null,
  blockedReason: null,
  createdAt: '',
  attachmentVersionIds: ['file']
};
const later: SessionInputView = {
  ...input,
  id: 'q2',
  inputSeq: 3,
  text: '另一个任务',
  attachmentVersionIds: []
};
const appended: SessionInputView = {
  ...later,
  id: 'a1',
  inputSeq: 4,
  kind: 'steer',
  status: 'accepted',
  text: '先看这里'
};
const queuedRow = (id: string) => document.querySelector(`.sess-queue-row[data-input-id="${id}"]`)!;
afterEach(cleanup);

it('shows a queued message as one row with send-now, edit and remove', () => {
  const send = vi.fn().mockResolvedValue(undefined);
  const edit = vi.fn();
  render(<InputQueue queued={[input]} onSendNow={send} onEdit={edit} onWithdraw={vi.fn()} />);
  const row = within(queuedRow('q') as HTMLElement);
  expect(row.getByText('十点出发')).toBeTruthy();
  expect(
    row.getByLabelText('消息附件').compareDocumentPosition(row.getByText('十点出发')) &
      Node.DOCUMENT_POSITION_FOLLOWING
  ).toBeTruthy();
  expect(row.getByRole('button', { name: '立即' })).toBeTruthy();
  expect(row.getByRole('button', { name: '编辑排队消息 2' })).toBeTruthy();
  expect(row.getByRole('button', { name: '移除排队消息 2' })).toBeTruthy();
  // Rows carry no headings or numbering: the messages are the content.
  expect(screen.queryByRole('heading')).toBeNull();
  expect(screen.queryByText(/排队中|当前执行结束后/)).toBeNull();
  expect(screen.getByRole('region', { name: '待发送消息' })).toBeTruthy();
});

it('removes a queued message on one click and reports a refusal in place', async () => {
  const remove = vi
    .fn()
    .mockRejectedValueOnce(new Error('消息已开始处理'))
    .mockResolvedValue(undefined);
  const view = render(<InputQueue queued={[input]} onEdit={vi.fn()} onWithdraw={remove} />);
  fireEvent.click(screen.getByRole('button', { name: '移除排队消息 2' }));
  expect(remove).toHaveBeenCalledExactlyOnceWith('q');
  expect((await screen.findByRole('alert')).textContent).toBe('消息已开始处理');
  expect(screen.getByText('十点出发')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '移除排队消息 2' }));
  await waitFor(() => expect(remove).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  view.unmount();
});

it('hands the message to the composer for editing and marks the row while it is edited there', () => {
  const edit = vi.fn();
  const view = render(<InputQueue queued={[input]} onEdit={edit} onWithdraw={vi.fn()} />);
  fireEvent.click(screen.getByRole('button', { name: '编辑排队消息 2' }));
  expect(edit).toHaveBeenCalledExactlyOnceWith('q');
  // No inline editor: the message is edited in the composer below.
  expect(screen.queryByRole('textbox')).toBeNull();
  view.rerender(
    <InputQueue queued={[input]} onEdit={edit} onWithdraw={vi.fn()} editingInputId="q" />
  );
  expect(screen.getByText('正在下方编辑')).toBeTruthy();
  expect(screen.queryByRole('button', { name: '编辑排队消息 2' })).toBeNull();
  expect(screen.queryByRole('button', { name: '移除排队消息 2' })).toBeNull();
});

it('sends a queued message now and blocks duplicate actions until acknowledged', async () => {
  let finish!: () => void;
  const send = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      })
  );
  const view = render(
    <InputQueue queued={[input, later]} onSendNow={send} onEdit={vi.fn()} onWithdraw={vi.fn()} />
  );
  const buttons = screen.getAllByRole('button', { name: '立即' });
  fireEvent.click(buttons[1]!);
  fireEvent.click(buttons[1]!);
  expect(send).toHaveBeenCalledExactlyOnceWith('q2');
  expect(buttons[0]!.hasAttribute('disabled')).toBe(true);
  finish();
  await waitFor(() => expect(buttons[0]!.hasAttribute('disabled')).toBe(false));
  // A refusal keeps the message queued and states the reason on its row.
  const refused = vi
    .fn()
    .mockRejectedValue(new Error('当前任务已变化，消息仍保留在队列中，请刷新后重试。'));
  view.rerender(
    <InputQueue queued={[input, later]} onSendNow={refused} onEdit={vi.fn()} onWithdraw={vi.fn()} />
  );
  fireEvent.click(screen.getAllByRole('button', { name: '立即' })[0]!);
  expect((await screen.findByRole('alert')).textContent).toContain('消息仍保留在队列中');
  expect(screen.getByText('十点出发')).toBeTruthy();
  // Read-only sessions never offer the action.
  view.rerender(
    <InputQueue
      queued={[input, later]}
      readOnly
      onSendNow={refused}
      onEdit={vi.fn()}
      onWithdraw={vi.fn()}
    />
  );
  expect(screen.queryByRole('button', { name: '立即' })).toBeNull();
});

it('moves a message by dragging it onto another row, by dropping it past the last one, or with the keyboard', async () => {
  const move = vi.fn().mockResolvedValue(undefined);
  const view = render(<InputQueue queued={[input, later]} onMove={move} onWithdraw={vi.fn()} />);
  // One move settles before the next starts.
  const settled = () =>
    waitFor(() =>
      expect(screen.getAllByRole('button', { name: '拖拽排序' })[0]!.hasAttribute('disabled')).toBe(
        false
      )
    );
  const dataTransfer = {
    effectAllowed: '',
    data: {} as Record<string, string>,
    setData(key: string, value: string) {
      this.data[key] = value;
    },
    setDragImage() {}
  };
  const grips = screen.getAllByRole('button', { name: '拖拽排序' });
  // Dragging the first message onto the second takes the second's slot.
  fireEvent.dragStart(grips[0]!, { dataTransfer });
  fireEvent.dragOver(queuedRow('q2'), { dataTransfer });
  expect(queuedRow('q2').hasAttribute('data-drop-target')).toBe(true);
  fireEvent.drop(queuedRow('q2'), { dataTransfer });
  expect(move).toHaveBeenCalledExactlyOnceWith('q', null);
  await settled();
  // The first slot again: the later message is dropped on the first row.
  fireEvent.dragStart(grips[1]!, { dataTransfer });
  fireEvent.drop(queuedRow('q'), { dataTransfer });
  expect(move).toHaveBeenLastCalledWith('q2', 'q');
  await settled();
  // Moving past the end anchors nothing; moving nowhere sends nothing.
  fireEvent.dragStart(grips[0]!, { dataTransfer });
  fireEvent.drop(screen.getByRole('list'), { dataTransfer });
  expect(move).toHaveBeenLastCalledWith('q', null);
  await settled();
  fireEvent.keyDown(grips[0]!, { key: 'ArrowUp' });
  expect(move).toHaveBeenCalledTimes(3);
  fireEvent.keyDown(grips[0]!, { key: 'ArrowDown' });
  expect(move).toHaveBeenLastCalledWith('q', null);
  // Without the handler the grip is absent and an outside drag is left alone.
  view.rerender(<InputQueue queued={[input, later]} onWithdraw={vi.fn()} />);
  expect(screen.queryByRole('button', { name: '拖拽排序' })).toBeNull();
});

it('states a refused move above the queue and clears it with the next move', async () => {
  const move = vi
    .fn()
    .mockRejectedValueOnce(new Error('任务状态已变化，消息仍在队列中，请刷新后重试。'))
    .mockRejectedValueOnce('offline')
    .mockResolvedValue(undefined);
  const view = render(<InputQueue queued={[input, later]} onMove={move} onWithdraw={vi.fn()} />);
  const grip = screen.getAllByRole('button', { name: '拖拽排序' })[0]!;
  fireEvent.keyDown(grip, { key: 'ArrowDown' });
  expect(move).toHaveBeenCalledExactlyOnceWith('q', null);
  // The reason the session gave is stated, and the list keeps its saved order.
  expect((await screen.findByRole('alert')).textContent).toBe(
    '任务状态已变化，消息仍在队列中，请刷新后重试。'
  );
  expect(screen.getAllByRole('listitem')[0]).toBe(queuedRow('q'));
  fireEvent.keyDown(grip, { key: 'ArrowDown' });
  // A failure without a reason still says that the order was not saved.
  await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('顺序未保存，请重试。'));
  fireEvent.keyDown(grip, { key: 'ArrowDown' });
  await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  expect(move).toHaveBeenCalledTimes(3);
  view.unmount();
});

it('shows appended messages ahead of the queue, waiting for the running task', async () => {
  const remove = vi.fn().mockResolvedValue(undefined);
  const view = render(
    <InputQueue
      queued={[input]}
      pending={[
        { ...appended, claim: null },
        { ...appended, id: 'a2', claim: { claimedByRun: 'run' } }
      ]}
      onEdit={vi.fn()}
      onWithdraw={remove}
    />
  );
  const status = within(queuedRow('a1') as HTMLElement).getByRole('status');
  expect(status.textContent).toBe('等待追加到当前任务…');
  const rows = screen.getAllByRole('listitem').map((row) => row.getAttribute('data-input-id'));
  expect(rows).toEqual(['a1', 'a2', 'q']);
  expect(screen.getAllByRole('button', { name: '移除排队消息 4' })).toHaveLength(1);
  fireEvent.click(screen.getByRole('button', { name: '移除排队消息 4' }));
  await waitFor(() => expect(remove).toHaveBeenCalledExactlyOnceWith('a1'));
  view.unmount();
});

it('keeps pause and resume available for a held queue without a run', async () => {
  const resume = vi.fn().mockResolvedValue(undefined);
  const props = { queued: [input], onEdit: vi.fn(), onWithdraw: vi.fn(), onResume: resume };
  const view = render(<InputQueue {...props} />);
  expect(screen.queryByText('队列已暂停')).toBeNull();
  view.rerender(<InputQueue {...props} paused />);
  expect(screen.getByText('队列已暂停')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '继续' }));
  await waitFor(() => expect(resume).toHaveBeenCalledTimes(1));
  view.rerender(<InputQueue {...props} />);
  expect(screen.queryByText('队列已暂停')).toBeNull();
});

it('retains paused recovery for a pending continuation', async () => {
  const resume = vi.fn().mockResolvedValue(undefined);
  const props = { queued: [], continuationPending: true, onResume: resume, onWithdraw: vi.fn() };
  const view = render(<InputQueue {...props} />);
  expect(screen.queryByRole('region', { name: '待发送消息' })).toBeNull();
  view.rerender(<InputQueue {...props} paused />);
  expect(screen.getByText('队列已暂停')).toBeTruthy();
  expect(screen.queryByRole('listitem')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '继续' }));
  await waitFor(() => expect(resume).toHaveBeenCalledTimes(1));
  view.rerender(<InputQueue {...props} />);
  expect(screen.queryByRole('region', { name: '待发送消息' })).toBeNull();
});

it('shows unclaimed accepted input and lets only its remote submitter withdraw it', () => {
  render(
    <InputQueue
      queued={[{ ...input, status: 'accepted', remoteWithdrawAllowed: true }]}
      readOnly
      onEdit={vi.fn()}
      onWithdraw={vi.fn()}
    />
  );
  expect(screen.queryByRole('button', { name: '编辑排队消息 2' })).toBeNull();
  expect(screen.getByRole('button', { name: '移除排队消息 2' })).toBeTruthy();
});

it('restores a rejected input including attachments for explicit retry', () => {
  const retry = vi.fn();
  const failed = {
    ...input,
    status: 'rejected' as const,
    blockedReason: 'delivery_attempt_5:delivery_unavailable'
  };
  render(<InputQueue queued={[]} rejected={[failed]} onRetry={retry} onWithdraw={vi.fn()} />);
  expect(screen.getByText('多次投递未完成，请重试。')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '编辑后重试' }));
  expect(retry).toHaveBeenCalledWith(failed);
});

it('names a rejected input reason instead of leaking the server code', () => {
  const failed = {
    ...input,
    status: 'rejected' as const,
    blockedReason: 'steer_not_supported'
  };
  render(<InputQueue queued={[]} rejected={[failed]} onWithdraw={vi.fn()} />);
  expect(screen.getByText('当前任务不接受追加消息，请改为排队发送。')).toBeTruthy();
  expect(screen.queryByText(/steer_not_supported/)).toBeNull();
});

it('shows durable delivery backoff on the waiting row', () => {
  const props = { onWithdraw: vi.fn() };
  const view = render(
    <InputQueue
      {...props}
      queued={[{ ...input, blockedReason: 'delivery_attempt_6:delivery_unavailable' }]}
    />
  );
  expect(screen.getByRole('status').textContent).toBe('服务暂时不可用，消息已保留，正在等待重试。');
  expect(screen.queryByText('多次投递未完成，请重试。')).toBeNull();
  view.rerender(<InputQueue {...props} queued={[]} />);
  expect(screen.queryByRole('status')).toBeNull();
});
