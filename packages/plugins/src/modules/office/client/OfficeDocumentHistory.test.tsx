import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { invokeOffice } from '@keeco/plugins/documents/client/api/office';
import { type OfficeDocument } from '@keeco/shared/api/types/office';
import { OfficeDocumentHistory } from './OfficeDocumentHistory';

vi.mock('@keeco/plugins/documents/client/api/office', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@keeco/plugins/documents/client/api/office')>()),
  invokeOffice: vi.fn()
}));
afterEach(cleanup);

function revision(version: number, documentId = 'release-document'): OfficeDocument {
  return {
    documentId,
    version,
    digest: version.toString(16).padStart(64, '0'),
    format: 'docx',
    result: {
      inspect: {
        kind: 'docx',
        blocks: [{ blockId: 'p1', type: 'paragraph', text: `${documentId} 的第 ${version} 版内容` }]
      }
    }
  };
}
beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(invokeOffice).mockImplementation(async (_operation, input) =>
    revision(Number(input.targetVersion), String(input.documentId))
  );
});

it('reads exactly the two selected committed revisions without importing or changing a document', async () => {
  render(<OfficeDocumentHistory document={revision(3)} dirty={true} onClose={() => {}} />);
  expect(await screen.findByText('release-document 的第 2 版内容')).toBeTruthy();
  expect(screen.getByText('release-document 的第 3 版内容')).toBeTruthy();
  expect(
    screen.getByText(
      '这里比较工作稿的自动保存记录，不代表发布新版本；正在编辑的修改仍保留在文档中。'
    )
  ).toBeTruthy();
  expect(vi.mocked(invokeOffice).mock.calls).toEqual([
    ['inspect', { documentId: 'release-document', targetVersion: 2 }],
    ['inspect', { documentId: 'release-document', targetVersion: 3 }]
  ]);
  expect(screen.queryByRole('button', { name: '采纳' })).toBeNull();
});

it('compares a selected older version and does not substitute proposal comparison metadata', async () => {
  vi.mocked(invokeOffice).mockImplementation(async (_operation, input) => {
    const view = revision(Number(input.targetVersion));
    view.result!.inspect!.comparisonBase = revision(2).result!.inspect;
    return view;
  });
  render(<OfficeDocumentHistory document={revision(3)} dirty={false} onClose={() => {}} />);
  await screen.findByText('release-document 的第 2 版内容');
  fireEvent.change(screen.getByRole('spinbutton', { name: '较早记录' }), {
    target: { value: '1' }
  });
  fireEvent.click(screen.getByRole('button', { name: '比较' }));
  expect(screen.queryByText('release-document 的第 2 版内容')).toBeNull();
  expect(await screen.findByText('release-document 的第 1 版内容')).toBeTruthy();
  expect(screen.getByText('release-document 的第 3 版内容')).toBeTruthy();
});

it('keeps the compared pair pinned when the editor discovers a new revision', async () => {
  const view = render(
    <OfficeDocumentHistory document={revision(3)} dirty={false} onClose={() => {}} />
  );
  await screen.findByText('release-document 的第 2 版内容');
  view.rerender(<OfficeDocumentHistory document={revision(4)} dirty={false} onClose={() => {}} />);
  expect(screen.getByText('当前保存记录 #4')).toBeTruthy();
  expect(screen.getByText('保存记录 #2 → #3')).toBeTruthy();
  expect(invokeOffice).toHaveBeenCalledTimes(2);
  fireEvent.click(screen.getByRole('button', { name: '比较最新两次保存' }));
  expect(await screen.findByText('release-document 的第 4 版内容')).toBeTruthy();
  expect(screen.getByText('保存记录 #3 → #4')).toBeTruthy();
});

it('does not display a previous document or a late response after switching documents', async () => {
  let finish: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => {
    finish = resolve;
  });
  vi.mocked(invokeOffice).mockImplementation(async (_operation, input) => {
    if (input.documentId === 'old-document') await gate;
    return revision(Number(input.targetVersion), String(input.documentId));
  });
  const view = render(
    <OfficeDocumentHistory
      document={revision(3, 'old-document')}
      dirty={false}
      onClose={() => {}}
    />
  );
  view.rerender(
    <OfficeDocumentHistory
      document={revision(2, 'new-document')}
      dirty={false}
      onClose={() => {}}
    />
  );
  await screen.findByText('new-document 的第 2 版内容');
  await act(async () => finish?.());
  expect(screen.queryByText(/old-document 的第/)).toBeNull();
  expect(screen.getByText('保存记录 #1 → #2')).toBeTruthy();
});

it.each([
  { documentId: 'another-document' },
  { version: 99 },
  { digest: 'not-a-document-digest' },
  { format: 'pptx' as const },
  { result: {} }
])('rejects an unverifiable revision response: %j', async (override) => {
  vi.mocked(invokeOffice).mockImplementation(async (_operation, input) => ({
    ...revision(Number(input.targetVersion)),
    ...override
  }));
  render(<OfficeDocumentHistory document={revision(3)} dirty={false} onClose={() => {}} />);
  expect(await screen.findByRole('alert')).toBeTruthy();
  expect(screen.queryByText(/release-document 的第/)).toBeNull();
  expect(screen.queryByText('保存记录 #2 → #3')).toBeNull();
});

it('retries failed reads and never needs a mutation to recover the comparison', async () => {
  vi.mocked(invokeOffice).mockRejectedValueOnce(new Error('offline'));
  render(<OfficeDocumentHistory document={revision(3)} dirty={false} onClose={() => {}} />);
  fireEvent.click(await screen.findByRole('button', { name: '重试保存记录对比' }));
  await screen.findByText('保存记录 #2 → #3');
  expect(vi.mocked(invokeOffice).mock.calls.every(([operation]) => operation === 'inspect')).toBe(
    true
  );
});

it('does not read imaginary history for v1 and loads a pair when v2 is committed', async () => {
  const view = render(
    <OfficeDocumentHistory document={revision(1)} dirty={false} onClose={() => {}} />
  );
  expect(screen.getByText('当前只有一条保存记录。')).toBeTruthy();
  expect(invokeOffice).not.toHaveBeenCalled();
  view.rerender(<OfficeDocumentHistory document={revision(2)} dirty={false} onClose={() => {}} />);
  await screen.findByText('保存记录 #1 → #2');
  expect(vi.mocked(invokeOffice).mock.calls.map(([, input]) => input.targetVersion)).toEqual([
    1, 2
  ]);
});

it('rejects a reversed pair before issuing any additional reads', async () => {
  render(<OfficeDocumentHistory document={revision(3)} dirty={false} onClose={() => {}} />);
  await screen.findByText('保存记录 #2 → #3');
  fireEvent.change(screen.getByRole('spinbutton', { name: '较晚记录' }), {
    target: { value: '2' }
  });
  fireEvent.click(screen.getByRole('button', { name: '比较' }));
  expect(screen.getByRole('alert').textContent).toContain('较早记录应更早');
  expect(invokeOffice).toHaveBeenCalledTimes(2);
});

it('closes with Escape from inside the comparison', async () => {
  const onClose = vi.fn();
  render(<OfficeDocumentHistory document={revision(2)} dirty={false} onClose={onClose} />);
  await waitFor(() =>
    expect(screen.getByRole('spinbutton', { name: '较早记录' })).toBe(document.activeElement)
  );
  fireEvent.keyDown(screen.getByRole('spinbutton', { name: '较早记录' }), { key: 'Escape' });
  expect(onClose).toHaveBeenCalledOnce();
});

it('compares the last saves across writers, including earlier ungrouped history', async () => {
  const document = revision(9);
  document.result!.collaborationVersions = [
    { first: 2, last: 5, author: 'agent' },
    { first: 6, last: 7, author: 'human' },
    { first: 8, last: 9, author: 'agent' }
  ];
  const { rerender } = render(
    <OfficeDocumentHistory document={document} dirty={false} onClose={() => {}} />
  );
  expect(await screen.findByText('保存记录 #3 → #4')).toBeTruthy();
  expect(screen.getByText('当前保存记录 #4')).toBeTruthy();
  expect(vi.mocked(invokeOffice).mock.calls.map(([, input]) => input.targetVersion)).toEqual([
    7, 9
  ]);
  document.result!.collaborationVersions[2]!.last = 10;
  rerender(
    <OfficeDocumentHistory
      document={{ ...document, version: 10 }}
      dirty={false}
      onClose={() => {}}
    />
  );
  expect(await screen.findByText('release-document 的第 10 版内容')).toBeTruthy();
  expect(screen.getByText('当前保存记录 #4')).toBeTruthy();
});

it('treats successive saves from a single writing turn as one version', () => {
  const document = revision(8);
  document.result!.collaborationVersions = [{ first: 1, last: 8, author: 'agent' }];
  render(<OfficeDocumentHistory document={document} dirty={false} onClose={() => {}} />);
  expect(screen.getByText('当前只有一条保存记录。')).toBeTruthy();
  expect(invokeOffice).not.toHaveBeenCalled();
});
