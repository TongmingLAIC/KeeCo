import { existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { createPool, postgresEngine } from '@keeco/storage';
import { SqlEvaluationStore } from '@keeco/evaluation';
import { newEntityId } from '@keeco/ids';
import { evaluationFixture } from './evaluation-fixture.js';
import { dropTestSchema, migrateTestSchema } from './helpers/bounded-test-database.js';
it.skipIf(!existsSync('.local/test-database.yaml'))(
  'atomic benchmark admission, budget and exposure survive a new store instance',
  async () => {
    const config = await loadConfig('.local/test-database.yaml');
    const schema = `benchmark_${randomBytes(8).toString('hex')}`;
    const pool = createPool({ ...config.database!, schema }, () => {});
    try {
      await migrateTestSchema(pool, schema);
      const f = await evaluationFixture();
      const a = new SqlEvaluationStore(postgresEngine(pool, { detached: true })),
        b = new SqlEvaluationStore(postgresEngine(pool, { detached: true }));
      const plan = await a.plan(f.plan);
      expect((await b.plan({ ...plan, id: newEntityId() })).id).toBe(plan.id);
      const record = {
        id: newEntityId(),
        key: 'request',
        parentId: f.request.parentId,
        planDigest: plan.digest,
        actor: f.actor,
        status: 'running' as const
      };
      const admissions = await Promise.all([
        a.begin(record, 1),
        b.begin({ ...record, id: newEntityId() }, 1)
      ]);
      expect(admissions.filter((r) => r.fresh)).toHaveLength(1);
      const calls = await Promise.allSettled([a.reserveCall(record, 1), b.reserveCall(record, 1)]);
      expect(calls.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      await a.claimFinal(f.actor, f.request.lineageId, ['task-digest'], f.request.parentId, [
        'candidate'
      ]);
      await expect(
        b.claimFinal(
          { ...f.actor, sessionId: newEntityId() },
          newEntityId(),
          ['task-digest'],
          newEntityId(),
          ['candidate']
        )
      ).rejects.toThrow('final_already_exposed');
    } finally {
      await dropTestSchema(pool, schema);
      await pool.end();
    }
  },
  60000
);
