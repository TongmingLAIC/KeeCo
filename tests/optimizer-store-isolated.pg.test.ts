import { existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { createPool, postgresIsolatedEngine } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import {
  SqlOptimizationStore,
  OptimizationRegistry,
  optimizationDigest,
  budgetSchema
} from '@keeco/optimization-runtime';
import { skillOptimizerContribution } from '@keeco/skill-optimizer';
import { dropTestSchema, migrateTestSchema } from './helpers/bounded-test-database.js';
it.skipIf(!existsSync('.local/test-database.yaml'))(
  'serializes checkpoints, preserves cancellation and claims holdout once across processes',
  async () => {
    const config = await loadConfig('.local/test-database.yaml'),
      schema = `optimizer_${randomBytes(8).toString('hex')}`,
      pool = createPool({ ...config.database!, schema }, () => {});
    try {
      await migrateTestSchema(pool, schema);
      const first = new SqlOptimizationStore(postgresIsolatedEngine(pool)),
        second = new SqlOptimizationStore(postgresIsolatedEngine(pool));
      const actor = { tenantId: newEntityId(), userId: newEntityId(), sessionId: newEntityId() };
      const registry = new OptimizationRegistry();
      registry.register(skillOptimizerContribution());
      const job = await first.create({
        ...actor,
        id: newEntityId(),
        kind: 'skill',
        version: 0,
        state: 'collecting',
        pin: skillOptimizerContribution().pin,
        origin: { inputId: newEntityId(), inputSeq: 1, requirement: 'optimize' },
        budget: budgetSchema.parse({}),
        candidates: [],
        usage: { calls: 0, tokens: 0, reservedTokens: 0, unknownCalls: 0 },
        cancelRequested: false,
        createdAt: new Date().toISOString()
      });
      expect((await second.create({ ...job, id: newEntityId() })).id).toBe(job.id);
      await Promise.all(
        [first, second].map((store) =>
          store.locked(actor, job.id, async (j, save) => {
            j.usage.calls++;
            await save();
          })
        )
      );
      expect((await first.get(actor, job.id))?.usage.calls).toBe(2);
      await first.locked(actor, job.id, async (j, save) => {
        j.activeStep = { kind: 'model', id: newEntityId(), tokenReservation: 100 };
        await save();
        await second.cancel(actor, job.id);
        await save();
        expect(j.cancelRequested).toBe(true);
      });
      expect((await second.get(actor, job.id))?.cancelRequested).toBe(true);
      expect(await second.get({ ...actor, userId: newEntityId() }, job.id)).toBeNull();
      job.suite = {
        id: newEntityId(),
        digest: optimizationDigest('one-suite'),
        repeats: 1,
        minGain: 0.05,
        development: [],
        holdout: []
      };
      await first.claimHoldout(job);
      await expect(second.claimHoldout(job)).rejects.toThrow('already_used');
    } finally {
      await dropTestSchema(pool, schema);
      await pool.end();
    }
  },
  60000
);
