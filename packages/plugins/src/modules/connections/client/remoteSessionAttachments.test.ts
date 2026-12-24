import { beforeEach, expect, it, vi } from 'vitest';
import { createRemoteSessionAttachments } from './remoteSessionAttachments';
import type { RemoteSessionTarget } from './peerSessionRequest';
const calls = vi.hoisted(() => ({ request: vi.fn(), upload: vi.fn(), action: vi.fn() }));
vi.mock('@keeco/shared/api', async (original) => ({
  ...(await original<object>()),
  apiCommand: calls.request
}));
vi.mock('@keeco/shared/api/agentAttachments', () => ({
  uploadAgentAttachment: calls.upload,
  getAgentAttachment: vi.fn(),
  readAgentAttachmentBlob: vi.fn()
}));
vi.mock('@keeco/shared/api/mobileDevice', () => ({ performMobileDeviceAction: calls.action }));
const target = {
  pairingId: 'pairing',
  grantId: 'grant',
  deviceId: 'device',
  sessionId: 'session'
} as RemoteSessionTarget;
beforeEach(() => {
  vi.resetAllMocks();
  calls.request.mockImplementation(async (_url: string, request: { path: string }) => ({
    status: 200,
    body: request.path.endsWith('/detail')
      ? { id: 'remote-photo', name: 'photo.png', mediaType: 'image/png', sizeBytes: 3 }
      : { offset: 0, nextOffset: 3, sizeBytes: 3, done: true, data: 'cG5n' }
  }));
  calls.upload.mockResolvedValue({ id: 'local-photo' });
  calls.action.mockResolvedValue({ status: 'completed' });
});
it('reads the paired attachment through its grant, imports it locally, then saves the local ID', async () => {
  await createRemoteSessionAttachments(target).savePhoto('remote-photo');
  expect(calls.request).toHaveBeenCalledWith(
    '/api/v1/connectors/devices/lan/sessions-request',
    expect.objectContaining({
      pairingId: 'pairing',
      grantId: 'grant',
      targetDeviceId: 'device',
      sessionId: 'session',
      body: { attachmentId: 'remote-photo', offset: 0 }
    }),
    { signal: undefined }
  );
  const file = calls.upload.mock.calls[0]![0] as File;
  expect(file.name).toBe('photo.png');
  expect(file.type).toBe('image/png');
  expect(file.size).toBe(3);
  expect(calls.action).toHaveBeenCalledExactlyOnceWith('photo.save', {
    attachmentId: 'local-photo'
  });
});
it('does not call the native photo action when authorization or local import fails', async () => {
  calls.request.mockResolvedValueOnce({
    status: 403,
    body: { error: { message: 'grant revoked' } }
  });
  await expect(createRemoteSessionAttachments(target).savePhoto('remote-photo')).rejects.toThrow(
    'grant revoked'
  );
  expect(calls.upload).not.toHaveBeenCalled();
  expect(calls.action).not.toHaveBeenCalled();
  calls.upload.mockRejectedValueOnce(new Error('local import failed'));
  await expect(createRemoteSessionAttachments(target).savePhoto('remote-photo')).rejects.toThrow(
    'local import failed'
  );
  expect(calls.action).not.toHaveBeenCalled();
});
