import type { PoolClient } from 'pg';
import { expect } from 'vitest';

export async function expectWaitingOn(holder: PoolClient, timeout = 3000) {
  await expect
    .poll(
      async () => {
        const { rowCount } = await holder.query(
          'SELECT 1 FROM pg_locks WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))'
        );
        return rowCount ?? 0;
      },
      { timeout, interval: 10 }
    )
    .toBeGreaterThan(0);
}
