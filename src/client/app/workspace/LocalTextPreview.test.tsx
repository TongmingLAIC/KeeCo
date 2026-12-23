import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { App } from '@keeco/components/basic';
import * as api from '@keeco/shared/api/client';
import * as attachments from '@keeco/shared/api/agentAttachments';
import { ApiError } from '@keeco/shared/api/errors';
import { FILE_CATALOG_CHANGED } from '@keeco/shared/host/fileCatalogEvents';
import { FilePreviewContent } from './FilePreviewContent';
import { LocalTextPreview } from './LocalTextPreview';
import * as presentation from '@keeco/shared/hooks/useFileReadOnlyPresentation';

vi.mock('@keeco/components/advanced/CodeEditor', () => ({
  default: ({ value, onChange }: { value: string; onChange: (text: string) => void }) => (
    <textarea value={value} onChange={(event) => onChange(event.target.value)} />
  )
}));
const file = {
  kind: 'attachment' as const,
  id: '019bd00f-13e0-7565-93a8-93b6663fd25a',
  name: 'notes.txt',
  localFile: true as const,
  localOnly: true as const,
  mediaType: 'text/plain',
  sizeBytes: 6,
  version: null
};
const detail = { ...file, preview: 'a\r\nb\r\n', localDigest: '1'.repeat(64) };
const props = { onClose: vi.fn(), onFailure: vi.fn() };
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it('uses only the supplied original for an authorized device edit and reload', async () => {
  vi.spyOn(presentation, 'useFileReadOnlyPresentation').mockReturnValue(true);
  const query = vi.spyOn(api, 'apiQuery');
  const request = vi.spyOn(api, 'apiRequest');
  const read = vi.spyOn(attachments, 'readCatalogAttachmentBlob');
  const original = {
    load: vi.fn().mockResolvedValue({ ...detail, preview: 'device' }),
    save: vi.fn().mockResolvedValue({ localDigest: '2'.repeat(64), sizeBytes: 3 })
  };
  render(<LocalTextPreview entry={detail} original={original} />);
  await screen.findByText('a b');
  fireEvent.click(screen.getByRole('button', { name: '编辑源文件' }));
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'new' } });
  fireEvent.click(screen.getByRole('button', { name: '保存' }));
  await screen.findByText('new');
  expect(original.save).toHaveBeenCalledWith(detail.localDigest, 'new', expect.any(AbortSignal));
  fireEvent.click(screen.getByRole('button', { name: '重新读取文件' }));
  await screen.findByText('device');
  expect(query).not.toHaveBeenCalled();
  expect(request).not.toHaveBeenCalled();
  expect(read).not.toHaveBeenCalled();
});

it('restores a local tab from the catalog and saves the original with its current digest and line endings', async () => {
  const read = vi.spyOn(api, 'apiQuery').mockResolvedValue(detail);
  const old = vi.spyOn(attachments, 'readAgentAttachmentBlob');
  const next = '2'.repeat(64);
  const save = vi
    .spyOn(api, 'apiRequest')
    .mockResolvedValue({ id: file.id, localDigest: next, sizeBytes: 8 });
  const changed = vi.fn();
  window.addEventListener(FILE_CATALOG_CHANGED, changed, { once: true });
  render(<FilePreviewContent entry={file} {...props} />);
  await screen.findByText('a b');
  expect(read).toHaveBeenCalledWith('/api/v1/files/entry', {
    query: { kind: 'attachment', id: file.id },
    signal: expect.any(AbortSignal)
  });
  fireEvent.click(screen.getByRole('button', { name: '编辑源文件' }));
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'a\nnew\n' } });
  fireEvent.keyDown(screen.getByRole('textbox'), { key: 's', metaKey: true });
  await screen.findByText('a new');
  expect(save).toHaveBeenCalledWith('/api/v1/files/local-content', {
    method: 'POST',
    body: { id: file.id, expectedDigest: detail.localDigest, text: 'a\r\nnew\r\n' },
    signal: expect.any(AbortSignal)
  });
  expect(changed).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole('button', { name: '编辑源文件' }));
  fireEvent.change(screen.getByRole('textbox'), { target: { value: '' } });
  fireEvent.click(screen.getByRole('button', { name: '保存' }));
  await waitFor(() => expect(screen.queryByRole('textbox')).toBeNull());
  expect(save).toHaveBeenLastCalledWith(
    '/api/v1/files/local-content',
    expect.objectContaining({ body: { id: file.id, expectedDigest: next, text: '' } })
  );
  expect(old).not.toHaveBeenCalled();
});

it('keeps the draft and confirms before replacing it with a changed local file', async () => {
  vi.spyOn(api, 'apiRequest').mockRejectedValue(new ApiError(409, 'changed'));
  const read = vi
    .spyOn(api, 'apiQuery')
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValue({ ...detail, preview: 'disk' });
  const guard = vi.fn();
  render(
    <App>
      <FilePreviewContent entry={detail} registerCloseGuard={guard} {...props} />
    </App>
  );
  await screen.findByText('a b');
  fireEvent.click(screen.getByRole('button', { name: '编辑源文件' }));
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'draft' } });
  expect(guard).toHaveBeenLastCalledWith(expect.any(Function));
  fireEvent.click(screen.getByRole('button', { name: '保存' }));
  await screen.findByText('存在冲突，草稿已保留');
  expect(screen.getByDisplayValue('draft')).toBeTruthy();
  for (const attempt of [1, 2]) {
    fireEvent.click(screen.getByRole('button', { name: '重新读取文件' }));
    fireEvent.click((await screen.findAllByRole('button', { name: '放弃修改' })).at(-1)!);
    await waitFor(() => expect(read).toHaveBeenCalledTimes(attempt));
    if (attempt === 1) {
      await screen.findByText('offline');
      expect(screen.getByDisplayValue('draft')).toBeTruthy();
    }
  }
  await screen.findByText('disk');
  expect(guard).toHaveBeenLastCalledWith(undefined);
});

it('does not offer editing when the local file is read-only or the source is paired', async () => {
  const { rerender } = render(
    <FilePreviewContent entry={{ ...file, preview: 'original' }} {...props} />
  );
  await screen.findByText('original');
  expect(screen.queryByRole('button', { name: '编辑源文件' })).toBeNull();
  rerender(
    <FilePreviewContent entry={detail} readBlob={async () => new Blob(['paired'])} {...props} />
  );
  await screen.findByText('paired');
  expect(screen.queryByRole('button', { name: '编辑源文件' })).toBeNull();
});
