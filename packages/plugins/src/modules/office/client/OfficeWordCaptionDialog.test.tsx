import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { OfficeWordCaptionDialog } from './OfficeWordCaptionDialog';
import type { OfficeSession } from './useOfficeSession';

afterEach(cleanup);

const session = {
  values: {},
  staged: {},
  run: vi.fn(async () => true),
  stage: vi.fn(),
  document: { documentId: 'word', result: { inspect: { blocks: [] } } }
} as unknown as OfficeSession;

it('submits a caption anchored to the given paragraph with the chosen label', async () => {
  const onClose = vi.fn();
  render(
    <OfficeWordCaptionDialog session={session} afterBlockId="p2" locked={false} onClose={onClose} />
  );
  const dialog = screen.getByRole('dialog', { name: '插入题注' });
  fireEvent.mouseDown(within(dialog).getByRole('combobox', { name: '题注标签' }));
  fireEvent.click(await screen.findByText('表', { selector: '.ant-select-item-option-content' }));
  fireEvent.change(within(dialog).getByRole('textbox', { name: '题注文字' }), {
    target: { value: '数据来源' }
  });
  fireEvent.click(within(dialog).getByRole('button', { name: '插入' }));
  expect(session.run).toHaveBeenCalledWith('transact', {
    commands: [{ type: 'insertCaption', afterBlockId: 'p2', label: '表', text: '数据来源' }]
  });
  await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
});

it('keeps a custom label editable when it starts with a preset', async () => {
  const run = vi.fn(async () => true);
  render(
    <OfficeWordCaptionDialog session={{ ...session, run }} locked={false} onClose={vi.fn()} />
  );
  const dialog = screen.getByRole('dialog', { name: '插入题注' });
  fireEvent.mouseDown(within(dialog).getByRole('combobox', { name: '题注标签' }));
  fireEvent.click(await screen.findByText('自定义…'));
  const custom = within(dialog).getByRole('textbox', { name: '自定义标签' });
  fireEvent.change(custom, { target: { value: '图' } });
  expect(within(dialog).getByRole('textbox', { name: '自定义标签' })).toBe(custom);
  fireEvent.change(custom, { target: { value: '图例' } });
  fireEvent.click(within(dialog).getByRole('button', { name: '插入' }));
  expect(run).toHaveBeenCalledWith('transact', {
    commands: [{ type: 'insertCaption', label: '图例', text: '' }]
  });
});

it('appends without an anchor and allows an empty description', async () => {
  const session2 = {
    ...session,
    run: vi.fn(async () => true)
  } as unknown as OfficeSession;
  const onClose = vi.fn();
  render(<OfficeWordCaptionDialog session={session2} locked={false} onClose={onClose} />);
  const dialog = screen.getByRole('dialog', { name: '插入题注' });
  fireEvent.click(within(dialog).getByRole('button', { name: '插入' }));
  expect(session2.run).toHaveBeenCalledWith('transact', {
    commands: [{ type: 'insertCaption', label: '图', text: '' }]
  });
  await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
});
