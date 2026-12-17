import { expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { SqlConversionStore } from '@keeco/conversion';
import { SqlWorkflowExecutionStore } from '@keeco/execution-plane';
import { newEntityId } from '@keeco/ids';
import { SqlVideoJobStore } from '@keeco/model-gateway';
import { postgresEngine, postgresIsolatedEngine } from '@keeco/storage';
import { openMigratedTestPool, testDatabaseConfigPath } from './helpers/bounded-test-database.js';

it('polls each job queue with the one connection left by a guarded device request', async () => {
  const { database } = await loadConfig(testDatabaseConfigPath);
  if (!database) throw new Error('Independent test database required');
  const cleanup: (() => Promise<unknown>)[] = [];
  try {
    const pool = await openMigratedTestPool({ ...database, maxConnections: 3 }, cleanup);
    const guard = postgresIsolatedEngine(pool);
    const engine = postgresEngine(pool, { detached: true });
    const workerId = newEntityId();
    const now = new Date();
    const conversions = new SqlConversionStore(engine);
    const workflows = new SqlWorkflowExecutionStore(engine);
    const videos = new SqlVideoJobStore(engine, async () => []);
    await guard.holdRows(
      [],
      () =>
        guard.coordinate('artifact/record:' + newEntityId(), async () => {
          const jobs = await Promise.allSettled([
            conversions.claimActiveJobs(workerId, now, new Date(now.getTime() + 60000), 1),
            workflows.claimPending({ workerId, now, staleClaimMs: 60000, limit: 1 }),
            videos.claim(now.getTime(), 60000)
          ]);
          expect(jobs).toEqual([
            { status: 'fulfilled', value: [] },
            { status: 'fulfilled', value: [] },
            { status: 'fulfilled', value: null }
          ]);
        }),
      'peer-grant/' + newEntityId()
    );
    expect(pool.waitingCount).toBe(0);
    expect(pool.idleCount).toBe(pool.totalCount);
  } finally {
    for (const close of cleanup.reverse()) await close();
  }
}, 30000);
