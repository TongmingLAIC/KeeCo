import { useRef } from 'react';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { SessionDocumentReference } from '@keeco/contracts';
import {
  readDocumentOperationMode,
  setDocumentOperationMode
} from '@keeco/shared/systemAppearance/documentOperationMode';
import {
  OfficeReferenceSettings,
  OfficeReferenceSettingsProvider,
  useOfficeReferenceSettings,
  useOfficeReferenceHighlight,
  useOfficeReferencePreview,
  DocumentOperationSettings
} from './OfficeReferenceSettings';

const entry: SessionDocumentReference = {
  selection: {
    documentId: 'doc',
    version: 1,
    digest: 'a'.repeat(64),
    format: 'docx',
    name: '报告.docx',
    label: '第一段',
    blockId: 'p1'
  },
  annotations: []
};
function Register(props: Parameters<typeof useOfficeReferenceSettings>[0]) {
  useOfficeReferenceSettings(props);
  return null;
}
function Preview() {
  const root = useRef<HTMLDivElement>(null);
  useOfficeReferenceHighlight(root, entry.selection);
  const { request } = useOfficeReferencePreview();
  return (
    <>
      <output aria-label="悬停引用">{request?.selection.label}</output>
      <div ref={root}>
        <div data-office-block="p1">原文</div>
      </div>
    </>
  );
}
afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
});

it('counts current-document references, previews without taking focus, locates on click, and clears on close', async () => {
  const onFocus = vi.fn();
  const references = [
    entry,
    { ...entry, selection: { ...entry.selection, documentId: 'other', label: '另一文档' } }
  ];
  render(
    <OfficeReferenceSettingsProvider>
      <Register references={references} onFocus={onFocus} />
      <Preview />
      <OfficeReferenceSettings documentId="doc" />
    </OfficeReferenceSettingsProvider>
  );
  const badge = screen.getByRole('button', { name: '查看 1 处引用' });
  fireEvent.click(badge);
  const card = await screen.findByRole('region', { name: '文档引用' });
  expect(within(card).queryByText('另一文档')).toBeNull();
  const item = within(card).getByRole('button', { name: '报告.docx 第一段' });
  badge.focus();
  fireEvent.mouseEnter(item);
  expect(screen.getByLabelText('悬停引用').textContent).toBe('第一段');
  expect(screen.getByText('原文').classList.contains('office-reference-pulse')).toBe(true);
  expect(document.activeElement).toBe(badge);
  expect(onFocus).not.toHaveBeenCalled();
  fireEvent.mouseLeave(item.closest('ul')!);
  expect(screen.getByText('原文').classList.contains('office-reference-pulse')).toBe(false);
  fireEvent.focus(item);
  fireEvent.keyDown(item, { key: 'Escape' });
  expect(screen.getByLabelText('悬停引用').textContent).toBe('');
  fireEvent.click(badge);
  fireEvent.click(await screen.findByRole('button', { name: '报告.docx 第一段' }));
  expect(onFocus).toHaveBeenCalledExactlyOnceWith(entry.selection);
  expect(screen.getByText('原文').classList.contains('office-reference-pulse')).toBe(false);
});

it('shares a persistent user preference between the card and user settings', async () => {
  const onFocus = vi.fn();
  function Review({ mounted = true }) {
    return (
      <OfficeReferenceSettingsProvider>
        {mounted ? <Register subjectId="owner-a" references={[entry]} onFocus={onFocus} /> : null}
        <OfficeReferenceSettings documentId="doc" />
      </OfficeReferenceSettingsProvider>
    );
  }
  const mounted = render(<Review />);
  fireEvent.click(screen.getByRole('button', { name: '查看 1 处引用' }));
  fireEvent.click(await screen.findByRole('button', { name: '文档操作设置' }));
  fireEvent.mouseDown(screen.getByRole('combobox', { name: '文档操作方式' }));
  fireEvent.click(
    await screen.findByText('直接修改并保存', { selector: '.ant-select-item-option-content' })
  );
  expect(readDocumentOperationMode('owner-a')).toBe('edit');
  expect(readDocumentOperationMode('owner-b')).toBe('suggest');
  mounted.unmount();
  const { container } = render(<DocumentOperationSettings subjectId="owner-a" />);
  expect(screen.getByText('直接修改并保存')).toBeTruthy();
  // Both places render the shared settings row, so the control keeps the host's row style.
  expect(
    container.querySelector(
      '.keeco-appearance-row-panel > .keeco-settings-row .keeco-appearance-select'
    )
  ).toBeTruthy();
});

it('does not report a failed preference write as saved or apply it temporarily', async () => {
  setDocumentOperationMode('analyze', 'owner-a');
  render(<DocumentOperationSettings subjectId="owner-a" />);
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new Error('quota');
  });
  fireEvent.mouseDown(screen.getByRole('combobox'));
  fireEvent.click(
    await screen.findByText('直接修改并保存', { selector: '.ant-select-item-option-content' })
  );
  expect(readDocumentOperationMode('owner-a')).toBe('analyze');
  expect(screen.getByRole('alert').textContent).toContain('设置未保存');
});

it('hides the badge when its composer unregisters', () => {
  const onFocus = vi.fn();
  const references = [entry];
  function Review({ mounted = true }) {
    return (
      <OfficeReferenceSettingsProvider>
        {mounted ? <Register references={references} onFocus={onFocus} /> : null}
        <OfficeReferenceSettings documentId="doc" />
      </OfficeReferenceSettingsProvider>
    );
  }
  const { rerender } = render(<Review />);
  expect(screen.getByRole('button', { name: '查看 1 处引用' })).toBeTruthy();
  rerender(<Review mounted={false} />);
  expect(screen.queryByRole('button', { name: '查看 1 处引用' })).toBeNull();
});
