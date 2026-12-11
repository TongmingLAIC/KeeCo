import { expect, it, vi } from 'vitest';
import {
  dialSpeechRelay,
  guardSpeechStream,
  type SpeechSocket,
  type SpeechSocketDialer
} from '@keeco/asr/portable';

function transport() {
  const frames: Array<string | null> = [];
  let resume: (() => void) | undefined;
  const push = (event: object | null) => {
    frames.push(event === null ? null : JSON.stringify(event));
    resume?.();
    resume = undefined;
  };
  const socket: SpeechSocket = {
    send: vi.fn(async () => {}),
    messages: {
      async *[Symbol.asyncIterator]() {
        for (;;) {
          if (!frames.length)
            await new Promise<void>((resolve) => {
              resume = resolve;
            });
          const value = frames.shift();
          if (value === null) return;
          if (value !== undefined) yield value;
        }
      }
    },
    close: vi.fn(async () => {
      push(null);
    })
  };
  return { socket, push };
}

it('uses the same ready and PCM protocol and keeps the final tail after stop', async () => {
  const { socket, push } = transport();
  const dial = vi.fn<SpeechSocketDialer>(async () => socket);
  const opening = dialSpeechRelay(dial, new URL('wss://authorized.invalid/speech'), 'host-only');
  push({ type: 'ready' });
  const client = await opening;
  await client.sendAudio(new Uint8Array([1, 2]));
  await client.finish();
  push({ type: 'final', text: '真实流结束前的尾句' });
  push({ type: 'ended' });
  const events = [];
  for await (const event of client.events()) events.push(event);
  expect(events).toEqual([{ kind: 'final', text: '真实流结束前的尾句' }, { kind: 'ended' }]);
  expect(socket.send).toHaveBeenNthCalledWith(1, new Uint8Array([1, 2]));
  expect(socket.send).toHaveBeenNthCalledWith(2, '{"type":"stop"}');
  expect(dial.mock.calls[0]?.[1]).toEqual({
    headers: { authorization: 'Bearer host-only' },
    protocols: ['tlaic.asr-stream.v1']
  });
});

it('reports an unexpected transport close instead of a successful speech end', async () => {
  const { socket, push } = transport();
  const opening = dialSpeechRelay(
    async () => socket,
    new URL('wss://authorized.invalid'),
    'host-only'
  );
  push({ type: 'ready' });
  const client = await opening;
  push(null);
  const events = [];
  for await (const event of client.events()) events.push(event);
  expect(events.map((event) => event.kind)).toEqual(['error']);
});

it('rejects a provider error before ready and closes the transport', async () => {
  const { socket, push } = transport();
  const opening = dialSpeechRelay(
    async () => socket,
    new URL('wss://authorized.invalid'),
    'host-only'
  );
  push({ type: 'error' });
  await expect(opening).rejects.toMatchObject({ code: 'asr_unavailable' });
  expect(socket.close).toHaveBeenCalledOnce();
});

it('checks authorization again before sending audio and rejects revoked access', async () => {
  const { socket, push } = transport();
  let authorized = true;
  const opening = guardSpeechStream(
    () => dialSpeechRelay(async () => socket, new URL('wss://authorized.invalid'), 'host-only'),
    async () => {
      if (!authorized) throw new Error('revoked');
    }
  );
  push({ type: 'ready' });
  const client = await opening;
  authorized = false;
  await expect(client.sendAudio(new Uint8Array([1, 2]))).rejects.toMatchObject({
    code: 'asr_unavailable'
  });
  expect(socket.send).not.toHaveBeenCalled();
  await client.close();
});

it('retains the trusted relay public error instead of misreporting every failure as revoked access', async () => {
  const { socket, push } = transport();
  const opening = dialSpeechRelay(
    async () => socket,
    new URL('wss://authorized.invalid'),
    'host-only'
  );
  push({ type: 'error', message: '当前转写输入为 16kHz，请选择兼容的实时模型。' });
  await expect(opening).rejects.toThrow('当前转写输入为 16kHz，请选择兼容的实时模型。');
  expect(socket.close).toHaveBeenCalledOnce();
});

it('refuses finish() when the stream is closed while validation is in flight', async () => {
  let releaseValidate!: () => void;
  let calls = 0;
  const finishSpy = vi.fn(async () => {});
  const closeSpy = vi.fn(async () => {});
  const stream = await guardSpeechStream(
    async () => ({
      sendAudio: async () => {},
      finish: finishSpy,
      events: () => ({
        [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => {}) })
      }),
      close: closeSpy
    }),
    async () => {
      calls += 1;
      if (calls === 3) {
        await new Promise<void>((resolve) => {
          releaseValidate = resolve;
        });
      }
    }
  );

  const finishing = stream.finish();
  const closing = stream.close();
  releaseValidate();
  await closing;

  await expect(finishing).rejects.toMatchObject({ code: 'asr_unavailable' });
  expect(finishSpy).not.toHaveBeenCalled();
});

it('waits for socket.close() across concurrent dialSpeechRelay close() calls', async () => {
  let finishSocketClose!: () => void;
  const { socket, push } = transport();
  socket.close = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        finishSocketClose = resolve;
      })
  );
  const opening = dialSpeechRelay(
    async () => socket,
    new URL('wss://authorized.invalid'),
    'host-only'
  );
  push({ type: 'ready' });
  const client = await opening;

  let secondSettled = false;
  const firstClose = client.close();
  const secondClose = client.close().then(() => {
    secondSettled = true;
  });

  await Promise.resolve();
  expect(secondSettled).toBe(false);

  finishSocketClose();
  await Promise.all([firstClose, secondClose]);
  expect(secondSettled).toBe(true);
  expect(socket.close).toHaveBeenCalledOnce();
});
