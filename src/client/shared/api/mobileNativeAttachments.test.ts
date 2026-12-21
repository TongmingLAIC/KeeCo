import { describe, expect, it, vi } from 'vitest';
import type { MobileNativeBridge } from '@keeco/contracts/mobile-native-bridge';
import { mobileNativeAttachmentResponse } from './mobileNativeAttachments';
import { encodeBase64Text } from '@keeco/contracts/base64';
const id = '019a0000-0000-7000-8000-000000000001';
const fixture = (handler: (op: string, payload: Record<string, unknown>) => unknown) => {
  const request = vi.fn(handler);
  return { request, bridge: { request } as unknown as MobileNativeBridge };
};
describe('native attachment transport', () => {
  it('uploads byte-exact chunks and uses the owner result', async () => {
    const bytes = new Uint8Array(70000).fill(37);
    const form = new FormData();
    form.append('file', new File([bytes], 'recording.webm', { type: 'audio/webm' }));
    const { bridge, request } = fixture((op) =>
      op === 'attachment.begin'
        ? { uploadId: id }
        : op === 'attachment.commit'
          ? { id, sizeBytes: bytes.length }
          : { receivedBytes: 1 }
    );
    const response = await mobileNativeAttachmentResponse(
      bridge,
      'POST',
      '/api/self/v1/agent-attachments',
      new URLSearchParams(),
      form
    );
    expect(await response!.json()).toEqual({ id, sizeBytes: 70000 });
    expect(
      request.mock.calls.filter(([op]) => op === 'attachment.append').map(([, p]) => p.offset)
    ).toEqual([0, 65536]);
    expect(request.mock.calls.find(([op]) => op === 'attachment.append')![1].data).toBe(
      encodeBase64Text(bytes.slice(0, 65536))
    );
  });
  it('cancels an uncommitted upload after an owner refusal', async () => {
    const form = new FormData();
    form.append('file', new File(['record'], 'recording.webm'));
    const { bridge, request } = fixture((op) =>
      op === 'attachment.begin'
        ? { uploadId: id }
        : op === 'attachment.append'
          ? { ok: false, status: 403, message: '无权访问' }
          : {}
    );
    expect(
      (await mobileNativeAttachmentResponse(
        bridge,
        'POST',
        '/api/self/v1/agent-attachments',
        new URLSearchParams(),
        form
      ))!.status
    ).toBe(403);
    expect(request.mock.calls.at(-1)![0]).toBe('attachment.cancel');
  });
  it('streams stored bytes and releases the native reader', async () => {
    const bytes = new Uint8Array([1, 2, 3]);
    const { bridge, request } = fixture((op) =>
      op === 'attachment.read.open'
        ? { readId: id, sizeBytes: 3, mediaType: 'audio/webm' }
        : op === 'attachment.read'
          ? { offset: 0, nextOffset: 3, done: true, data: encodeBase64Text(bytes) }
          : {}
    );
    const response = await mobileNativeAttachmentResponse(
      bridge,
      'GET',
      '/api/self/v1/agent-attachments/download',
      new URLSearchParams({ attachmentId: id }),
      undefined
    );
    expect(new Uint8Array(await response!.arrayBuffer())).toEqual(bytes);
    expect(request.mock.calls.at(-1)![0]).toBe('attachment.read.close');
  });
  it('rejects an incomplete read instead of yielding a successful truncated attachment', async () => {
    const { bridge, request } = fixture((op) =>
      op === 'attachment.read.open'
        ? { readId: id, sizeBytes: 3, mediaType: 'audio/webm' }
        : op === 'attachment.read'
          ? { offset: 0, nextOffset: 0, done: true, data: '' }
          : {}
    );
    const response = await mobileNativeAttachmentResponse(
      bridge,
      'GET',
      '/api/self/v1/agent-attachments/download',
      new URLSearchParams({ attachmentId: id }),
      undefined
    );
    await expect(response!.arrayBuffer()).rejects.toThrow('不完整');
    expect(request.mock.calls.at(-1)![0]).toBe('attachment.read.close');
  });
});

it.each([
  ['text/plain', 'ready', 'ready', false],
  ['image/png', 'failed', 'failed', false],
  ['application/pdf', 'ready', 'not_required', true]
])(
  'uses the host verdict and metadata for %s, not a MIME guess',
  async (mediaType, status, textExtractionStatus, nativeInputReady) => {
    const metadata = {
      artifactId: id,
      digest: 'digest',
      mediaType,
      name: '文档',
      status,
      textExtractionStatus,
      nativeInputReady,
      storedCharacters: 1234,
      extractedCharacters: 2345,
      truncated: true
    };
    const { bridge, request } = fixture(() => metadata);
    const result = await mobileNativeAttachmentResponse(
      bridge,
      'GET',
      '/api/self/v1/agent-attachments/detail',
      new URLSearchParams({ attachmentId: id }),
      undefined
    );
    expect(request.mock.calls[0]?.[0]).toBe('attachment.metadata');
    expect(await result?.json()).toEqual({ ...metadata, id, contentDigest: 'digest' });
  }
);

it('does not admit an image with missing or unbound metadata', async () => {
  for (const metadata of [
    { artifactId: id, mediaType: 'image/png' },
    { artifactId: 'other', status: 'ready' }
  ]) {
    const { bridge } = fixture(() => metadata);
    const response = await mobileNativeAttachmentResponse(
      bridge,
      'GET',
      '/api/self/v1/agent-attachments/detail',
      new URLSearchParams({ attachmentId: id }),
      undefined
    );
    expect(response?.status).toBe(503);
  }
});
