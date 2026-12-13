import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { OfficeWordSettingsDialog } from './OfficeWordSettingsDialog';
import type { OfficeSession } from './useOfficeSession';

afterEach(cleanup);

it('keeps font drafts across categories, makes exclusive effects exclusive, and cancels without applying', () => {
  const onClose = vi.fn();
  render(
    <OfficeWordSettingsDialog
      kind="font"
      format={{ bold: true, fontSizePt: 18 }}
      onClose={onClose}
    />
  );
  const dialog = screen.getByRole('dialog', { name: '字体' });
  fireEvent.click(within(dialog).getByRole('checkbox', { name: '上标' }));
  fireEvent.click(within(dialog).getByRole('checkbox', { name: '下标' }));
  expect((within(dialog).getByRole('checkbox', { name: '上标' }) as HTMLInputElement).checked).toBe(
    false
  );
  fireEvent.click(within(dialog).getByText('高级', { exact: true }));
  fireEvent.change(within(dialog).getByRole('spinbutton', { name: '缩放' }), {
    target: { value: '120' }
  });
  fireEvent.click(within(dialog).getByRole('radio', { name: '字体' }));
  expect((within(dialog).getByRole('checkbox', { name: '下标' }) as HTMLInputElement).checked).toBe(
    true
  );
  const confirm = within(dialog).getByRole<HTMLButtonElement>('button', { name: '确定' });
  expect(confirm.disabled).toBe(true);
  expect(confirm.classList.contains('ant-btn-variant-text')).toBe(true);
  expect(within(dialog).getByText('仅预览设置，暂不应用到文档')).toBeTruthy();
  fireEvent.click(within(dialog).getByRole('button', { name: '取消' }));
  expect(onClose).toHaveBeenCalledTimes(1);
});

it('shows the three observed paragraph categories and does not offer a working apply action', () => {
  const close = vi.fn();
  render(
    <OfficeWordSettingsDialog
      kind="paragraph"
      format={{ align: 'center', lineSpacingPercent: 150 }}
      onClose={close}
    />
  );
  const dialog = screen.getByRole('dialog', { name: '段落' });
  expect(within(dialog).getByRole('spinbutton', { name: '设置值' }).getAttribute('value')).toBe(
    '1.5'
  );
  fireEvent.click(within(dialog).getByText('换行和分页', { exact: true }));
  expect(within(dialog).getAllByRole('checkbox')).toHaveLength(4);
  fireEvent.click(within(dialog).getByRole('checkbox', { name: '段前分页' }));
  fireEvent.click(within(dialog).getByText('中文版式', { exact: true }));
  expect(within(dialog).getByRole('combobox', { name: '文本对齐方式' })).toBeTruthy();
  fireEvent.click(within(dialog).getByText('换行和分页', { exact: true }));
  expect(
    (within(dialog).getByRole('checkbox', { name: '段前分页' }) as HTMLInputElement).checked
  ).toBe(true);
  // Without a paragraph or session the 制表位 button has nothing to edit.
  expect(
    (within(dialog).getByRole('button', { name: '制表位' }) as HTMLButtonElement).disabled
  ).toBe(true);
  expect((within(dialog).getByRole('button', { name: '确定' }) as HTMLButtonElement).disabled).toBe(
    true
  );
  const closeIcon = within(dialog).getByRole('button', { name: 'Close' });
  expect(closeIcon.classList.contains('ant-modal-close')).toBe(true);
  expect(closeIcon.classList.contains('ant-btn-variant-outlined')).toBe(false);
  fireEvent.click(closeIcon);
  expect(close).toHaveBeenCalledOnce();
});

it('sends only the edited font field through setRunStyle once a session and paragraph are supplied', async () => {
  const run = vi.fn(async (_operation: string, _input: Record<string, unknown>) => true);
  const onClose = vi.fn();
  render(
    <OfficeWordSettingsDialog
      kind="font"
      format={{ bold: true, fontSizePt: 18 }}
      blockId="p1"
      session={{ run } as unknown as OfficeSession}
      onClose={onClose}
    />
  );
  const dialog = screen.getByRole('dialog', { name: '字体' });
  expect(within(dialog).queryByText('仅预览设置，暂不应用到文档')).toBeNull();
  const confirm = within(dialog).getByRole<HTMLButtonElement>('button', { name: '确定' });
  expect(confirm.disabled).toBe(false);
  fireEvent.click(within(dialog).getByRole('checkbox', { name: '双删除线' }));
  fireEvent.click(confirm);
  await waitFor(() => expect(onClose).toHaveBeenCalled());
  // doubleStrike and strike are mutually exclusive, so the pair is sent together.
  expect(run).toHaveBeenCalledWith('transact', {
    commands: [{ type: 'setRunStyle', blockId: 'p1', strike: false, doubleStrike: true }]
  });
});

it('sends the font dialog grid checkbox as a paragraph command', async () => {
  const run = vi.fn(async () => true);
  const onClose = vi.fn();
  render(
    <OfficeWordSettingsDialog
      kind="font"
      format={{}}
      blockId="p1"
      session={{ run } as unknown as OfficeSession}
      onClose={onClose}
    />
  );
  const dialog = screen.getByRole('dialog', { name: '字体' });
  fireEvent.click(within(dialog).getByText('高级', { exact: true }));
  fireEvent.click(within(dialog).getByRole('checkbox', { name: '定义文档网格时对齐网格' }));
  fireEvent.click(within(dialog).getByRole('button', { name: '确定' }));
  await waitFor(() => expect(onClose).toHaveBeenCalled());
  // snapToGrid is a paragraph property, so it travels in its own command.
  expect(run).toHaveBeenCalledWith('transact', {
    commands: [{ type: 'setParagraphStyle', blockId: 'p1', snapToGrid: false }]
  });
});

it('closes without writing when nothing was edited', async () => {
  const run = vi.fn(async () => true);
  const onClose = vi.fn();
  render(
    <OfficeWordSettingsDialog
      kind="paragraph"
      format={{ align: 'center', lineSpacingPercent: 150 }}
      blockId="p2"
      session={{ run } as unknown as OfficeSession}
      onClose={onClose}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '确定' }));
  expect(onClose).toHaveBeenCalledTimes(1);
  expect(run).not.toHaveBeenCalled();
});

it('writes the edited paragraph field through setParagraphStyle and reports a refused write', async () => {
  const run = vi.fn(async (_operation: string, _input: Record<string, unknown>) => false);
  const onClose = vi.fn();
  render(
    <OfficeWordSettingsDialog
      kind="paragraph"
      format={{ align: 'center', lineSpacingPercent: 150 }}
      blockId="p2"
      session={{ run } as unknown as OfficeSession}
      onClose={onClose}
    />
  );
  const dialog = screen.getByRole('dialog', { name: '段落' });
  fireEvent.click(within(dialog).getByText('换行和分页', { exact: true }));
  fireEvent.click(within(dialog).getByRole('checkbox', { name: '孤行控制' }));
  fireEvent.click(within(dialog).getByRole('button', { name: '确定' }));
  const notice = await within(dialog).findByRole('alert');
  expect(notice.textContent).toBe('设置未保存，请核对文档状态后重试。');
  expect(onClose).not.toHaveBeenCalled();
  expect(run).toHaveBeenCalledWith('transact', {
    commands: [{ type: 'setParagraphStyle', blockId: 'p2', widowControl: false }]
  });
});

it('opens the tab-stop editor for the selected paragraph and writes setParagraphStyle', async () => {
  const apply = vi.fn(async () => true);
  const session = { run: vi.fn(async () => true), apply } as unknown as OfficeSession;
  render(
    <OfficeWordSettingsDialog
      kind="paragraph"
      format={{ tabStops: [{ posPt: 36, align: 'left' }] }}
      blockId="p2"
      session={session}
      onClose={() => {}}
    />
  );
  const dialog = screen.getByRole('dialog', { name: '段落' });
  const trigger = within(dialog).getByRole('button', { name: '制表位' });
  expect((trigger as HTMLButtonElement).disabled).toBe(false);
  fireEvent.click(trigger);
  await waitFor(() => expect(document.querySelector('[aria-label="制表位位置"]')).not.toBeNull());
  const positions = document.querySelector('[aria-label="制表位位置"]') as HTMLInputElement;
  fireEvent.change(positions, { target: { value: '36, 144' } });
  // Scope to the tab-stop dialog: the paragraph dialog now has its own live 确定.
  const tabStops = screen.getByRole('dialog', { name: '制表位' });
  fireEvent.click(within(tabStops).getByRole('button', { name: '确定' }));
  await waitFor(() =>
    expect(session.run).toHaveBeenCalledWith('transact', {
      commands: [
        {
          type: 'setParagraphStyle',
          blockId: 'p2',
          tabStops: [
            { posPt: 36, align: 'left' },
            { posPt: 144, align: 'left' }
          ]
        }
      ]
    })
  );
});
