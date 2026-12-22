import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { ProjectMaterialView } from '@keeco/contracts';
import { ProjectReferencePreview } from './ProjectReferencePreview';

const material: ProjectMaterialView = {
  id: 'reference',
  projectId: 'project',
  kind: 'document',
  documentId: 'document',
  title: '需求.md',
  format: 'markdown',
  pinnedVersion: 2,
  pinnedDigest: `sha256:${'a'.repeat(64)}`,
  lifecycle: 'active',
  source: 'current',
  currentVersion: 2,
  addedAt: '2026-11-05T00:00:00.000Z',
  removedAt: null
};

vi.mock('./useProjectReferences', () => ({
  useProjectReferences: () => ({
    references: [material],
    active: true,
    error: undefined,
    retry: () => {}
  })
}));
vi.mock('./readProjectReference', () => ({
  readProjectReference: async () => ({
    documentId: material.documentId,
    version: material.pinnedVersion,
    digest: 'a'.repeat(64),
    format: 'markdown',
    result: { inspect: { text: '正文' } }
  })
}));

afterEach(cleanup);

it('shows when the pinned reference was added, matching the reference list', async () => {
  render(<ProjectReferencePreview projectId="project" materialId="reference" />);
  await screen.findByText('正文');
  // The reference list dates each entry ("加入于 …"); the opened preview must not
  // drop the same addedAt, or the reader loses when the version was pinned.
  expect(screen.getByText(/加入于/)).toBeTruthy();
  expect(document.querySelector('time[datetime="2026-11-05T00:00:00.000Z"]')).not.toBeNull();
});
