import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  SessionAttachment,
  SessionAttachmentGroup,
  SessionAttachmentPreview
} from './SessionAttachment';
import { FileOpenProvider } from '../../shared/pluginUI/fileNavigation';
import { ApiError } from '../../shared/api/errors';
import * as sessionAccess from './SessionAccess';
import * as remoteAttachments from '../plugins/sessionTransport';
import * as mobileDevice from '../../shared/api/mobileDevice';
import * as nativeTransport from '../../shared/api/mobileNativeTransport';
import { SessionMediaFile } from './SessionMedia';
const api = vi.hoisted(() => ({ read: vi.fn(), blob: vi.fn(), download: vi.fn() }));
vi.mock('../../shared/api/agentAttachments', () => ({
  getAgentAttachment: api.read,
  readAgentAttachmentBlob: api.blob,
  downloadAgentAttachment: api.download
}));
vi.mock('@keeco/plugins/documents/client/OfficePreview', () => ({
  useOfficePreview: () => ({ officeWorkspaceAvailable: false, openOfficePreview: vi.fn() }),
  OfficePreviewSurface: ({
    attachmentId,
    name,
    onClose
  }: {
    attachmentId: string;
    name: string;
    onClose: () => void;
  }) => (
    <div data-testid="office-preview">
      {attachmentId} / {name}
      <button onClick={onClose}>关闭文档预览</button>
    </div>
  )
}));
const createObjectURL = vi.fn();
beforeEach(() => {
  createObjectURL.mockReturnValue('blob:attachment');
  api.download.mockResolvedValue(undefined);
  Object.assign(URL, { createObjectURL, revokeObjectURL: vi.fn() });
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.restoreAllMocks();
});
describe('Session attachment preview', () => {
  it('refreshes local images when returning from an editor even if the size did not change', async () => {
    const photo = {
      id: 'photo',
      name: 'photo.png',
      mediaType: 'image/png',
      sizeBytes: 3,
      originalFile: true
    };
    api.read
      .mockResolvedValueOnce({ ...photo, contentDigest: 'sha256:' + 'b'.repeat(64) })
      .mockResolvedValueOnce({ ...photo, contentDigest: 'sha256:' + 'c'.repeat(64) });
    api.blob.mockResolvedValueOnce(new Blob(['one'])).mockResolvedValueOnce(new Blob(['two']));
    createObjectURL.mockReturnValueOnce('blob:first').mockReturnValueOnce('blob:latest');
    render(
      <SessionAttachment
        attachmentId="photo"
        expectedContent={{ mediaType: 'image/png', sizeBytes: 2, contentDigest: 'a'.repeat(64) }}
      />
    );
    const button = await screen.findByRole('button', { name: 'photo.png' });
    await waitFor(() =>
      expect(button.querySelector('img')?.getAttribute('src')).toBe('blob:first')
    );
    fireEvent(window, new Event('focus'));
    await waitFor(() =>
      expect(button.querySelector('img')?.getAttribute('src')).toBe('blob:latest')
    );
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:first');
  });

  it('browses uploaded images in message order across a document that still opens in the workspace', async () => {
    const photo = (id: string) => ({
      id,
      name: id + '.png',
      mediaType: 'image/png',
      sizeBytes: 10
    });
    let finishFirst!: () => void;
    const first = new Promise<ReturnType<typeof photo>>((resolve) => {
      finishFirst = () => resolve(photo('one'));
    });
    const documentFile = {
      id: 'doc',
      name: '周报.pdf',
      mediaType: 'application/pdf',
      sizeBytes: 30
    };
    api.read.mockImplementation((id: string) =>
      id === 'one' ? first : Promise.resolve(id === 'doc' ? documentFile : photo(id))
    );
    api.blob.mockResolvedValue(new Blob(['png']));
    const openFile = vi.fn(() => true);
    render(
      <FileOpenProvider openFile={openFile}>
        <SessionAttachmentGroup ids={['one', 'doc', 'two']} />
      </FileOpenProvider>
    );
    await screen.findByRole('button', { name: 'two.png' });
    finishFirst();
    const initial = await screen.findByRole('button', { name: 'one.png' });
    await waitFor(() => expect(initial.classList.contains('sess-gallery-tile')).toBe(true));
    fireEvent.click(initial);
    await screen.findByRole('dialog', { name: 'one.png' });
    fireEvent.click(screen.getByRole('button', { name: '下一张' }));
    expect(screen.getByRole('dialog', { name: 'two.png' })).toBeTruthy();
    expect(screen.getByRole('link', { name: '下载原图' }).getAttribute('download')).toBe('two.png');
    fireEvent.click(screen.getByRole('button', { name: /Close|关闭/ }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    fireEvent.click(screen.getByRole('button', { name: '周报.pdf' }));
    expect(openFile).toHaveBeenCalledOnce();
    expect(openFile).toHaveBeenCalledWith(expect.objectContaining({ id: 'doc' }));
  });
  it('reads a large native gallery original on demand and exports the selected local attachment', async () => {
    vi.spyOn(nativeTransport, 'hasMobileNativeCarrier').mockReturnValue(true);
    const small = new Blob(['png'], { type: 'image/png' });
    const large = new Blob([new Uint8Array(5 * 1024 * 1024)], { type: 'image/png' });
    api.read.mockImplementation(async (id: string) => ({
      id,
      name: id + '.png',
      mediaType: 'image/png',
      sizeBytes: id === 'large' ? large.size : small.size
    }));
    api.blob.mockImplementation(async (id: string) => (id === 'large' ? large : small));
    createObjectURL.mockImplementation((blob: Blob) => 'blob:' + blob.size);
    const deviceAction = vi
      .spyOn(mobileDevice, 'performMobileDeviceAction')
      .mockRejectedValueOnce(new Error('无法导出原图'))
      .mockResolvedValue({ status: 'completed' });
    render(<SessionAttachmentGroup ids={['small', 'large']} />);
    const first = await screen.findByRole('button', { name: 'small.png' });
    await waitFor(() => expect(first.querySelector('img')).toBeTruthy());
    fireEvent.click(first);
    await screen.findByRole('dialog', { name: 'small.png' });
    expect(api.blob.mock.calls.some(([id]) => id === 'large')).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: '下一张' }));
    expect((await screen.findByRole('img', { name: 'large.png' })).getAttribute('src')).toBe(
      'blob:' + large.size
    );
    const download = screen.getByRole('button', { name: '下载原图' });
    fireEvent.click(download);
    expect((await screen.findByRole('alert')).textContent).toBe('无法导出原图');
    fireEvent.click(download);
    await waitFor(() =>
      expect(deviceAction).toHaveBeenLastCalledWith('file.export', { attachmentId: 'large' })
    );
    fireEvent.click(screen.getByRole('button', { name: '上一张' }));
    await screen.findByRole('dialog', { name: 'small.png' });
    fireEvent.click(screen.getByRole('button', { name: '下载原图' }));
    await waitFor(() =>
      expect(deviceAction).toHaveBeenLastCalledWith('file.export', { attachmentId: 'small' })
    );
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:' + large.size);
    expect(api.download).not.toHaveBeenCalled();
  });
  it('loads paired media on demand, retries a failed read and releases it on replacement', async () => {
    const target = { pairingId: 'pair', grantId: 'grant', deviceId: 'peer', sessionId: 'chat' };
    vi.spyOn(sessionAccess, 'useRemoteSession').mockReturnValue(target);
    const transport = remoteAttachments.createRemoteSessionAttachments(target);
    const read = vi
      .spyOn(transport, 'readBlob')
      .mockRejectedValueOnce(new Error('读取失败'))
      .mockResolvedValue(new Blob(['audio'], { type: 'audio/wav' }));
    vi.spyOn(remoteAttachments, 'createRemoteSessionAttachments').mockReturnValue(transport);
    const media = { artifactId: 'recording', mediaType: 'audio/wav' };
    const view = render(<SessionMediaFile media={media} title="播报" />);
    expect(read).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '加载播放' }));
    fireEvent.click(await screen.findByRole('button', { name: '重试' }));
    await screen.findByRole('button', { name: '播放音频：播报' });
    expect(read).toHaveBeenCalledTimes(2);
    expect(view.container.querySelector('audio')?.autoplay).toBe(true);
    view.rerender(
      <SessionMediaFile media={{ ...media, artifactId: 'other' }} title="另一份播报" />
    );
    expect(screen.getByRole('button', { name: '加载播放' })).toBeTruthy();
    expect(read).toHaveBeenCalledTimes(2);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:attachment');
  });
  it('keeps pending input in its preview dialog even inside a file workspace', async () => {
    const openFile = vi.fn(() => true);
    const onClose = vi.fn();
    api.blob.mockResolvedValue(new Blob(['image bytes']));
    render(
      <FileOpenProvider openFile={openFile}>
        <SessionAttachmentPreview
          purpose="input"
          attachment={{
            id: 'input-image',
            name: 'input.png',
            mediaType: 'image/png',
            sizeBytes: 11,
            contentDigest: 'a'.repeat(64),
            extractedCharacters: 0,
            truncated: false,
            createdAt: '2026-10-31T00:00:00Z',
            status: 'ready'
          }}
          onClose={onClose}
        />
      </FileOpenProvider>
    );
    expect(await screen.findByRole('img', { name: 'input.png' })).toBeTruthy();
    expect(openFile).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: /下载|转发|相册/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Close|关闭/ }));
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(api.download).not.toHaveBeenCalled();
  });
  it('opens the existing Office surface with the server-returned attachment identity', async () => {
    api.read.mockResolvedValue({
      id: 'attachment-1',
      name: 'source.docx',
      mediaType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      sizeBytes: 100,
      status: 'ready'
    });
    render(<SessionAttachment attachmentId="attachment-1" />);
    fireEvent.click(await screen.findByRole('button', { name: 'source.docx' }));
    expect((await screen.findByTestId('office-preview')).textContent).toContain(
      'attachment-1 / source.docx'
    );
    fireEvent.click(screen.getByRole('button', { name: '关闭文档预览' }));
    await waitFor(() => expect(screen.queryByTestId('office-preview')).toBeNull());
  });
  it('shows an image attachment as a thumbnail and previews it in the page', async () => {
    api.read.mockResolvedValue({
      id: 'image-1',
      name: 'screen.png',
      mediaType: 'image/png',
      sizeBytes: 2048,
      status: 'ready'
    });
    api.blob.mockResolvedValue(new Blob(['png']));
    render(<SessionAttachment attachmentId="image-1" />);
    const chip = await screen.findByRole('button', { name: 'screen.png' });
    await waitFor(() =>
      expect(chip.querySelector('img')?.getAttribute('src')).toBe('blob:attachment')
    );
    fireEvent.click(chip);
    expect((await screen.findByRole('img', { name: 'screen.png' })).getAttribute('src')).toBe(
      'blob:attachment'
    );
    expect(api.download).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '下载附件' }));
    await waitFor(() =>
      expect(api.download).toHaveBeenCalledWith('image-1', 'screen.png', expect.any(AbortSignal))
    );
  });
  it('opens HTML through the same document owner as Office so editing and rendering share a revision', async () => {
    api.read.mockResolvedValue({
      id: 'page-1',
      name: 'page.html',
      mediaType: 'text/html',
      sizeBytes: 64,
      status: 'ready'
    });
    api.blob.mockResolvedValue(new Blob(['<h1>Uploaded</h1><script>window.x=1</script>']));
    render(<SessionAttachment attachmentId="page-1" />);
    fireEvent.click(await screen.findByRole('button', { name: 'page.html' }));
    expect((await screen.findByTestId('office-preview')).textContent).toContain(
      'page-1 / page.html'
    );
    expect(api.blob).not.toHaveBeenCalled();
  });
  it('skips oversized image bytes and offers the original for download', async () => {
    api.read.mockResolvedValue({
      id: 'big-1',
      name: 'huge.png',
      mediaType: 'image/png',
      sizeBytes: 50 * 1024 * 1024,
      status: 'ready'
    });
    render(<SessionAttachment attachmentId="big-1" />);
    fireEvent.click(await screen.findByRole('button', { name: 'huge.png' }));
    expect(await screen.findByText(/文件超过当前预览大小限制/)).toBeTruthy();
    expect(api.blob).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '下载附件' }));
    await waitFor(() =>
      expect(api.download).toHaveBeenCalledWith('big-1', 'huge.png', expect.any(AbortSignal))
    );
  });
  it('rejects an image that differs from the stored render receipt before reading its bytes', async () => {
    api.read.mockResolvedValue({
      id: 'preview',
      mediaType: 'image/png',
      sizeBytes: 48,
      contentDigest: 'sha256:' + 'b'.repeat(64)
    });
    render(
      <SessionAttachment
        attachmentId="preview"
        expectedContent={{ mediaType: 'image/png', sizeBytes: 48, contentDigest: 'a'.repeat(64) }}
      />
    );
    expect(
      (await screen.findByRole('button', { name: '附件不可读取' })).hasAttribute('disabled')
    ).toBe(true);
    expect(api.blob).not.toHaveBeenCalled();
  });
  it('reports inaccessible originals without offering a stale thumbnail', async () => {
    api.read.mockRejectedValue(new ApiError(409, 'changed'));
    render(<SessionAttachment attachmentId="original" />);
    expect(
      (
        await screen.findByRole('button', { name: '无法读取原文件，请检查文件位置和访问权限。' })
      ).hasAttribute('disabled')
    ).toBe(true);
    expect(api.blob).not.toHaveBeenCalled();
  });
  it('does not invent a filename or expose a preview after an unauthorized read', async () => {
    api.read.mockRejectedValue(new Error('403'));
    render(<SessionAttachment attachmentId="private-attachment" />);
    expect(
      (await screen.findByRole('button', { name: '附件不可读取' })).hasAttribute('disabled')
    ).toBe(true);
    await waitFor(() => expect(screen.queryByTestId('office-preview')).toBeNull());
  });
});

it('hands attachments to the same workspace file opener without creating a second dialog', async () => {
  api.read.mockResolvedValue({
    id: 'document-attachment',
    name: '报告.docx',
    mediaType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    sizeBytes: 12
  });
  const openFile = vi.fn(() => true);
  render(
    <FileOpenProvider openFile={openFile}>
      <SessionAttachment attachmentId="document-attachment" />
    </FileOpenProvider>
  );
  fireEvent.click(await screen.findByRole('button', { name: '报告.docx' }));
  expect(openFile).toHaveBeenCalledWith(
    expect.objectContaining({ id: 'document-attachment', kind: 'attachment', name: '报告.docx' })
  );
  expect(screen.queryByRole('dialog')).toBeNull();
});
