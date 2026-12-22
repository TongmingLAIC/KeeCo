import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { SessionDocumentReference } from '@keeco/contracts';
import type { OfficeModificationAnnotation, OfficeSelection } from '@keeco/shared/api/types/office';
import {
  invokeOffice,
  listOfficeProposals,
  prepareOfficeAnnotation
} from '@keeco/plugins/documents/client/api/office';
import {
  OfficeConversationReview,
  OfficePreviewDock,
  OfficePreviewProvider,
  useOfficePreview
} from './OfficePreview';
import { useOfficeReferenceSettings } from './OfficeReferenceSettings';

vi.mock('@keeco/plugins/documents/client/api/office', async (original) => ({
  ...(await original<typeof import('@keeco/plugins/documents/client/api/office')>()),
  invokeOffice: vi.fn(),
  fetchOfficeCapabilities: vi.fn(async () => ({})),
  listOfficeProposals: vi.fn(),
  prepareOfficeAnnotation: vi.fn()
}));
vi.mock('./officeUI/surfaces', () => ({ OfficeWordSurface: () => null }));

const target: OfficeSelection = {
  name: '方案.docx',
  label: '起始日期',
  documentId: 'report',
  format: 'docx',
  version: 3,
  digest: 'a'.repeat(64),
  blockId: 'intro',
  startCharacter: 4,
  endCharacter: 8
};
const original: OfficeModificationAnnotation = {
  id: 'original',
  selection: target,
  text: '请补充日期',
  status: 'open',
  createdAt: '2026-04-01T00:00:00.000Z',
  updatedAt: '2026-04-01T00:00:00.000Z'
};
const empty: SessionDocumentReference[] = [];
function Session({
  references = empty,
  note = original
}: {
  references?: SessionDocumentReference[];
  note?: OfficeModificationAnnotation;
}) {
  const office = useOfficePreview();
  useOfficeReferenceSettings({ references, onFocus: office.focusOfficeSelection });
  return (
    <>
      <button
        onClick={() => {
          office.setOfficeCollaborationId('project');
          office.restoreOfficeCollaborationState?.(target.documentId, {
            annotations: [note],
            submitted: []
          });
          void office.openOfficePreview({ name: target.name, documentId: target.documentId });
        }}
      >
        打开方案
      </button>
      <OfficeConversationReview />
      <OfficePreviewDock />
      <output data-testid="draft">{JSON.stringify(office.officeAgentRequest?.references)}</output>
      <output data-testid="annotations">{office.officeModificationAnnotations.length}</output>
    </>
  );
}

beforeEach(() => {
  localStorage.clear();
  vi.resetAllMocks();
  let rejected = false;
  vi.mocked(invokeOffice).mockImplementation(async (op) => {
    if (op === 'reject') rejected = true;
    return {
      documentId: target.documentId,
      version: target.version,
      digest: target.digest,
      format: 'docx',
      result: {
        inspect: {
          kind: 'docx',
          blocks: [{ blockId: 'intro', type: 'paragraph', text: '请核对下起始日期' }]
        }
      }
    };
  });
  vi.mocked(listOfficeProposals).mockImplementation(async () =>
    rejected
      ? []
      : [
          {
            proposalId: 'dates',
            proposalDigest: 'd'.repeat(64),
            status: 'pending',
            baseVersion: 3,
            reviewScopes: [
              { ...target, reviewAnnotations: [{ id: original.id, updatedAt: original.updatedAt }] }
            ]
          }
        ]
  );
  vi.mocked(prepareOfficeAnnotation).mockImplementation(async (selection, text) => ({
    ...original,
    id: 'new',
    selection,
    text
  }));
});
afterEach(cleanup);
async function start(props: Parameters<typeof Session>[0] = {}) {
  render(
    <OfficePreviewProvider>
      <Session {...props} />
    </OfficePreviewProvider>
  );
  fireEvent.click(screen.getByRole('button', { name: '打开方案' }));
  fireEvent.click(await screen.findByRole('button', { name: '要求调整' }));
  fireEvent.change(await screen.findByRole('textbox', { name: '调整意见' }), {
    target: { value: '保留原文里的年份' }
  });
  return screen.getByRole('button', { name: '退回并加入草稿' }) as HTMLButtonElement;
}

it('returns the pending proposal with the original and new comments on the same draft range', async () => {
  const submit = await start();
  expect(screen.getByText(original.text)).toBeTruthy();
  expect(screen.getByTestId('draft').textContent).toBe('');
  fireEvent.click(submit);
  await waitFor(() => expect(screen.getByTestId('annotations').textContent).toBe('2'));
  expect(JSON.parse(screen.getByTestId('draft').textContent!)).toEqual([
    {
      selection: target,
      annotations: [original, { ...original, id: 'new', text: '保留原文里的年份' }]
    }
  ]);
  expect(
    vi
      .mocked(invokeOffice)
      .mock.calls.map(([op]) => op)
      .filter((op) => op !== 'inspect')
  ).toEqual(['reject']);
});

it('preserves feedback on a failed draft preparation and permits retry without an early rejection', async () => {
  vi.mocked(prepareOfficeAnnotation).mockRejectedValueOnce(new Error('offline'));
  const submit = await start();
  fireEvent.click(submit);
  await screen.findByText(/未能核对批注/);
  expect((screen.getByRole('textbox', { name: '调整意见' }) as HTMLTextAreaElement).value).toBe(
    '保留原文里的年份'
  );
  expect(vi.mocked(invokeOffice).mock.calls.some(([op]) => op === 'reject')).toBe(false);
  const retry = await screen.findByRole<HTMLButtonElement>('button', {
    name: '退回并加入草稿',
    busy: false
  });
  expect(retry.disabled).toBe(false);
  fireEvent.click(retry);
  expect(prepareOfficeAnnotation).toHaveBeenCalledTimes(2);
  await waitFor(() => expect(screen.getByTestId('annotations').textContent).toBe('2'));
});

it('keeps the draft if returning the proposal cannot be confirmed', async () => {
  const submit = await start();
  vi.mocked(invokeOffice).mockRejectedValue(new Error('offline'));
  fireEvent.click(submit);
  await screen.findByText(/退回结果待核实/);
  expect(screen.getByTestId('draft').textContent).toContain('保留原文里的年份');
  expect(screen.getByTestId('annotations').textContent).toBe('2');
});

it('does not stage a widened selection or reject the proposal', async () => {
  const submit = await start();
  vi.mocked(prepareOfficeAnnotation).mockResolvedValueOnce({
    ...original,
    id: 'new',
    text: '保留原文里的年份',
    selections: [target, { ...target, blockId: 'other' }]
  });
  fireEvent.click(submit);
  await screen.findByText(/未能核对批注/);
  expect(screen.getByTestId('draft').textContent).toBe('');
  expect(vi.mocked(invokeOffice).mock.calls.some(([op]) => op === 'reject')).toBe(false);
});

it.each([
  { note: { ...original, updatedAt: '2026-04-02T00:00:00.000Z' } },
  { references: [{ selection: target, intent: 'analyze' as const, annotations: [] }] },
  { references: [{ selection: target, annotations: [{ ...original, id: 'different' }] }] },
  {
    references: Array.from({ length: 16 }, (_, i) => ({
      selection: { ...target, blockId: String(i) },
      annotations: []
    }))
  }
])(
  'protects changed comments, read-only references and existing draft content (%#)',
  async (props) => {
    const submit = await start(props);
    expect(submit.disabled).toBe(true);
    expect(prepareOfficeAnnotation).not.toHaveBeenCalled();
    expect(screen.getByTestId('draft').textContent).toBe('');
  }
);
