import type { ComponentProps } from 'react';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { OfficeDocumentEditor } from './OfficeDocumentEditor';
import { OfficePreviewProvider, OfficePreviewSurface, useOfficePreview } from './OfficePreview';
import type { OfficeModificationAnnotation, OfficeSelection } from '@keeco/shared/api/types/office';

let editor: ComponentProps<typeof OfficeDocumentEditor>;
vi.mock('./OfficeDocumentEditor', () => ({
  OfficeDocumentEditor: (props: ComponentProps<typeof OfficeDocumentEditor>) => {
    editor = props;
    return <div>{props.name}</div>;
  }
}));
afterEach(() => {
  cleanup();
  window.localStorage.clear();
});
const ranges: OfficeSelection[] = [0, 1, 2].map((index) => ({
  documentId: 'document',
  version: 3,
  digest: 'a'.repeat(64),
  format: 'docx',
  name: '报告.docx',
  label: `第${index + 1}段`,
  blockId: `p${index}`,
  startCharacter: index ? 0 : 2,
  endCharacter: 5
}));
const note: OfficeModificationAnnotation = {
  id: 'server-note',
  selection: ranges[0]!,
  selections: ranges,
  text: '统一精简',
  status: 'open',
  createdAt: '2026-10-16T00:00:00.000Z',
  updatedAt: '2026-10-16T00:00:00.000Z'
};

it('retains a grouped note until every sealed range is accepted, including after restoring partial progress', async () => {
  let office!: ReturnType<typeof useOfficePreview>;
  function Harness() {
    office = useOfficePreview();
    return <OfficePreviewSurface documentId="document" name="报告.docx" onClose={() => {}} />;
  }
  render(
    <OfficePreviewProvider>
      <Harness />
    </OfficePreviewProvider>
  );
  await screen.findByText('报告.docx');
  act(() => office.setOfficeCollaborationId('test-group'));
  act(() =>
    office.restoreOfficeCollaborationState!('document', { annotations: [note], submitted: [] })
  );
  act(() => editor.onRequestAgentEdits!(ranges, [note]));
  expect(office.officeAgentRequest!.references.map((reference) => reference.annotations)).toEqual([
    [note],
    [note],
    [note]
  ]);
  act(() => office.snapshotOfficeReviewAnnotations(office.officeAgentRequest!.references));
  const scope = (index: number) => ({
    documentId: 'document',
    baseVersion: 3,
    reviewScopes: [
      { ...ranges[index]!, reviewAnnotations: [{ id: note.id, updatedAt: note.updatedAt }] }
    ]
  });
  act(() => {
    expect(editor.onConfirmModificationAnnotations!(scope(0))).toEqual({
      resolved: 0,
      retained: 1
    });
  });
  expect(office.officeModificationAnnotations[0]!.status).toBe('open');
  const persisted = office.getOfficeCollaborationState!('document');
  expect(persisted.submitted[0]!.remainingSelections).toEqual(ranges.slice(1));
  act(() => office.restoreOfficeCollaborationState!('document', persisted));
  act(() => {
    expect(editor.onConfirmModificationAnnotations!(scope(1))).toEqual({
      resolved: 0,
      retained: 1
    });
  });
  act(() => {
    expect(editor.onConfirmModificationAnnotations!(scope(2))).toEqual({
      resolved: 1,
      retained: 0
    });
  });
  await waitFor(() => expect(office.officeModificationAnnotations[0]!.status).toBe('resolved'));
  expect(office.getOfficeCollaborationState!('document').submitted).toEqual([]);
});

it('keeps an edited group open when an older sealed proposal is accepted', async () => {
  let office!: ReturnType<typeof useOfficePreview>;
  function Harness() {
    office = useOfficePreview();
    return <OfficePreviewSurface documentId="document" name="报告.docx" onClose={() => {}} />;
  }
  render(
    <OfficePreviewProvider>
      <Harness />
    </OfficePreviewProvider>
  );
  await screen.findByText('报告.docx');
  act(() => office.setOfficeCollaborationId('test-group-edited'));
  act(() =>
    office.restoreOfficeCollaborationState!('document', { annotations: [note], submitted: [] })
  );
  act(() =>
    office.snapshotOfficeReviewAnnotations(
      ranges.map((selection) => ({ selection, annotations: [note] }))
    )
  );
  act(() => office.updateOfficeModificationAnnotation(note.id, '新增保留数字的要求'));
  act(() => {
    expect(
      editor.onConfirmModificationAnnotations!({
        documentId: 'document',
        baseVersion: 3,
        reviewScopes: ranges.map((range) => ({
          ...range,
          reviewAnnotations: [{ id: note.id, updatedAt: note.updatedAt }]
        }))
      })
    ).toEqual({ resolved: 0, retained: 1 });
  });
  expect(office.officeModificationAnnotations[0]!.status).toBe('open');
  expect(office.officeModificationAnnotations[0]!.text).toBe('新增保留数字的要求');
});
