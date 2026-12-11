import type { DocumentRevisionMetadata } from '@keeco/document';
// Selection and metadata protocol checks; no model adapter or model calls.
import { expect, it, vi } from 'vitest';
import type { ReviewScope } from '@keeco/plugins/documents';
import { officeEvidenceAuthorizer } from '../packages/execution-plane/src/office-history-context.js';
import { evidenceFixture } from './fixtures/session-evidence.js';

const selection: ReviewScope = {
  documentId: 'document',
  version: 3,
  digest: 'b'.repeat(64),
  format: 'docx',
  blockId: 'p95',
  intent: 'suggest'
};

async function world(current: ReviewScope[] | null) {
  const f = await evidenceFixture();
  const authorize = vi.fn(async () => structuredClone(current));
  const metadata = vi.fn<() => Promise<DocumentRevisionMetadata>>(async () => ({
    actor: { tenantId: 'tenant', userId: 'owner' },
    documentId: 'document',
    version: 2,
    digest: 'a'.repeat(64),
    format: 'docx' as const,
    recordedAt: new Date(0)
  }));
  const access = officeEvidenceAuthorizer(null, { readRevisionMetadata: metadata }, authorize);
  return { ...f, metadata, access };
}

it.each([
  ['a whole-document run', []],
  ['a selection of a later revision', [selection]],
  ['a selection of another document', [{ ...selection, documentId: 'other' }]]
] as const)('reads whole-document history from %s', async (_name, current) => {
  const f = await world(structuredClone(current) as unknown as ReviewScope[]);
  expect(await f.access(f.run, [f.evidence])).toEqual([true]);
});

it('refuses history under a selection once the revision belongs to someone else', async () => {
  const f = await world([selection]);
  f.metadata.mockResolvedValue({
    ...(await f.metadata()),
    actor: { tenantId: 'tenant', userId: 'other' }
  });
  expect(await f.access(f.run, [f.evidence])).toEqual([false]);
});

it('refuses history when the run no longer holds Office authority', async () => {
  const f = await world(null);
  expect(await f.access(f.run, [f.evidence])).toEqual([false]);
  expect(f.metadata).not.toHaveBeenCalled();
});
