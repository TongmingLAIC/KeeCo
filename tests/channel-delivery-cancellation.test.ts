import { expect, it, vi } from 'vitest';
import { ConfirmedDeliveryRejection } from '@keeco/channels';
import { channelRequestJson } from '@keeco/channels/delivery';

it('honors the caller abort before dispatching a channel request', async () => {
  const fetch = vi.fn(async () => Response.json({ code: 0 }));
  vi.stubGlobal('fetch', fetch);
  try {
    const controller = new AbortController();
    controller.abort();
    await expect(
      channelRequestJson('https://channel.example.test', { signal: controller.signal })
    ).rejects.toBeInstanceOf(ConfirmedDeliveryRejection);
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});

it('propagates caller cancellation once the send is in flight', async () => {
  const controller = new AbortController();
  const fetch = vi.fn<typeof globalThis.fetch>(async (_url, options) => {
    controller.abort();
    options?.signal?.throwIfAborted();
    return Response.json({ code: 0 });
  });
  vi.stubGlobal('fetch', fetch);
  try {
    const send = channelRequestJson('https://channel.example.test', { signal: controller.signal });
    await expect(send).rejects.toThrow('delivery_failed');
    await expect(send).rejects.not.toBeInstanceOf(ConfirmedDeliveryRejection);
    expect(fetch).toHaveBeenCalledOnce();
  } finally {
    vi.unstubAllGlobals();
  }
});
