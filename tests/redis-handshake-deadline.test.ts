import { once } from 'node:events';
import { createServer, type Socket } from 'node:net';
import { expect, it } from 'vitest';
import { connectRedis } from '@keeco/redis';

it('bounds an initial handshake even after the Redis TCP connection is open', async () => {
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.resume();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  let guard: ReturnType<typeof setTimeout> | undefined;
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected a TCP address');
    const connect = connectRedis({
      address: `127.0.0.1:${address.port}`,
      password: 'fixture',
      connectTimeoutMs: 250
    });
    const testDeadline = new Promise<never>((_, reject) => {
      guard = setTimeout(() => reject(new Error('test deadline exceeded')), 2000);
    });
    await expect(Promise.race([connect, testDeadline])).rejects.toMatchObject({
      code: 'redis_unavailable'
    });
    expect(sockets.size).toBe(1);
  } finally {
    clearTimeout(guard);
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve()))
    );
  }
});
