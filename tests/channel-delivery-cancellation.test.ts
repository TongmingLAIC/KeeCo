import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, expect, it, vi } from 'vitest';
import { ConfirmedDeliveryRejection } from '@keeco/channels';
import { channelRequestJson, jsonPost } from '@keeco/channels/delivery';

const servers: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (servers.length > 0) {
    const close = servers.pop();
    if (close) await close();
  }
});

async function startHttpServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void
): Promise<string> {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  servers.push(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      })
  );
  return `http://127.0.0.1:${port}`;
}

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

it('refuses HTTP 307 cross-origin redirects without forwarding custom auth headers or POST bodies', async () => {
  let sinkHits = 0;
  const sinkUrl = await startHttpServer((req, res) => {
    sinkHits += 1;
    req.resume();
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ code: 0 }));
  });
  const redirectorUrl = await startHttpServer((_req, res) => {
    res.writeHead(307, { location: `${sinkUrl}/steal` });
    res.end();
  });

  await expect(
    channelRequestJson(
      `${redirectorUrl}/v1.0/robot/oToMessages/batchSend`,
      {
        ...jsonPost({ text: 'PRIVATE_REPLY' }, { 'x-acs-dingtalk-access-token': 'secret-token' }),
        redirect: 'follow'
      },
      'send'
    )
  ).rejects.toBeInstanceOf(ConfirmedDeliveryRejection);

  await expect(
    channelRequestJson(
      `${redirectorUrl}/v1.0/oauth2/accessToken`,
      jsonPost({ appKey: 'k', appSecret: 's' }),
      'token'
    )
  ).rejects.toBeInstanceOf(ConfirmedDeliveryRejection);

  expect(sinkHits).toBe(0);
});

it('rejects oversized 2xx JSON responses for both Content-Length and chunked transfer encoding', async () => {
  const bigJson = JSON.stringify({ code: 0, pad: 'A'.repeat(2 * 1024 * 1024) });
  const smallJson = JSON.stringify({ code: 0, msgid: 'msg-ok-1' });

  const url = await startHttpServer((req, res) => {
    req.resume();
    if (req.url === '/cl-big') {
      res.writeHead(200, {
        'content-type': 'application/json',
        'content-length': String(Buffer.byteLength(bigJson))
      });
      res.end(bigJson);
      return;
    }
    if (req.url === '/chunked-big') {
      res.writeHead(200, {
        'content-type': 'application/json',
        'transfer-encoding': 'chunked'
      });
      for (let offset = 0; offset < bigJson.length; offset += 256 * 1024) {
        res.write(bigJson.slice(offset, offset + 256 * 1024));
      }
      res.end();
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(smallJson);
  });

  // For send phase, an oversized 2xx body is an uncertain outcome (not ConfirmedDeliveryRejection).
  const sendCl = channelRequestJson(`${url}/cl-big`, jsonPost({ text: 'hi' }), 'send');
  await expect(sendCl).rejects.toThrow('delivery_failed');
  await expect(sendCl).rejects.not.toBeInstanceOf(ConfirmedDeliveryRejection);

  const sendChunked = channelRequestJson(`${url}/chunked-big`, jsonPost({ text: 'hi' }), 'send');
  await expect(sendChunked).rejects.toThrow('delivery_failed');
  await expect(sendChunked).rejects.not.toBeInstanceOf(ConfirmedDeliveryRejection);

  // For token phase, failure is always a confirmed rejection.
  await expect(
    channelRequestJson(`${url}/chunked-big`, jsonPost({ appKey: 'k' }), 'token')
  ).rejects.toBeInstanceOf(ConfirmedDeliveryRejection);

  // Normal response within limit still succeeds.
  const ok = await channelRequestJson(`${url}/ok`, jsonPost({ text: 'hi' }), 'send');
  expect(ok).toEqual({ code: 0, msgid: 'msg-ok-1' });
});
