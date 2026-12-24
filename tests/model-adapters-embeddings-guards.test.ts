import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { createEmbeddingClient, validateEmbeddingResponse } from '@keeco/model-adapters';

const activeServers: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (activeServers.length > 0) {
    await activeServers.pop()!();
  }
});

async function startEmbeddingServer(
  handler: (request: IncomingMessage, response: ServerResponse) => void
) {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  activeServers.push(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      })
  );
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('expected tcp address');
  const endpoint = `http://127.0.0.1:${address.port}/v1/embeddings`;
  return createEmbeddingClient(
    async ({ request }) => {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(request.body),
        ...(request.signal ? { signal: request.signal } : {})
      });
      return {
        status: res.status,
        headers: Object.fromEntries(res.headers.entries()),
        body:
          res.body ??
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.close();
            }
          })
      };
    },
    { tenantId: 't1', userId: 'u1', modelIdentifier: 'text-embedding-3-small' }
  );
}

describe('Embeddings adapter index ordering and HTTP error guards', () => {
  it('sorts out-of-order embedding response items by index so data[i] aligns with input[i]', () => {
    const result = validateEmbeddingResponse(
      {
        model: 'text-embedding-3-small',
        data: [
          { index: 2, embedding: [0.3, 0.3] },
          { index: 0, embedding: [0.1, 0.1] },
          { index: 1, embedding: [0.2, 0.2] }
        ]
      },
      { input: ['a', 'b', 'c'] }
    );
    expect(result.data).toEqual([
      { index: 0, embedding: [0.1, 0.1] },
      { index: 1, embedding: [0.2, 0.2] },
      { index: 2, embedding: [0.3, 0.3] }
    ]);
  });

  it('classifies HTTP 401 responses as provider_authentication_failed instead of provider_invalid_response', async () => {
    const client = await startEmbeddingServer((_req, res) => {
      const body = JSON.stringify({ error: { message: 'invalid api key' } });
      res.writeHead(401, {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(body),
        connection: 'close'
      });
      res.end(body);
    });
    await expect(client.embed({ input: 'hello' })).rejects.toMatchObject({
      code: 'provider_authentication_failed',
      status: 401
    });
  });

  it('classifies HTTP 429 responses and preserves Retry-After delay', async () => {
    const client = await startEmbeddingServer((_req, res) => {
      const body = JSON.stringify({ error: { message: 'slow down' } });
      res.writeHead(429, {
        'content-type': 'application/json',
        'retry-after': '15',
        'content-length': Buffer.byteLength(body),
        connection: 'close'
      });
      res.end(body);
    });
    await expect(client.embed({ input: 'hello' })).rejects.toMatchObject({
      code: 'provider_http_error',
      status: 429,
      retryAfterMs: 15_000
    });
  });

  it('wraps non-JSON 200 bodies as ProviderHttpError(provider_invalid_response, 502) instead of SyntaxError', async () => {
    const client = await startEmbeddingServer((_req, res) => {
      const body = '<html>bad gateway</html>';
      res.writeHead(200, {
        'content-type': 'text/html',
        'content-length': Buffer.byteLength(body),
        connection: 'close'
      });
      res.end(body);
    });
    await expect(client.embed({ input: 'hello' })).rejects.toMatchObject({
      name: 'ProviderHttpError',
      code: 'provider_invalid_response',
      status: 502
    });
  });

  it('preserves ordered 200 JSON responses and usage unchanged', async () => {
    const client = await startEmbeddingServer((_req, res) => {
      const body = JSON.stringify({
        model: 'text-embedding-3-small',
        data: [
          { index: 0, embedding: [0.5, 0.5] },
          { index: 1, embedding: [0.6, 0.6] }
        ],
        usage: { prompt_tokens: 4, total_tokens: 4 }
      });
      res.writeHead(200, {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(body),
        connection: 'close'
      });
      res.end(body);
    });
    const result = await client.embed({ input: ['x', 'y'] });
    expect(result).toEqual({
      model: 'text-embedding-3-small',
      data: [
        { index: 0, embedding: [0.5, 0.5] },
        { index: 1, embedding: [0.6, 0.6] }
      ],
      usage: { inputTokens: 4, totalTokens: 4 }
    });
  });
});
