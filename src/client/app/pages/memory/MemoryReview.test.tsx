import type { ReactNode } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MemoryReview } from '../../../../../packages/plugins/src/modules/memory/client/MemoryReview';

const api = vi.hoisted(() => ({
  history: vi.fn(),
  historyIndex: vi.fn(),
  historyVersion: vi.fn(),
  organize: vi.fn()
}));
vi.mock('../../../../../packages/plugins/src/modules/memory/client/transport', () => ({
  useMemoryTransport: () => ({ scopedMemoryApi: api })
}));
vi.mock('@keeco/components/basic', () => ({
  Button: ({
    children,
    onClick,
    disabled
  }: {
    children?: ReactNode;
    onClick?: () => void;
    disabled?: boolean;
  }) => (
    <button type="button" onClick={onClick} disabled={disabled}>
      {children}
    </button>
  ),
  Modal: ({
    open,
    title,
    onCancel,
    children
  }: {
    open: boolean;
    title: string;
    onCancel(): void;
    children?: ReactNode;
  }) =>
    open ? (
      <section role="dialog" aria-label={title}>
        <button onClick={onCancel}>关闭</button>
        {children}
      </section>
    ) : null,
  Select: ({
    value,
    onChange,
    options,
    'aria-label': label
  }: {
    value?: number;
    onChange(value: number): void;
    options: { value: number; label: string }[];
    'aria-label': string;
  }) => (
    <select
      aria-label={label}
      value={value}
      onChange={(event) => onChange(Number(event.target.value))}
    >
      {options.map((option) => (
        <option key={option.value} value={option.value}>
          {option.label}
        </option>
      ))}
    </select>
  )
}));
const scope = { kind: 'personal' as const, id: 'fixture-scope' };
const document = {
  revision: 3,
  enabled: true,
  private: true,
  updatedAt: '2026-10-26T01:00:00Z',
  memory: { text: '当前正文' }
};
const metadata = (revision: number, erased = false) => ({
  revision,
  erased,
  enabled: true,
  updatedAt: '2026-10-26T01:00:00Z',
  commandId: null
});
const version = (revision: number) => ({
  ...metadata(revision),
  memory: { text: `版本 ${revision} 的原文` }
});
const review = vi.fn();
function page(currentScope = scope) {
  return render(<MemoryReview scope={currentScope} document={document} active review={review} />);
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
afterEach(cleanup);
beforeEach(() => {
  vi.resetAllMocks();
  api.historyIndex.mockResolvedValue({ items: [metadata(3), metadata(2)], nextBeforeRevision: 2 });
  api.historyVersion.mockImplementation(async (_scope, revision: number) => version(revision));
});

it('loads only the selected body, pages metadata without losing selection, and restores exactly the selected version', async () => {
  page();
  fireEvent.click(screen.getByRole('button', { name: '版本历史' }));
  await screen.findByText('版本 3 的原文');
  expect(api.history).not.toHaveBeenCalled();
  expect(api.historyVersion).toHaveBeenCalledTimes(1);
  api.historyIndex.mockResolvedValueOnce({ items: [metadata(1)], nextBeforeRevision: null });
  fireEvent.click(screen.getByRole('button', { name: '更早版本' }));
  await waitFor(() => expect(screen.queryByRole('button', { name: '更早版本' })).toBeNull());
  expect(screen.getByText('版本 3 的原文')).toBeTruthy();
  expect(api.historyVersion).toHaveBeenCalledTimes(1);
  fireEvent.change(screen.getByRole('combobox', { name: '版本' }), { target: { value: '2' } });
  await screen.findByText('版本 2 的原文');
  fireEvent.click(screen.getByRole('button', { name: '恢复到编辑器' }));
  expect(review).toHaveBeenCalledWith(document, '版本 2 的原文');
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('marks a version that was disabled, matching the current-document state', async () => {
  api.historyIndex.mockResolvedValue({
    items: [{ ...metadata(3), enabled: false }, metadata(2)],
    nextBeforeRevision: null
  });
  page();
  fireEvent.click(screen.getByRole('button', { name: '版本历史' }));
  await screen.findByText('版本 3 的原文');
  // The current document shows 用于会话/已停用; the version history must keep
  // whether an old version was disabled instead of dropping it.
  const select = screen.getByRole('combobox', { name: '版本' });
  expect(select.textContent).toContain('已停用');
});

it('cancels an old selection and ignores a late body instead of restoring it under another revision', async () => {
  api.historyIndex.mockResolvedValue({
    items: [metadata(3), metadata(2), metadata(1)],
    nextBeforeRevision: null
  });
  const old = deferred<ReturnType<typeof version>>();
  api.historyVersion.mockImplementation(async (_scope, revision: number) =>
    revision === 2 ? old.promise : version(revision)
  );
  page();
  fireEvent.click(screen.getByRole('button', { name: '版本历史' }));
  await screen.findByText('版本 3 的原文');
  fireEvent.change(screen.getByRole('combobox', { name: '版本' }), { target: { value: '2' } });
  expect((screen.getByRole('button', { name: '恢复到编辑器' }) as HTMLButtonElement).disabled).toBe(
    true
  );
  fireEvent.change(screen.getByRole('combobox', { name: '版本' }), { target: { value: '1' } });
  await screen.findByText('版本 1 的原文');
  expect((api.historyVersion.mock.calls[1]![2] as AbortSignal).aborted).toBe(true);
  await act(async () => {
    old.resolve(version(2));
  });
  expect(screen.queryByText('版本 2 的原文')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '恢复到编辑器' }));
  expect(review).toHaveBeenCalledWith(document, '版本 1 的原文');
});

it('allows closing while loading and never reopens or shows a late private body', async () => {
  const pending = deferred<ReturnType<typeof version>>();
  api.historyVersion.mockReturnValue(pending.promise);
  page();
  fireEvent.click(screen.getByRole('button', { name: '版本历史' }));
  await screen.findByText('正在读取版本内容');
  fireEvent.click(screen.getByRole('button', { name: '关闭' }));
  expect((api.historyVersion.mock.calls[0]![2] as AbortSignal).aborted).toBe(true);
  await act(async () => {
    pending.resolve(version(3));
  });
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(screen.queryByText('版本 3 的原文')).toBeNull();
});

it('keeps the selected revision on a read failure and never fetches erased bodies', async () => {
  api.historyIndex.mockResolvedValue({
    items: [metadata(3), metadata(2, true)],
    nextBeforeRevision: null
  });
  api.historyVersion.mockRejectedValueOnce(new Error('当前没有此范围的权限。'));
  page();
  fireEvent.click(screen.getByRole('button', { name: '版本历史' }));
  await screen.findByRole('alert');
  expect((screen.getByRole('combobox', { name: '版本' }) as HTMLSelectElement).value).toBe('3');
  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  await screen.findByText('版本 3 的原文');
  fireEvent.change(screen.getByRole('combobox', { name: '版本' }), { target: { value: '2' } });
  expect(screen.getByText('此版本内容已遗忘')).toBeTruthy();
  expect(api.historyVersion).toHaveBeenCalledTimes(2);
  expect((screen.getByRole('button', { name: '恢复到编辑器' }) as HTMLButtonElement).disabled).toBe(
    true
  );
});

it('opens historical text with read access and offers no write action', async () => {
  render(<MemoryReview scope={scope} document={document} active={false} review={review} />);
  expect(screen.queryByRole('button', { name: '整理记忆' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '版本历史' }));
  expect(await screen.findByText('版本 3 的原文')).toBeTruthy();
  expect(screen.queryByRole('button', { name: '恢复到编辑器' })).toBeNull();
});
