/** Retry only idempotent database operations after a transport interruption.
 * The callback must retain its input/call identity, payload and writer fence;
 * never put a model request or tool invocation inside this boundary. */
const TRANSIENT_CODES = new Set([
  'ECONNRESET',
  'ECONNABORTED',
  'EPIPE',
  'ETIMEDOUT',
  '08000',
  '08003',
  '08006',
  '57P01',
  '57P02',
  '57P03',
  'sqlite_request_deadline',
  'sqlite_queue_full'
]);

export async function confirmCommit<T>(commit: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await commit();
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      if (attempt >= 2 || typeof code !== 'string' || !TRANSIENT_CODES.has(code)) throw error;
      await new Promise((resolve) => setTimeout(resolve, 100 * (attempt + 1)));
    }
  }
}
