import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { KnowledgeDocument } from '@keeco/shared/api/types/knowledge';
import { KnowledgeChunksDrawer } from './KnowledgeChunksDrawer';

vi.mock('@keeco/plugins/knowledge/client/hooks', () => ({
  useKnowledgeChunks: () => ({ data: [], isLoading: false, error: null, refetch: vi.fn() }),
  useAddKnowledgeChunk: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useUpdateKnowledgeChunk: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useDeleteKnowledgeChunk: () => ({ mutateAsync: vi.fn(), isPending: false })
}));

const document: KnowledgeDocument = {
  id: 'doc-1',
  tenantId: 'tenant',
  knowledgeBaseId: 'kb-1',
  name: '产品手册',
  mimeType: 'text/markdown',
  sizeBytes: 1024,
  checksum: 'sha256:0',
  uploaderUserId: 'u1',
  status: 'indexed',
  parseProgress: 100,
  engineDocumentId: 'engine-1',
  createdAt: '2026-11-01T00:00:00Z',
  updatedAt: '2026-12-03T09:30:00Z'
};

afterEach(cleanup);

it('shows when the document was last updated, matching the document list', () => {
  render(
    <KnowledgeChunksDrawer
      scope="self"
      knowledgeBaseId="kb-1"
      document={document}
      canManage={false}
      onClose={() => {}}
    />
  );
  // The document list renders updatedAt as its "modified" column; the drawer
  // must keep that fact instead of dropping it once a document is opened.
  const node = window.document.querySelector('time[datetime="2026-12-03T09:30:00Z"]');
  expect(node).not.toBeNull();
});

it('dates when the document was created, not only when it last changed', () => {
  render(
    <KnowledgeChunksDrawer
      scope="personal"
      knowledgeBaseId="kb-1"
      document={document}
      canManage={false}
      onClose={() => {}}
    />
  );
  // The drawer dates the last update; the document read also returns createdAt,
  // which the header must not drop.
  expect(screen.getByText(/创建于/)).toBeTruthy();
  expect(window.document.querySelector('time[datetime="2026-11-01T00:00:00Z"]')).not.toBeNull();
});

it('shows why a failed document failed, matching the document list', () => {
  render(
    <KnowledgeChunksDrawer
      scope="personal"
      knowledgeBaseId="kb-1"
      document={{ ...document, status: 'failed', error: '解析超时' }}
      canManage={false}
      onClose={() => {}}
    />
  );
  // The document list's status cell shows `status · error`; the drawer must
  // keep the failure reason instead of leaving only the bare status.
  expect(screen.getByText(/解析超时/)).toBeTruthy();
});

it('shows the document size, matching the document list', () => {
  render(
    <KnowledgeChunksDrawer
      scope="personal"
      knowledgeBaseId="kb-1"
      document={document}
      canManage={false}
      onClose={() => {}}
    />
  );
  // The document list renders sizeBytes as its "size" column; the drawer must
  // keep the file size instead of dropping it once a document is opened.
  expect(screen.getByText('1.0 KB')).toBeTruthy();
});
