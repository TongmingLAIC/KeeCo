import { afterEach, expect, it, vi } from 'vitest';
import { MobileNativeSpeechClient } from './mobileNativeSpeech';
import type { MobileNativeBridgeCarrier } from '@keeco/contracts/mobile-native-bridge';

const mock = vi.hoisted(() => ({
  carrier: {} as object,
  request: vi.fn(),
  describe: vi.fn(async () => ({
    description: { capabilities: { verified_mobile_runtime: true } }
  }))
}));
vi.mock('@keeco/contracts/mobile-native-bridge', () => ({
  createMobileNativeBridge: () => ({ request: mock.request, describe: mock.describe }),
  readNativeBridgeCarrier: () => mock.carrier
}));
afterEach(() => {
  vi.clearAllMocks();
  vi.useRealTimers();
});

it('serializes PCM before stop and delivers the real host tail before closing', async () => {
  vi.useFakeTimers();
  let finished = false;
  mock.request.mockImplementation(async (op: string) => {
    if (op === 'speech.open') return { streamId: 'host-stream' };
    if (op === 'speech.finish') finished = true;
    if (op === 'speech.poll')
      return { events: finished ? [{ type: 'final', text: '尾句' }, { type: 'ended' }] : [] };
    return {};
  });
  const onEvent = vi.fn();
  const client = new MobileNativeSpeechClient(
    mock.carrier as MobileNativeBridgeCarrier,
    onEvent,
    'connected/resource'
  );
  await client.open();
  client.sendAudio(new Int16Array([1, 2]));
  client.stop();
  await vi.advanceTimersByTimeAsync(200);
  expect(
    mock.request.mock.calls.map((call) => call[0]).filter((op) => op !== 'speech.poll')
  ).toEqual(['speech.open', 'speech.send', 'speech.finish', 'speech.close']);
  expect(onEvent.mock.calls.map((call) => call[0])).toEqual([
    { type: 'ready' },
    { type: 'final', text: '尾句' },
    { type: 'ended' }
  ]);
  expect(mock.request.mock.calls.find((call) => call[0] === 'speech.send')?.[1]).toEqual({
    streamId: 'host-stream',
    pcmBase64: 'AQACAA=='
  });
});

it('closes a late host stream after the user cancels opening it', async () => {
  let opened!: (result: unknown) => void;
  mock.request.mockImplementation((op: string) =>
    op === 'speech.open'
      ? new Promise((resolve) => {
          opened = resolve;
        })
      : Promise.resolve({})
  );
  const client = new MobileNativeSpeechClient(
    mock.carrier as MobileNativeBridgeCarrier,
    vi.fn(),
    'connected/resource'
  );
  const opening = client.open();
  await Promise.resolve();
  await Promise.resolve();
  client.close();
  await expect(opening).rejects.toThrow('已取消');
  opened({ streamId: 'late-host-stream' });
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  expect(mock.request).toHaveBeenCalledWith('speech.close', { streamId: 'late-host-stream' });
});

it('names a native bridge failure in the UI language instead of its English detail', async () => {
  mock.request.mockRejectedValueOnce(
    Object.assign(new Error('the native carrier failed to answer the request'), {
      code: 'mobile_bridge_transport_failed'
    })
  );
  const client = new MobileNativeSpeechClient(
    mock.carrier as MobileNativeBridgeCarrier,
    vi.fn(),
    'connected/resource'
  );
  const error = await client.open().catch((cause: unknown) => cause);
  expect(error).toBeInstanceOf(Error);
  expect((error as Error).message).not.toContain('native carrier');
  expect((error as Error).message).not.toContain('mobile_bridge_');
});

it('does not continue sending audio after the native carrier changes', async () => {
  mock.request.mockImplementation(async (op: string) =>
    op === 'speech.open' ? { streamId: 'host-stream' } : { events: [] }
  );
  const onEvent = vi.fn();
  const carrier = mock.carrier;
  const client = new MobileNativeSpeechClient(
    carrier as MobileNativeBridgeCarrier,
    onEvent,
    'connected/resource'
  );
  await client.open();
  mock.carrier = {};
  client.sendAudio(new Int16Array([1]));
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  expect(mock.request.mock.calls.some((call) => call[0] === 'speech.send')).toBe(false);
  client.close();
  mock.carrier = carrier;
});
