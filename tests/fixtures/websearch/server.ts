import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import { gzipSync } from 'node:zlib';

export async function fixture(
  handler?: (request: IncomingMessage, response: ServerResponse) => boolean
) {
  const seen: Array<{ host: string; path: string; method: string; body: string }> = [];
  const sockets = new Set<Socket>();
  const server = createServer((request, response) => {
    const entry = {
      host: request.headers.host ?? '',
      path: request.url ?? '',
      method: request.method ?? '',
      body: ''
    };
    seen.push(entry);
    request.on('data', (chunk: Buffer) => {
      entry.body += chunk.toString();
    });
    if (handler?.(request, response)) return;
    const path = new URL(request.url!, 'http://fixture.test');
    if (path.pathname === '/hang') {
      response.writeHead(200, { 'content-type': 'text/plain' });
      response.write('waiting');
      return;
    }
    if (path.pathname === '/redirect') {
      response.writeHead(302, { location: path.searchParams.get('to')! });
      response.end();
      return;
    }
    if (path.pathname === '/large') {
      response.end('a'.repeat(3 * 1024 * 1024));
      return;
    }
    if (path.pathname === '/gzip') {
      response.setHeader('content-encoding', 'gzip');
      response.end(gzipSync('中文'.repeat(1024 * 1024)));
      return;
    }
    if (path.pathname === '/bad-gzip') {
      response.setHeader('content-encoding', 'gzip');
      response.end('not-gzip');
      return;
    }
    if (path.pathname === '/utf8') {
      response.end('中文正文');
      return;
    }
    if (path.pathname === '/ddg') {
      response.setHeader('content-type', 'application/json');
      response.end(
        JSON.stringify({
          Heading: 'Duck',
          AbstractURL: 'https://example.com/abstract',
          AbstractText: 'mail person@example.com',
          RelatedTopics: [
            { Topics: [{ Text: 'Nested result', FirstURL: 'https://example.com/nested' }] }
          ]
        })
      );
      return;
    }
    if (path.pathname === '/json') {
      response.setHeader('content-type', 'application/json');
      response.end('{"answer":42}');
      return;
    }
    response.setHeader('content-type', 'text/html');
    response.end(
      '<html><style>hidden</style><script>steal()</script><p>Hello person@example.com</p></html>'
    );
  });
  const received = { bytes: 0 };
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => {
      received.bytes += socket.bytesRead;
      sockets.delete(socket);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('fixture address');
  const origin = `http://fixture.test:${address.port}`;
  return {
    server,
    seen,
    sockets,
    /** Raw request bytes read by the server across closed connections; compares to client sentBytes. */
    received,
    origin,
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve()))
      );
    }
  };
}
export async function eventually(predicate: () => boolean): Promise<void> {
  const end = Date.now() + 2000;
  while (!predicate()) {
    if (Date.now() >= end) throw new Error('condition timed out');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
