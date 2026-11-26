import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { GalleryViewer } from './SessionImageGallery';

const device = vi.hoisted(() => ({ native: true, capabilities: vi.fn(), perform: vi.fn() }));
vi.mock('../../shared/api/mobileNativeTransport', () => ({
  hasMobileNativeCarrier: () => device.native
}));
vi.mock('../../shared/api/mobileDevice', () => ({
  mobileDeviceCapabilities: device.capabilities,
  performMobileDeviceAction: device.perform
}));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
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
