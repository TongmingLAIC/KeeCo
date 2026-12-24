import { setTimeout as delay } from 'node:timers/promises';
import type { Pool, PoolClient } from 'pg';
import { ProjectError } from '@keeco/session/portable';

// A workspace keeps one session advisory lock while its file/authority ports
// query the pool. Leave room for a credential transaction and its owner check.
const holders = new WeakMap<Pool, { count: number }>();
export interface ProjectWorkspaceLock {
  release(): Promise<void>;
}
export async function acquireProjectWorkspaceLock(
  pool: Pool,
  key: string,
  options: { signal?: AbortSignal; wait?: boolean; timeoutMs?: number; pollMs?: number } = {}
): Promise<ProjectWorkspaceLock | null> {
  const capacity = (pool.options.max ?? 10) - 2;
  if (capacity < 1)
    throw new ProjectError(
      'project_unavailable',
      '项目执行资源不足，暂时无法使用。请联系服务管理员检查配置。'
    );
  let budget = holders.get(pool);
  if (!budget) {
    budget = { count: 0 };
    holders.set(pool, budget);
  }
  const deadline = Date.now() + (options.timeoutMs ?? 120_000);
  for (;;) {
    options.signal?.throwIfAborted();
    if (budget.count < capacity) {
      budget.count++;
      let client: PoolClient | undefined;
      let transferred = false;
      try {
        client = await pool.connect();
        options.signal?.throwIfAborted();
        const result = await client.query<{ locked: boolean }>(
          'SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS locked',
          [key]
        );
        const locked = result.rows[0]?.locked === true;
        if (locked) {
          const held = client;
          const allocation = budget;
          let released = false;
          transferred = true;
          return {
            release: async () => {
              if (released) return;
              released = true;
              try {
                await held.query('SELECT pg_advisory_unlock(hashtextextended($1,0))', [key]);
                held.release();
              } catch (error) {
                // Never return a possibly still-locked session to the pool.
                held.release(true);
                throw error;
              } finally {
                allocation.count--;
              }
            }
          };
        }
      } catch (error) {
        client?.release(true);
        client = undefined;
        throw error;
      } finally {
        if (!transferred) {
          client?.release();
          budget.count--;
        }
      }
    }
    if (options.wait === false) return null;
    const remaining = deadline - Date.now();
    if (remaining <= 0)
      throw new ProjectError('project_unavailable', '该项目已有命令在执行，请稍后重试。');
    await delay(
      Math.min(options.pollMs ?? 250, remaining),
      undefined,
      options.signal ? { signal: options.signal } : undefined
    );
  }
}
