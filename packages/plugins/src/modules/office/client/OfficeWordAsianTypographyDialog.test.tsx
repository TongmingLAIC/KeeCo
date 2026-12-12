import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { OfficeWordAsianTypographyDialog } from './OfficeWordAsianTypographyDialog';
import type { OfficeSession } from './useOfficeSession';

afterEach(cleanup);

it('sends only the changed line-breaking flag through setParagraphStyle', async () => {
  const run = vi.fn(async () => true);
  const onClose = vi.fn();
  render(
    <OfficeWordAsianTypographyDialog
      session={{ run } as unknown as OfficeSession}
      blockId="p1"
      format={{ overflowPunct: true }}
      onClose={onClose}
    />
  );
  const dialog = screen.getByRole('dialog', { name: '中文版式选项' });
  fireEvent.click(within(dialog).getByRole('checkbox', { name: '禁止行号' }));
  fireEvent.click(within(dialog).getByRole('button', { name: '确定' }));
  await waitFor(() => expect(onClose).toHaveBeenCalled());
  expect(run).toHaveBeenCalledWith('transact', {
    commands: [{ type: 'setParagraphStyle', blockId: 'p1', suppressLineNumbers: true }]
  });
});

it('closes without writing when no flag changed and reports a refused write', async () => {
  const run = vi.fn(async () => false);
  const onClose = vi.fn();
  const { rerender } = render(
    <OfficeWordAsianTypographyDialog
      session={{ run } as unknown as OfficeSession}
      blockId="p1"
      format={{}}
      onClose={onClose}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '确定' }));
  expect(onClose).toHaveBeenCalledTimes(1);
  expect(run).not.toHaveBeenCalled();

  onClose.mockClear();
  rerender(
    <OfficeWordAsianTypographyDialog
      session={{ run } as unknown as OfficeSession}
      blockId="p1"
      format={{}}
      onClose={onClose}
    />
  );
  fireEvent.click(screen.getByRole('checkbox', { name: '镜像缩进' }));
  fireEvent.click(screen.getByRole('button', { name: '确定' }));
  expect((await screen.findByRole('alert')).textContent).toBe('设置未保存，请核对文档状态后重试。');
  expect(onClose).not.toHaveBeenCalled();
});
