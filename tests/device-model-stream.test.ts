import { expect, it, vi } from 'vitest';
import {
  deviceModelErrorCode,
  readDeviceModelResponse
} from '../apps/api/src/device-model-stream.js';

const encoder = new TextEncoder();
function response(lines: unknown[], truncate = false) {
  const bytes = encoder.encode(
    lines.map((line) => JSON.stringify(line)).join('\n') + (truncate ? '' : '\n')
  );
  return new Response(
    new ReadableStream({
      start(controller) {
        // Split multibyte characters and frame boundaries as a network may do.
        for (let i = 0; i < bytes.length; i += 3) controller.enqueue(bytes.slice(i, i + 3));
        controller.close();
      }
    }),
    { headers: { 'content-type': 'application/x-ndjson; charset=utf-8' } }
  );
}
const options = () => ({
  signal: new AbortController().signal,
  assertCurrent: vi.fn(async () => {}),
  onProgress: vi.fn(),
  onDelta: vi.fn()
});

it('preserves unicode text, reasoning, tools and reset while requiring a final result', async () => {
  const o = options();
  const deltas = [
    { reasoningSummary: '先核对条件' },
    { reasoning: '分析资料' },
    { text: '结果' },
    { toolCall: { index: 0, id: 'call', name: 'read', arguments: '{}' } },
    { reset: true }
  ];
  const result = { response: { content: '结果', toolCalls: [] } };
  expect(
    await readDeviceModelResponse(
      response([
        ...deltas.map((delta) => ({ type: 'delta', delta })),
        { type: 'result', data: result }
      ]),
      o
    )
  ).toEqual(result);
  expect(o.onDelta.mock.calls.map((call) => call[0])).toEqual(deltas);
  expect(o.onProgress).toHaveBeenCalledTimes(4);
});

it('returns the authorized final result if the connection drops after delivery', async () => {
  const result = { response: { content: '答复', toolCalls: [] } };
  const final = { type: 'result', data: result };
  const o = options();
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(`${JSON.stringify(final)}\n`));
      o.assertCurrent.mockImplementation(async () => controller.error(new TypeError('closed')));
    }
  });
  await expect(
    readDeviceModelResponse(
      new Response(body, { headers: { 'content-type': 'application/x-ndjson' } }),
      o
    )
  ).resolves.toEqual(result);
});

it('rejects a truncated stream instead of returning partial output', async () => {
  await expect(
    readDeviceModelResponse(response([{ type: 'delta', delta: { text: 'partial' } }]), options())
  ).rejects.toThrow('provider_stream_interrupted');
});

it('classifies a reader failure before the result as an interruption with unknown remote outcome', async () => {
  const body = new ReadableStream({
    start(controller) {
      controller.error(new TypeError('closed'));
    }
  });
  await expect(
    readDeviceModelResponse(
      new Response(body, { headers: { 'content-type': 'application/x-ndjson' } }),
      options()
    )
  ).rejects.toSatisfy(
    (error: unknown) =>
      error instanceof Error &&
      error.message === 'provider_stream_interrupted' &&
      !('code' in error)
  );
});

it('requires an explicit terminal error envelope before marking model unavailability for retry', async () => {
  await expect(
    readDeviceModelResponse(Response.json({}, { status: 502 }), options())
  ).rejects.toSatisfy(
    (error: unknown) =>
      error instanceof Error &&
      error.message === 'connected_model_unavailable' &&
      !('code' in error)
  );
  await expect(
    readDeviceModelResponse(
      Response.json({ error: { code: 'connected_model_unavailable' } }, { status: 502 }),
      options()
    )
  ).rejects.toHaveProperty('code', 'connected_model_unavailable');
});

it.each([
  [401, 'provider_authentication_failed'],
  [403, 'provider_permission_denied'],
  [429, 'provider_rate_limited'],
  [503, 'provider_service_unavailable'],
  [400, 'provider_http_error']
])('preserves upstream HTTP %s semantics without exposing the body', async (status, expected) => {
  const code = deviceModelErrorCode({
    code: 'provider_http_error',
    status,
    message: 'secret body'
  });
  expect(code).toBe(expected);
  await expect(
    readDeviceModelResponse(response([{ type: 'error', code }]), options())
  ).rejects.toMatchObject({ code: expected, message: expected });
  await expect(
    readDeviceModelResponse(Response.json({ error: { code } }, { status: 502 }), options())
  ).rejects.toMatchObject({ code: expected, message: expected });
});

it('does not infer an upstream credential failure from a device authentication status', () => {
  expect(deviceModelErrorCode({ code: 'device_access_revoked', status: 401 })).toBe(
    'device_access_revoked'
  );
  expect(deviceModelErrorCode({ code: 'unknown', status: 401 })).toBe(
    'connected_model_unavailable'
  );
});

it.each(['provider_timeout', 'secret upstream response'])(
  'only forwards allowlisted failure codes (%s)',
  async (code) => {
    await expect(
      readDeviceModelResponse(response([{ type: 'error', code }]), options())
    ).rejects.toThrow(code === 'provider_timeout' ? code : 'connected_model_unavailable');
  }
);

it.each([
  'model_dlp_input_denied',
  'model_dlp_output_denied',
  'model_dlp_transport_unsupported',
  'model_dlp_policy_unavailable'
])(
  'preserves the safe content-policy refusal %s across streaming and JSON transports',
  async (code) => {
    await expect(
      readDeviceModelResponse(response([{ type: 'error', code }]), options())
    ).rejects.toMatchObject({ code });
    await expect(
      readDeviceModelResponse(Response.json({ error: { code } }, { status: 502 }), options())
    ).rejects.toMatchObject({ code });
  }
);

it('rejects revocation before delivering a preview', async () => {
  const o = options();
  o.assertCurrent.mockRejectedValue(new Error('device_access_revoked'));
  await expect(
    readDeviceModelResponse(response([{ type: 'delta', delta: { text: 'private' } }]), o)
  ).rejects.toThrow('device_access_revoked');
  expect(o.onDelta).not.toHaveBeenCalled();
});

it('cancels a stalled body when the caller aborts', async () => {
  const controller = new AbortController(),
    cancel = vi.fn();
  const pending = readDeviceModelResponse(
    new Response(new ReadableStream({ cancel }), {
      headers: { 'content-type': 'application/x-ndjson' }
    }),
    { ...options(), signal: controller.signal }
  );
  controller.abort(new Error('cancelled by user'));
  await expect(pending).rejects.toThrow('cancelled by user');
  expect(cancel).toHaveBeenCalledOnce();
});

it('rejects oversized JSON responses and releases the reader', async () => {
  const cancel = vi.fn();
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(4_000_001));
    },
    cancel
  });
  await expect(readDeviceModelResponse(new Response(body), options())).rejects.toThrow(
    'connected_model_response_too_large'
  );
  expect(cancel).toHaveBeenCalledOnce();
});

it('does not expose a gateway HTML error page through JSON parser errors', async () => {
  await expect(
    readDeviceModelResponse(
      new Response('<html>private gateway diagnostic</html>', { status: 502 }),
      options()
    )
  ).rejects.toThrow(/^connected_model_invalid_response$/);
});

it('terminates a stream with no byte increment for 120s as a timeout that is not retried', async () => {
  vi.useFakeTimers();
  try {
    const cancel = vi.fn();
    const pending = readDeviceModelResponse(
      new Response(new ReadableStream({ start() {}, cancel }), {
        headers: { 'content-type': 'application/x-ndjson' }
      }),
      options()
    );
    const settled = pending.then(
      () => 'settled' as const,
      () => 'settled' as const
    );
    await vi.advanceTimersByTimeAsync(119_999);
    expect(await Promise.race([settled, Promise.resolve('pending' as const)])).toBe('pending');
    await vi.advanceTimersByTimeAsync(1);
    await expect(pending).rejects.toMatchObject({
      code: 'provider_timeout',
      message: 'provider_timeout',
      retryable: false
    });
    expect(cancel).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

it('re-arms the idle window on every increment, including a blank heartbeat line, and only times out after a silent gap', async () => {
  vi.useFakeTimers();
  try {
    const delta = encoder.encode(`${JSON.stringify({ type: 'delta', delta: { text: 'x' } })}\n`);
    const pending = readDeviceModelResponse(
      new Response(
        new ReadableStream({
          start(controller) {
            setTimeout(() => controller.enqueue(delta), 100_000);
            setTimeout(() => controller.enqueue(encoder.encode('\n')), 200_000);
          }
        }),
        { headers: { 'content-type': 'application/x-ndjson' } }
      ),
      options()
    );
    const settled = pending.then(
      () => 'settled' as const,
      () => 'settled' as const
    );
    await vi.advanceTimersByTimeAsync(319_999);
    expect(await Promise.race([settled, Promise.resolve('pending' as const)])).toBe('pending');
    await vi.advanceTimersByTimeAsync(1);
    await expect(pending).rejects.toThrow('provider_timeout');
  } finally {
    vi.useRealTimers();
  }
});
