import { afterEach, expect, it, vi } from 'vitest';
const response = vi.hoisted(() => vi.fn());
vi.mock('@keeco/shared/api', async () => ({
  ...(await vi.importActual<typeof import('@keeco/shared/api')>('@keeco/shared/api')),
  apiResponse: response
}));
import { streamSessionEvents } from './sessionApi';
afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

it('expires a half-open request so the session hook can reconnect', async () => {
  vi.useFakeTimers();
  let connection!: AbortSignal;
  response.mockImplementation((_path, options) => {
    connection = options.signal;
    return new Promise((_, reject) =>
      connection.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
    );
  });
  const result = streamSessionEvents(
    'session',
    'cursor',
    { onEnvelope: vi.fn() },
    new AbortController().signal
  ).catch((error: unknown) => error);
  await vi.advanceTimersByTimeAsync(45001);
  expect(connection.aborted).toBe(true);
  expect(await result).toBeInstanceOf(DOMException);
});

it('keeps a healthy heartbeat stream and releases its reader after silence', async () => {
  vi.useFakeTimers();
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  const cancel = vi.fn();
  response.mockImplementation(async (_path, options) => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        stream = controller;
        options.signal.addEventListener('abort', () =>
          controller.error(new DOMException('aborted', 'AbortError'))
        );
      },
      cancel
    });
    return { ok: true, body };
  });
  const onEnvelope = vi.fn();
  const pending = streamSessionEvents(
    'session',
    'cursor',
    { onEnvelope },
    new AbortController().signal
  );
  await vi.advanceTimersByTimeAsync(30000);
  stream.enqueue(
    new TextEncoder().encode('event: session\ndata: {"kind":"heartbeat","at":"now"}\n\n')
  );
  await vi.advanceTimersByTimeAsync(30000);
  expect(onEnvelope).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(16000);
  await pending;
});

it('delivers complete preview frames before a tab can suspend its stream', async () => {
  vi.useFakeTimers();
  const session = new AbortController();
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  response.mockResolvedValue({
    ok: true,
    body: new ReadableStream<Uint8Array>({
      start(controller) {
        stream = controller;
      }
    })
  });
  const onEnvelope = vi.fn();
  const pending = streamSessionEvents('session', 'cursor', { onEnvelope }, session.signal);
  for (const chunkIndex of [0, 1]) {
    const data = JSON.stringify({ kind: 'preview', frame: { chunkIndex } });
    stream.enqueue(new TextEncoder().encode('event: session\ndata: ' + data + '\n\n'));
    await vi.advanceTimersByTimeAsync(10);
  }
  session.abort();
  stream.close();
  await pending;
  expect(onEnvelope.mock.calls.map(([event]) => event.frame.chunkIndex)).toEqual([0, 1]);
});

it('drops queued previews on resync and preserves the order of subsequent frames', async () => {
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  response.mockResolvedValue({
    ok: true,
    body: new ReadableStream<Uint8Array>({
      start: (controller) => {
        stream = controller;
      }
    })
  });
  const onEnvelope = vi.fn();
  const pending = streamSessionEvents(
    'session',
    'cursor',
    { onEnvelope },
    new AbortController().signal
  );
  const frames = [
    { kind: 'preview', frame: { chunkIndex: 0 } },
    { kind: 'resync_required', reason: 'policy_changed' },
    { kind: 'preview', frame: { chunkIndex: 1 } },
    { kind: 'preview', frame: { chunkIndex: 2 } },
    { kind: 'events', page: {} }
  ];
  stream.enqueue(
    new TextEncoder().encode(
      frames.map((frame) => 'event: session\ndata: ' + JSON.stringify(frame) + '\n\n').join('')
    )
  );
  stream.close();
  await pending;
  expect(onEnvelope.mock.calls.map(([frame]) => frame)).toEqual(frames.slice(1));
});
