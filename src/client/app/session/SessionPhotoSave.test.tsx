import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { GalleryViewer } from './SessionImageGallery';
import SessionMessageText from './SessionMessageText';

const device = vi.hoisted(() => ({
  native: true,
  capabilities: vi.fn(),
  perform: vi.fn(),
  preview: vi.fn(),
  read: vi.fn()
}));
vi.mock('../../shared/api/agentAttachments', async (original) => ({
  ...(await original<typeof import('../../shared/api/agentAttachments')>()),
  readAgentAttachmentBlob: device.read
}));
vi.mock('../../shared/api/mobileNativeTransport', () => ({
  hasMobileNativeCarrier: () => device.native
}));
vi.mock('../../shared/api/mobileDevice', () => ({
  mobileDeviceCapabilities: device.capabilities,
  readDeviceImagePreview: device.preview,
  performMobileDeviceAction: device.perform
}));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

const renderGallery = () =>
  render(
    <GalleryViewer
      photos={[{ src: 'blob:photo', caption: 'photo.png', id: 'attachment-a' }]}
      index={0}
      select={() => {}}
      close={() => {}}
    />
  );

it('reads inline pictures and a gallery on the phone without saving or exporting them', async () => {
  const id = '01900000-0000-7000-8000-00000000000';
  const image = (i: number) =>
    `![照片${i}](/api/v1/agent-attachments/download?attachmentId=${id}${i})`;
  const revoke = vi.fn();
  vi.stubGlobal(
    'URL',
    class extends URL {
      static override createObjectURL = () => 'blob:photo';
      static override revokeObjectURL = revoke;
    }
  );
  device.read.mockResolvedValue(new Blob(['photo'], { type: 'image/jpeg' }));
  device.capabilities.mockResolvedValue(['photo.save']);
  const view = render(
    <SessionMessageText text={`原图 ${image(1)}。\n\n${image(2)}\n\n${image(3)}`} />
  );
  await waitFor(() =>
    expect(view.container.querySelectorAll('img[src="blob:photo"]')).toHaveLength(3)
  );
  expect(device.read.mock.calls.map(([key]) => key)).toEqual([id + 1, id + 2, id + 3]);
  fireEvent.click(screen.getByRole('button', { name: '照片2' }));
  await screen.findByRole('dialog', { name: '照片2' });
  fireEvent.click(screen.getByRole('button', { name: '下一张' }));
  await screen.findByRole('img', { name: '照片3' });
  expect(device.perform).not.toHaveBeenCalled();
  view.unmount();
  expect(revoke).toHaveBeenCalledWith('blob:photo');
});

it('only requests native previews on tap and never imports them as attachments', async () => {
  const ref = '24f95f87-71c9-4e27-97ac-069971949f2a';
  const revoke = vi.fn();
  vi.stubGlobal(
    'URL',
    class extends URL {
      static override createObjectURL = () => 'blob:original';
      static override revokeObjectURL = revoke;
    }
  );
  device.preview.mockResolvedValue(new Blob(['photo'], { type: 'image/jpeg' }));
  const path = '图片/样稿 (2).jpg';
  const view = render(
    <SessionMessageText
      text={`![相片](#photo/${ref})\n\n![样稿](#folder/${ref}/${encodeURIComponent(path)})\n\n![越界](#folder/${ref}/..%2Fx.jpg)`}
    />
  );
  expect(device.preview).not.toHaveBeenCalled();
  expect(screen.queryByRole('img')).toBeNull();
  expect(screen.getAllByRole('button')).toHaveLength(2);
  fireEvent.click(screen.getByRole('button', { name: /相片/ }));
  await screen.findByRole('img', { name: '相片' });
  expect(device.preview).toHaveBeenCalledWith('photo.fetch', { ref }, expect.any(AbortSignal));
  fireEvent.click(screen.getByRole('button', { name: /样稿/ }));
  await screen.findByRole('img', { name: '样稿' });
  expect(device.preview).toHaveBeenCalledWith(
    'folder.fetch',
    { ref, path },
    expect.any(AbortSignal)
  );
  expect(device.read).not.toHaveBeenCalled();
  expect(device.perform).not.toHaveBeenCalled();
  view.unmount();
  expect(revoke).toHaveBeenCalledTimes(2);
});

it('offers 保存到相册 and saves the viewed attachment to the album', async () => {
  device.capabilities.mockResolvedValue(['file.export', 'photo.save']);
  device.perform.mockResolvedValue({ status: 'completed' });
  renderGallery();
  const dialog = await screen.findByRole('dialog', { name: 'photo.png' });
  fireEvent.click(await screen.findByRole('button', { name: '保存到相册' }));
  await waitFor(() =>
    expect(device.perform).toHaveBeenCalledWith('photo.save', { attachmentId: 'attachment-a' })
  );
  expect(dialog).toBeTruthy();
});

it('hides 保存到相册 when the device does not report photo.save', async () => {
  device.capabilities.mockResolvedValue(['file.export']);
  renderGallery();
  await screen.findByRole('dialog', { name: 'photo.png' });
  expect(device.capabilities).toHaveBeenCalled();
  expect(screen.queryByRole('button', { name: '保存到相册' })).toBeNull();
});
