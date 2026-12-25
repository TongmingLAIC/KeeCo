import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { FilePreviewTab } from './FilePreviewTab';
import { SessionTabs } from '../session/SessionTabs';
import {
  downloadAgentAttachment,
  downloadCatalogAttachment,
  readCatalogAttachmentBlob,
  readAgentAttachmentBlob
} from '../../shared/api/agentAttachments';

vi.mock('../../shared/api/agentAttachments', () => ({
  downloadAgentAttachment: vi.fn(async () => {}),
  downloadCatalogAttachment: vi.fn(async () => {}),
  readCatalogAttachmentBlob: vi.fn(async () => new Blob(['original contents'])),
  readAgentAttachmentBlob: vi.fn(async () => new Blob(['hello']))
}));
const mobile = vi.hoisted(() => ({ native: false, capabilities: vi.fn(), perform: vi.fn() }));
vi.mock('@keeco/shared/api/mobileNativeTransport', () => ({
  hasMobileNativeCarrier: () => mobile.native
}));
vi.mock('@keeco/shared/api/mobileDevice', () => ({
  mobileDeviceCapabilities: mobile.capabilities,
  performMobileDeviceAction: mobile.perform
}));
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  mobile.native = false;
});

it('keeps local file previews and downloads on the original even with a publication ID', async () => {
  const entry = {
    kind: 'attachment' as const,
    id: 'file',
    localFile: true as const,
    name: 'large.txt',
    mediaType: 'text/plain',
    sizeBytes: 2 * 1024 * 1024,
    version: null
  };
  const toolbar = document.createElement('div');
  render(<FilePreviewTab entry={entry} actionsContainer={toolbar} onClose={vi.fn()} />);
  await screen.findByText('original contents');
  expect(readCatalogAttachmentBlob).toHaveBeenCalledWith(
    entry,
    expect.any(AbortSignal),
    4 * 1024 * 1024
  );
  const download = await screen.findByRole('button', { name: '下载文件' });
  expect(toolbar.childElementCount).toBe(0);
  fireEvent.click(download);
  await waitFor(() =>
    expect(downloadCatalogAttachment).toHaveBeenCalledWith(entry, expect.any(AbortSignal))
  );
  expect(readAgentAttachmentBlob).not.toHaveBeenCalled();
  expect(downloadAgentAttachment).not.toHaveBeenCalled();
});

it('offers the file owner’s download instead of retrying an unsupported format', async () => {
  render(
    <FilePreviewTab
      entry={{
        kind: 'attachment',
        id: 'binary',
        name: 'archive.zip',
        mediaType: 'application/zip',
        sizeBytes: 3,
        version: null
      }}
      actionsContainer={null}
      onClose={vi.fn()}
    />
  );
  fireEvent.click(await screen.findByRole('button', { name: '下载附件' }));
  expect(screen.queryByRole('button', { name: '重试文件预览' })).toBeNull();
  expect(readAgentAttachmentBlob).not.toHaveBeenCalled();
  await waitFor(() =>
    expect(downloadAgentAttachment).toHaveBeenCalledWith(
      'binary',
      'archive.zip',
      expect.any(AbortSignal)
    )
  );
});

it('retries a failed preview without closing its file tab', async () => {
  vi.mocked(readAgentAttachmentBlob).mockRejectedValueOnce(new Error('offline'));
  render(
    <FilePreviewTab
      entry={{
        kind: 'attachment',
        id: 'retry',
        name: 'retry.txt',
        mediaType: 'text/plain',
        version: null,
        updatedAt: '',
        sizeBytes: 5
      }}
      actionsContainer={null}
      onClose={() => {
        throw new Error('must keep the tab open');
      }}
    />
  );
  fireEvent.click(await screen.findByRole('button', { name: '重试文件预览' }));
  await screen.findByText('hello');
});

it('shares ordinary file actions outside the tab bar and hides inactive file actions', async () => {
  const entry = {
    kind: 'attachment' as const,
    id: 'attachment',
    name: 'notes.txt',
    mediaType: 'text/plain',
    version: null,
    updatedAt: '2026-10-13T00:00:00Z',
    sizeBytes: 5
  };
  const props = {
    tabs: [
      { key: 'file', kind: 'file' as const, title: entry.name, entry },
      { key: 'goals', kind: 'goals' as const, title: '目标与续行' }
    ],
    active: 'file',
    full: false,
    onSelect: vi.fn(),
    onClose: vi.fn(),
    onHide: vi.fn(),
    onToggleFull: vi.fn(),
    documentPane: null,
    renderTab: (tab: { key: string }, actionsContainer: HTMLElement | null) =>
      tab.key === 'file' ? (
        <FilePreviewTab entry={entry} actionsContainer={actionsContainer} onClose={() => {}} />
      ) : null
  };
  const { rerender } = render(<SessionTabs {...props} />);
  await screen.findByText('hello');
  expect(screen.queryByRole('heading', { name: entry.name })).toBeNull();
  expect(screen.getAllByText(entry.name)).toHaveLength(1);
  const actions = await screen.findByRole('toolbar', { name: '文件操作' });
  expect(actions.closest('.keeco-editor-tab-header')).toBeNull();
  expect(screen.queryByRole('button', { name: '更多文件操作' })).toBeNull();
  fireEvent.click(await screen.findByRole('button', { name: '下载附件' }));
  await waitFor(() =>
    expect(downloadAgentAttachment).toHaveBeenCalledWith(
      'attachment',
      'notes.txt',
      expect.any(AbortSignal)
    )
  );
  rerender(<SessionTabs {...props} active="goals" />);
  expect(screen.queryByRole('button', { name: '下载附件' })).toBeNull();
  rerender(<SessionTabs {...props} />);
  expect(readAgentAttachmentBlob).toHaveBeenCalledTimes(1);
});

it('offers 转发文件 on the mobile carrier and shares the exported attachment', async () => {
  mobile.native = true;
  mobile.capabilities.mockResolvedValue(['file.share']);
  mobile.perform.mockResolvedValue({ status: 'completed' });
  const entry = {
    kind: 'attachment' as const,
    id: 'attachment',
    name: 'notes.txt',
    mediaType: 'text/plain',
    version: null,
    updatedAt: '2026-10-13T00:00:00Z',
    sizeBytes: 5
  };
  const props = {
    tabs: [{ key: 'file', kind: 'file' as const, title: entry.name, entry }],
    active: 'file',
    full: false,
    onSelect: vi.fn(),
    onClose: vi.fn(),
    onHide: vi.fn(),
    onToggleFull: vi.fn(),
    documentPane: null,
    renderTab: (tab: { key: string }, actionsContainer: HTMLElement | null) =>
      tab.key === 'file' ? (
        <FilePreviewTab entry={entry} actionsContainer={actionsContainer} onClose={() => {}} />
      ) : null
  };
  render(<SessionTabs {...props} />);
  await screen.findByText('hello');
  // Capability discovery drives the share button; it is not shown until the
  // device reports file.share.
  const share = await screen.findByRole('button', { name: '转发文件' });
  fireEvent.click(share);
  await waitFor(() =>
    expect(mobile.perform).toHaveBeenCalledWith(
      'file.share',
      { attachmentId: 'attachment' },
      expect.any(AbortSignal)
    )
  );
});
