import { expect, it, vi } from 'vitest';
import { ArtifactService, InMemoryArtifactMetaStore, InMemoryBlobStore } from '@keeco/artifacts';
import { PortableDocumentHostAttachments } from '@keeco/execution-plane/portable';
import { newEntityId } from '@keeco/ids';
import type { MobileDeviceAction } from '@keeco/contracts/mobile-device';
import {
  importDeviceSelection,
  type NativeDeviceReply
} from '../apps/mobile/host/device-selection.js';

const file = { name: 'same.txt', sizeBytes: 2, mediaType: 'text/plain' };
const pair = [file, { ...file, sizeBytes: 4 }];
function setup() {
  const meta = new InMemoryArtifactMetaStore();
  const artifacts = new ArtifactService(meta, new InMemoryBlobStore());
  const attachments = new PortableDocumentHostAttachments(artifacts, meta);
  const actor = { tenantId: newEntityId(), userId: newEntityId() };
  const read = vi.fn((offset: number) =>
    Buffer.from('ab1234')
      .subarray(offset, offset + 3)
      .toString('base64')
  );
  const authorize = vi.fn(async () => {});
  const receive = (
    reply: Omit<NativeDeviceReply, 'status'>,
    action: MobileDeviceAction = 'share.receive'
  ) =>
    importDeviceSelection(
      { attachments, artifacts },
      actor,
      newEntityId(),
      action,
      { status: 'completed', ...reply },
      (type) => type === 'text/plain',
      read,
      authorize
    );
  return { receive, read, authorize, attachments, actor };
}

it('preserves order and bytes for equal names sharing a transport chunk, with an optional caption', async () => {
  const { receive, actor, attachments } = setup();
  const data = { text: 'project notes' };
  const { attachmentIds, data: caption } = await receive({ files: pair, data });
  expect(caption).toEqual(data);
  expect(new Set(attachmentIds).size).toBe(2);
  const read = async (id: string) =>
    Buffer.from((await attachments.read(actor, id)).content).toString();
  expect(await Promise.all(attachmentIds!.map(read))).toEqual(['ab', '1234']);
  expect(await receive({ data })).toEqual({ status: 'completed', data });
  expect(await receive({ files: [{ ...file, sizeBytes: 6 }], data })).toEqual({
    status: 'completed',
    attachmentIds: [expect.any(String)],
    data
  });
});

it('rejects malformed or oversized selections before fetching any bytes', async () => {
  const { receive, read } = setup();
  for (const files of [
    [],
    Array(9).fill(file),
    [file, { ...file, sizeBytes: 16 * 1024 * 1024 }],
    [file, { ...file, sizeBytes: 0 }],
    [file, { ...file, mediaType: 'text/html' }],
    [{ ...file, sizeBytes: 1.5 }],
    [{ ...file, name: '  ' }]
  ])
    await expect(receive({ files })).rejects.toThrow();
  await expect(receive({ files: pair, data: { text: 'x'.repeat(8001) } })).rejects.toThrow();
  await expect(receive({ files: pair, ...file })).rejects.toThrow();
  await expect(
    receive({ files: pair, data: { text: 'unexpected' } }, 'file.pick')
  ).rejects.toThrow();
  await expect(receive({ files: pair }, 'camera.capture')).rejects.toThrow();
  expect(read).not.toHaveBeenCalled();
});

it('publishes nothing on short reads and retires the entire batch if authority expires during import', async () => {
  const { receive, authorize, read, attachments, actor } = setup();
  const publish = vi.spyOn(attachments, 'publish');
  read.mockReturnValueOnce('YQ==').mockReturnValueOnce('');
  await expect(receive({ files: pair })).rejects.toThrow('device_incomplete');
  expect(publish).not.toHaveBeenCalled();
  authorize
    .mockResolvedValueOnce(undefined)
    .mockResolvedValueOnce(undefined)
    .mockRejectedValueOnce(new Error('account changed'));
  await expect(receive({ files: pair })).rejects.toThrow('account changed');
  expect(publish).toHaveBeenCalledTimes(2);
  for (const call of publish.mock.calls)
    expect(await attachments.find(actor, call[1].id)).toBeNull();
});
