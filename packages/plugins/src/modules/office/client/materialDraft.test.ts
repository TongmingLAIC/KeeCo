import { beforeEach, expect, it, vi } from 'vitest';
import type { FileEntry } from '@keeco/shared/api/types/files';
import { makeMaterialDraft, prepareMaterialDraft, selectDraftSources } from './materialDraft';

const entry = vi.hoisted(() => vi.fn());
const office = vi.hoisted(() => vi.fn());
const original = vi.hoisted(() => vi.fn());
vi.mock('@keeco/shared/api', () => ({ apiQuery: entry, apiRequest: original }));
vi.mock('./api/office', () => ({ invokeOffice: office }));

const file: FileEntry = {
  kind: 'document',
  id: 'notes',
  name: '巡检.md',
  mediaType: 'text/markdown',
  version: 4
};
const template = {
  templateId: 'report',
  revisionId: 'r2',
  format: 'docx' as const,
  name: '巡检报告'
};
const source = {
  documentId: file.id,
  version: 4,
  digest: 'a'.repeat(64),
  format: 'markdown',
  result: { inspect: { characterCount: 18432, text: 'first window' } }
};
const output = {
  documentId: 'output',
  version: 1,
  digest: 'b'.repeat(64),
  format: 'docx',
  name: '成稿.docx'
};

beforeEach(() => {
  entry.mockReset();
  office.mockReset();
  original.mockReset();
});

it('keeps the full text range and template revision pinned, and reuses the output creation key on retry', async () => {
  entry.mockResolvedValue(file);
  office.mockResolvedValueOnce(source);
  const sources = await selectDraftSources([file]);
  const draft = makeMaterialDraft(template, '成稿', sources, 'person');
  expect(office.mock.calls.map(([op]) => op)).toEqual(['inspect']);
  office.mockRejectedValueOnce(new Error('response interrupted')).mockResolvedValueOnce(output);
  await expect(prepareMaterialDraft(draft)).rejects.toThrow('response interrupted');
  const sent = await prepareMaterialDraft(draft);
  expect(office.mock.calls[1]).toEqual(office.mock.calls[2]);
  expect(office.mock.calls[2]?.slice(0, 3)).toEqual([
    'create',
    { title: '成稿', format: 'docx', template: { templateId: 'report', revisionId: 'r2' } },
    draft.key
  ]);
  expect(
    sent.references.map((r) => [r.selection.documentId, r.selection.version, r.intent])
  ).toEqual([
    ['notes', 4, 'analyze'],
    ['output', 1, 'edit']
  ]);
  expect(sent.references[0]?.selection).toMatchObject({
    startCharacter: 0,
    endCharacter: 18432,
    digest: source.digest
  });
});

it('refuses a new output when a selected source changed while the composer was open', async () => {
  entry.mockResolvedValueOnce(file).mockResolvedValueOnce({ ...file, version: 5 });
  office.mockResolvedValueOnce(source);
  const draft = makeMaterialDraft(template, '成稿', await selectDraftSources([file]), 'person');
  await expect(prepareMaterialDraft(draft)).rejects.toThrow('已更新');
  expect(office).toHaveBeenCalledTimes(1);
});

it('submits a catalog attachment by its immutable published ID alongside an editable destination', async () => {
  const attachment = {
    ...file,
    id: 'legacy-alias',
    kind: 'attachment' as const,
    version: null,
    artifactId: 'original-bytes',
    sizeBytes: 32
  };
  entry.mockResolvedValue(attachment);
  office.mockResolvedValue(output);
  const draft = makeMaterialDraft(
    template,
    '成稿',
    await selectDraftSources([attachment]),
    'person'
  );
  const sent = await prepareMaterialDraft(draft);
  expect(sent.attachments.map((a) => a.fileId)).toEqual(['original-bytes']);
  expect(sent.references.map((r) => r.selection.documentId)).toEqual(['output']);
  expect(original).not.toHaveBeenCalled();
});

it('references a live catalog file at send time and never falls back to its older publication', async () => {
  const local: FileEntry = {
    ...file,
    kind: 'attachment',
    version: null,
    localFile: true,
    sizeBytes: 3
  };
  entry.mockResolvedValue(local);
  const sources = await selectDraftSources([local]);
  expect(original).not.toHaveBeenCalled();
  const draft = makeMaterialDraft(template, '成稿', sources, 'person');
  original.mockRejectedValueOnce(new Error('denied'));
  await expect(prepareMaterialDraft(draft)).rejects.toThrow('denied');
  expect(original).toHaveBeenCalledWith('/api/v1/files/local-reference', {
    method: 'POST',
    body: { id: local.id },
    signal: undefined
  });
  entry.mockResolvedValueOnce({ ...local, localFile: undefined });
  await expect(prepareMaterialDraft(draft)).rejects.toThrow('已更新');
  entry.mockResolvedValueOnce({ ...local, localOnly: true });
  await expect(selectDraftSources([local])).rejects.toThrow('已更新');
  expect(original).toHaveBeenCalledTimes(1);
  expect(office).not.toHaveBeenCalled();
  original.mockResolvedValue({
    id: 'live',
    name: 'new.md',
    mediaType: 'text/markdown',
    sizeBytes: 42
  });
  office.mockResolvedValue(output);
  expect((await prepareMaterialDraft(draft)).attachments).toEqual([
    { fileId: 'live', name: 'new.md', mimeType: 'text/markdown', sizeBytes: 42 }
  ]);
});
