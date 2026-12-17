/**
 * @keeco/redis — YAML-driven Redis client lifecycle plus the atomic
 * primitives its consumers actually need (fixed-window rate limiting today:
 * login security and gateway quotas). Redis is an infrastructure cache for
 * throttles and limits — sessions, queues and business authority stay in
 * PostgreSQL and must not be moved here. This package never scans (KEYS) or
 * flushes (FLUSHDB/FLUSHALL) an instance; every key it touches is namespaced
 * and individually addressed.
 */
import type { RedisClientType } from 'redis';

export type RedisErrorCode = 'redis_unavailable' | 'redis_closed' | 'redis_invalid_key';

export class RedisError extends Error {
  readonly code: RedisErrorCode;
  constructor(code: RedisErrorCode, message: string) {
    super(message);
    this.name = 'RedisError';
    this.code = code;
  }
}

export interface RedisConnectionOptions {
  /** `host:port` (IPv6 in brackets, e.g. `[::1]:6379`). */
  address: string;
  /** Empty/absent = no AUTH. Never logged; error messages are sanitized. */
  password?: string;
  database?: number;
  tls?: boolean;
  connectTimeoutMs?: number;
  /** Reconnect backoff cap after a successful initial connect (ms). */
  maxReconnectDelayMs?: number;
  /** Sanitized operational events (no credentials, no key values). */
  onError?: ((message: string) => void) | undefined;
}

export interface RedisConnection {
  readonly client: RedisClientType;
  /** True after the initial handshake (incl. AUTH/SELECT) succeeded. */
  isReady(): boolean;
  /** Drain commands and close; further use rejects with redis_closed. */
  close(): Promise<void>;
}

function parseAddress(address: string): { host: string; port: number } {
  const bracketed = /^\[(?<host>[^\]]+)\]:(?<port>\d+)$/.exec(address);
  const plain = /^(?<host>[^:]+):(?<port>\d+)$/.exec(address);
  const match = bracketed ?? plain;
  const port = Number(match?.groups?.['port']);
  const host = match?.groups?.['host'];
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new RedisError(
      'redis_unavailable',
      'Redis address must be host:port (IPv6 in brackets); check the redis.address setting'
    );
  }
  return { host, port };
}

/**
 * Connect with a bounded initial timeout; the first failure rejects (fail
 * fast at boot). After a successful handshake the client reconnects with
 * capped exponential backoff until close().
 */
export async function connectRedis(options: RedisConnectionOptions): Promise<RedisConnection> {
  const { host, port } = parseAddress(options.address);
  const { createClient } = await import('redis');
  const maxDelay = options.maxReconnectDelayMs ?? 3_000;
  const connectTimeout = options.connectTimeoutMs ?? 5_000;
  const client: RedisClientType = createClient({
    socket: {
      host,
      port,
      connectTimeout,
      reconnectStrategy: (retries) => Math.min(50 * 2 ** Math.min(retries, 6), maxDelay),
      ...(options.tls ? { tls: true as const } : {})
    },
    ...(options.password ? { password: options.password } : {}),
    database: options.database ?? 0
  });
  let closed = false;
  client.on('error', () =>
    options.onError?.('Redis connection error (authentication, network or server-side)')
  );
  // Initial handshake must settle fast: on some failures (e.g. WRONGPASS) the
  // client's connect() promise stays pending while it retries, so race it
  // against the first error and a deadline that includes the handshake.
  try {
    await new Promise<void>((resolveConnect, rejectConnect) => {
      const cleanup = () => {
        clearTimeout(timer);
        client.off('error', fail);
      };
      const fail = (): void => {
        cleanup();
        rejectConnect(
          new RedisError(
            'redis_unavailable',
            'Redis connection failed (address, authentication or TLS); check the redis configuration'
          )
        );
      };
      const timer = setTimeout(fail, connectTimeout);
      client.once('error', fail);
      client.connect().then(() => {
        cleanup();
        resolveConnect();
      }, fail);
    });
  } catch (error) {
    if (client.isOpen) client.destroy();
    throw error;
  }
  return {
    client,
    isReady: () => !closed && client.isReady,
    async close() {
      if (closed) return;
      closed = true;
      try {
        await client.close();
      } catch {
        client.destroy();
      }
    }
  };
}

const PART_FORBIDDEN = /[\s:*?[\]\\]/;

/**
 * Tenant-scoped key builder: `<prefix>:<tenant>:<parts...>`. Parts may not
 * contain separators or glob metacharacters, so a key can never escape its
 * namespace or become a pattern.
 */
export class RedisNamespace {
  constructor(private readonly prefix: string) {
    if (!/^[a-z][a-z0-9-]{0,31}$/.test(prefix)) {
      throw new RedisError(
        'redis_invalid_key',
        'Redis key prefix must be 1-32 chars of [a-z0-9-], starting with a letter'
      );
    }
  }

  key(tenantId: string, ...parts: string[]): string {
    const all = [tenantId, ...parts];
    if (all.some((part) => part.length === 0 || PART_FORBIDDEN.test(part))) {
      throw new RedisError(
        'redis_invalid_key',
        'Redis key segments must be non-empty and free of separators/glob characters'
      );
    }
    return `${this.prefix}:${all.join(':')}`;
  }
}

export interface RateLimitResult {
  readonly allowed: boolean;
  readonly remaining: number;
  /** Epoch ms when the current window resets (PTTL-based). */
  readonly resetAtMs: number;
}

export interface RateLimiter {
  /**
   * Atomic fixed-window consume: one INCRBY + conditional PEXPIRE inside a
   * Lua script, so concurrent consumers can never both win the last slot or
   * leave a key without TTL. `amount` (P12/B04 token accounting) spends more
   * than one unit atomically; omitted means 1.
   */
  consume(
    bucket: string,
    limit: number,
    windowMs: number,
    amount?: number
  ): Promise<RateLimitResult>;
  /** Current count without consuming (0 when the window does not exist). */
  status(
    bucket: string,
    limit: number,
    windowMs: number
  ): Promise<RateLimitResult & { consumed: number }>;
  /** Delete the bucket (e.g. reset login attempts after a successful login). */
  reset(bucket: string): Promise<void>;
}

const CONSUME_SCRIPT = `
local before = redis.call('GET', KEYS[1])
local current = redis.call('INCRBY', KEYS[1], ARGV[2])
if not before then redis.call('PEXPIRE', KEYS[1], ARGV[1]) end
local ttl = redis.call('PTTL', KEYS[1])
return { current, ttl }
`;

export function createRateLimiter(
  connection: RedisConnection,
  namespace: RedisNamespace
): {
  forTenant(tenantId: string): RateLimiter;
} {
  const { client } = connection;
  const guard = (): void => {
    if (!connection.isReady())
      throw new RedisError(
        'redis_closed',
        'Redis connection is not ready (closed or reconnecting)'
      );
  };
  const toResult = (count: number, ttlMs: number, limit: number): RateLimitResult => ({
    allowed: count <= limit,
    remaining: Math.max(0, limit - count),
    resetAtMs: Date.now() + Math.max(ttlMs, 0)
  });
  return {
    forTenant(tenantId: string): RateLimiter {
      return {
        async consume(bucket, limit, windowMs, amount = 1) {
          guard();
          if (!Number.isInteger(limit) || limit < 1)
            throw new RedisError('redis_invalid_key', 'rate limit must be a positive integer');
          if (!Number.isInteger(windowMs) || windowMs < 1)
            throw new RedisError('redis_invalid_key', 'rate-limit window must be a positive ms');
          if (!Number.isSafeInteger(amount) || amount < 1)
            throw new RedisError(
              'redis_invalid_key',
              'rate-limit amount must be a positive integer'
            );
          const key = namespace.key(tenantId, 'ratelimit', bucket);
          const [count, ttl] = (await client.eval(CONSUME_SCRIPT, {
            keys: [key],
            arguments: [String(windowMs), String(amount)]
          })) as [number, number];
          return toResult(count, ttl, limit);
        },
        async status(bucket, limit, windowMs) {
          guard();
          if (!Number.isInteger(limit) || limit < 1)
            throw new RedisError('redis_invalid_key', 'rate limit must be a positive integer');
          if (!Number.isInteger(windowMs) || windowMs < 1)
            throw new RedisError('redis_invalid_key', 'rate-limit window must be a positive ms');
          const key = namespace.key(tenantId, 'ratelimit', bucket);
          const [raw, ttl] = await Promise.all([client.get(key), client.pTTL(key)]);
          if (raw === null || ttl === -2) {
            return {
              allowed: true,
              remaining: limit,
              resetAtMs: Date.now() + windowMs,
              consumed: 0
            };
          }
          const consumed = Number(raw);
          return {
            allowed: consumed < limit,
            remaining: Math.max(0, limit - consumed),
            resetAtMs: Date.now() + Math.max(ttl, 0),
            consumed
          };
        },
        async reset(bucket) {
          guard();
          await client.del(namespace.key(tenantId, 'ratelimit', bucket));
        }
      };
    }
  };
}
