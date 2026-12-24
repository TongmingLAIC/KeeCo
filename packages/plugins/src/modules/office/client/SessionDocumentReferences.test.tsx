import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { SessionDocumentReference } from '@keeco/contracts';
import { SessionDocumentReferences } from './SessionDocumentReferences';
import {
  OfficeReferenceSettingsProvider,
  useOfficeReferencePreview
} from '@keeco/plugins/documents/client/OfficeReferenceSettings';
const reference = (index: number): SessionDocumentReference => ({
  selection: {
    documentId: `doc-${index}`,
    version: 1,
    digest: 'a'.repeat(64),
    format: 'docx',
    name: `文档${index}.docx`,
    label: `段落${index}`,
    blockId: `p${index}`
  },
  annotations: []
});
afterEach(cleanup);
it('temporarily reveals a hovered hidden reference without expanding the composer', () => {
  const entries = [1, 2, 3, 4, 5].map(reference);
  function PreviewControls() {
    const { show } = useOfficeReferencePreview();
    return (
      <button onMouseEnter={() => show(entries[0]!.selection)} onMouseLeave={() => show()}>
        预览
      </button>
    );
  }
  render(
    <OfficeReferenceSettingsProvider>
      <PreviewControls />
      <SessionDocumentReferences references={entries} onFocus={vi.fn()} onRemove={vi.fn()} />
    </OfficeReferenceSettingsProvider>
  );
  fireEvent.mouseEnter(screen.getByRole('button', { name: '预览' }));
  const target = screen.getByRole('button', { name: '定位引用 文档1.docx · 段落1' });
  expect(target.closest('.office-reference-pulse')).not.toBeNull();
  expect(screen.getAllByRole('button', { name: /^定位引用/ })).toHaveLength(3);
  fireEvent.mouseLeave(screen.getByRole('button', { name: '预览' }));
  expect(screen.queryByRole('button', { name: '定位引用 文档1.docx · 段落1' })).toBeNull();
  expect(screen.getAllByRole('button', { name: /^定位引用/ })).toHaveLength(3);
});
it('keeps references compact with source and removal actions, leaving handling settings to the document', () => {
  const entry = reference(1);
  const onFocus = vi.fn();
  const onRemove = vi.fn();
  render(
    <SessionDocumentReferences
      references={[entry]}
      activeSelection={entry.selection}
      onFocus={onFocus}
      onRemove={onRemove}
    />
  );
  const chip = screen.getByRole('button', { name: '定位引用 文档1.docx · 段落1' });
  expect(chip.textContent).toBe('文档选区');
  expect(screen.queryByRole('combobox')).toBeNull();
  fireEvent.click(chip);
  expect(onFocus).toHaveBeenCalledWith(entry.selection);
  expect(screen.queryByRole('button', { name: /引用设置/ })).toBeNull();
  expect(screen.queryByText('先看建议')).toBeNull();
  const remove = screen.getByRole('button', { name: '移除文档引用 段落1' });
  // Use the shared icon geometry so text-button padding cannot collapse the X.
  expect(remove.classList.contains('keeco-icon-button')).toBe(true);
  expect(remove.title).toBe('移除文档引用 段落1');
  expect(remove.querySelector('svg')).not.toBeNull();
  fireEvent.click(remove);
  expect(onRemove).toHaveBeenCalledWith(entry);
});
it('collapses many references without dropping them and keeps controls disabled during submission', () => {
  const entries = [1, 2, 3, 4, 5].map(reference);
  const onRemove = vi.fn();
  const onFocus = vi.fn();
  render(
    <SessionDocumentReferences
      references={entries}
      disabled
      onFocus={onFocus}
      onRemove={onRemove}
    />
  );
  const region = screen.getByRole('region', { name: '引用的文档范围' });
  expect(within(region).getAllByRole('button', { name: /^定位引用/ })).toHaveLength(3);
  fireEvent.click(screen.getByRole('button', { name: '展开全部 5 项' }));
  expect(within(region).getAllByRole('button', { name: /^定位引用/ })).toHaveLength(5);
  fireEvent.click(screen.getByRole('button', { name: '移除文档引用 段落1' }));
  expect(onRemove).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '定位引用 文档1.docx · 段落1' }));
  expect(onFocus).toHaveBeenCalledWith(entries[0]!.selection);
});

it('shows one shared idea with independently locatable paragraph references', () => {
  const ranges = [1, 2, 3].map((index) => ({
    ...reference(index).selection,
    documentId: 'doc-1',
    name: '文档1.docx',
    startCharacter: 0,
    endCharacter: 3
  }));
  const annotation = {
    id: 'server-note',
    selection: ranges[0]!,
    selections: ranges,
    text: '统一缩短这三段',
    status: 'open' as const,
    createdAt: '2026-10-16T00:00:00.000Z',
    updatedAt: '2026-10-16T00:00:00.000Z'
  };
  const onFocus = vi.fn();
  render(
    <SessionDocumentReferences
      references={ranges.map((selection) => ({ selection, annotations: [annotation] }))}
      onFocus={onFocus}
      onRemove={vi.fn()}
    />
  );
  expect(screen.getAllByText(annotation.text)).toHaveLength(1);
  expect(screen.getByText('3 处引用 · 同一条批注')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '定位引用 文档1.docx · 段落2' }));
  expect(onFocus).toHaveBeenCalledWith(ranges[1]);
});
