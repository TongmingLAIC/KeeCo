import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { createPool, postgresIsolatedEngine } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import {
  SqlOptimizationStore,
  budgetSchema,
  type OptimizationJob
} from '@keeco/optimization-runtime';
import { skillOptimizerContribution } from '@keeco/skill-optimizer';

it.skipIf(!existsSync('.local/test-database.yaml'))(
  'preserves UUID owners and admits existing legacy identity references without losing isolation or holdout claims',
  async () => {
    const base = await loadConfig('.local/test-database.yaml');
    const schema = `optimization_identity_${randomBytes(8).toString('hex')}`;
    const pool = createPool({ ...base.database!, schema }, () => {});
    const job = (tenantId: string, userId: string): OptimizationJob => ({
      id: newEntityId(),
      tenantId,
      userId,
      sessionId: newEntityId(),
      kind: 'skill',
      version: 0,
      state: 'collecting',
      pin: skillOptimizerContribution().pin,
      origin: {
        inputId: newEntityId(),
        inputSeq: 1,
        requirement: 'Review provided-source analysis'
      },
      budget: budgetSchema.parse({}),
      candidates: [],
      usage: { calls: 0, tokens: 0, reservedTokens: 0, unknownCalls: 0 },
      cancelRequested: false,
      createdAt: new Date().toISOString(),
      suite: {
        id: newEntityId(),
        digest: 'suite',
        repeats: 1,
        minGain: 0.05,
        development: [],
        holdout: [
          { id: 'case', prompt: 'source analysis', checks: ['S1'], weight: 1, critical: true }
        ]
      }
    });
    try {
      await pool.query(`CREATE SCHEMA "${schema}"`);
      await pool.query(await readFile('migrations/0230_session_optimizations.sql', 'utf8'));
      const store = new SqlOptimizationStore(postgresIsolatedEngine(pool));
      const existing = job(newEntityId(), newEntityId());
      await store.create(existing);
      await store.claimHoldout(existing);
      await pool.query(
        await readFile('migrations/0231_optimization_identity_references.sql', 'utf8')
      );
      expect(await store.get(existing, existing.id)).toEqual(existing);
      await expect(store.claimHoldout(existing)).rejects.toThrow(
        'optimization_holdout_already_used'
      );
      const legacy = job('legacy-space', 'legacy-imported-owner');
      await store.create(legacy);
      expect((await store.create({ ...legacy, id: newEntityId() })).id).toBe(legacy.id);
      expect(await store.list(legacy)).toEqual([legacy]);
      expect(await store.get({ ...legacy, userId: 'another-owner' }, legacy.id)).toBeNull();
      await store.claimHoldout(legacy);
      await expect(store.claimHoldout(legacy)).rejects.toThrow('optimization_holdout_already_used');
      await store.locked(legacy, legacy.id, async (current, save) => {
        current.failure = 'kept';
        await save();
      });
      expect((await store.get(legacy, legacy.id))?.failure).toBe('kept');
      await store.cancel(legacy, legacy.id);
      expect((await store.get(legacy, legacy.id))?.cancelRequested).toBe(true);
    } finally {
      await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await pool.end();
    }
  }
);
