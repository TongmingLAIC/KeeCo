import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { loadConfig } from '@keeco/config';
import { createPool, postgresEngine } from '@keeco/storage';
import {
  InMemoryWorkingCheckpointStore,
  SqlWorkingCheckpointStore,
  createWorkingCheckpoint,
  type WorkingCheckpointStore
} from '@keeco/agent-runtime';
import { workingCheckpointFixture } from './fixtures/working-checkpoint.js';
import { dropTestSchema, migrateTestSchema } from './helpers/bounded-test-database.js';

const configPath = resolve('.local/test-database.yaml');
let pool: Pool;
const schema = `working_checkpoint_${randomBytes(8).toString('hex')}`;
beforeAll(async () => {
  if (!existsSync(configPath)) return;
  const config = await loadConfig(configPath);
  if (!config.database) throw new Error('Missing database');
  pool = createPool({ ...config.database, schema }, () => {});
  await migrateTestSchema(pool, schema);
});
afterAll(async () => {
  if (pool) {
    await dropTestSchema(pool, schema);
    await pool.end();
  }
});
for (const mode of ['memory', 'pg'] as const)
  describe.skipIf(mode === 'pg' && !existsSync(configPath))(
    `working checkpoint store: ${mode}`,
    () => {
      async function fixture() {
        const runId = randomBytes(8).toString('hex');
        const checkpoint = createWorkingCheckpoint(workingCheckpointFixture(runId));
        const scope = { tenantId: 'tenant', workspaceId: 'workspace' };
        const store: WorkingCheckpointStore =
          mode === 'pg'
            ? new SqlWorkingCheckpointStore(postgresEngine(pool, { detached: true }))
            : new InMemoryWorkingCheckpointStore();
        if (mode === 'pg')
          await pool.query(
            `INSERT INTO agent_runs(id,tenant_id,workspace_id,authority,idempotency_key,idempotency_digest,status,input,budget,usage,lease_generation,barrier,driver_state,created_at,updated_at,execution_kind)
      VALUES($1,'tenant','workspace','fixture',$1,$1,'succeeded','{}','{}','{}',1,'null','null',now(),now(),'legacy')`,
            [runId]
          );
        return { store, scope, checkpoint, runId };
      }
      it('persists portable data and recognizes a lost-response retry without another revision', async () => {
        const { store, scope, checkpoint, runId } = await fixture();
        expect(await store.load(scope, runId)).toBeNull();
        expect(await store.save(scope, checkpoint, 0)).toMatchObject({
          outcome: 'written',
          record: { revision: 1 }
        });
        expect(await store.save(scope, checkpoint, 0)).toMatchObject({
          outcome: 'replayed',
          record: { revision: 1 }
        });
        const saved = (await store.load(scope, runId))!;
        expect(saved.checkpoint).toEqual(checkpoint);
        saved.checkpoint.prompt = 'mutated caller';
        expect((await store.load(scope, runId))!.checkpoint).toEqual(checkpoint);
        if (mode === 'pg')
          expect(
            (await new SqlWorkingCheckpointStore(postgresEngine(pool, { detached: true })).load(
              scope,
              runId
            ))!.checkpoint
          ).toEqual(checkpoint);
      });
      it('does not leak across namespaces and refuses stale concurrent writers', async () => {
        const { store, scope, checkpoint, runId } = await fixture();
        const alternative = createWorkingCheckpoint({
          ...workingCheckpointFixture(runId),
          prompt: 'another snapshot'
        });
        const writes = await Promise.all([
          store.save(scope, checkpoint, 0),
          store.save(scope, alternative, 0)
        ]);
        expect(writes.map((value) => value.outcome).sort()).toEqual(['conflict', 'written']);
        expect(await store.load({ ...scope, tenantId: 'other' }, runId)).toBeNull();
        expect(await store.load({ ...scope, workspaceId: 'other' }, runId)).toBeNull();
        await expect(store.save({ ...scope, tenantId: 'other' }, checkpoint, 0)).rejects.toThrow(
          'working_checkpoint_scope_denied'
        );
        expect(await store.remove({ ...scope, workspaceId: 'other' }, runId, 1)).toBe(false);
      });
      it('clears checkpoint content but retains a revision tombstone to prevent deletion/recreation ABA', async () => {
        const { store, scope, checkpoint, runId } = await fixture();
        await store.save(scope, checkpoint, 0);
        expect(await store.remove(scope, runId, 0)).toBe(false);
        expect(await store.remove(scope, runId, 1)).toBe(true);
        expect(await store.load(scope, runId)).toBeNull();
        const replacement = createWorkingCheckpoint({
          ...workingCheckpointFixture(runId),
          prompt: 'replacement'
        });
        expect(await store.save(scope, replacement, 0)).toMatchObject({
          outcome: 'written',
          record: { revision: 3 }
        });
        expect(await store.save(scope, checkpoint, 1)).toEqual({ outcome: 'conflict' });
        expect(await store.remove(scope, runId, 1)).toBe(false);
        expect((await store.load(scope, runId))!.checkpoint).toEqual(replacement);
        await store.remove(scope, runId, 3);
        if (mode === 'pg')
          expect(
            (
              await pool.query('SELECT data FROM agent_working_checkpoints WHERE run_id=$1', [
                runId
              ])
            ).rows
          ).toEqual([{ data: null }]);
      });
      it('rejects damaged input and invalid CAS versions without altering the saved head', async () => {
        const { store, scope, checkpoint, runId } = await fixture();
        await store.save(scope, checkpoint, 0);
        await expect(store.save(scope, { ...checkpoint, prompt: 'tampered' }, 1)).rejects.toThrow(
          'working_checkpoint_digest_mismatch'
        );
        await expect(store.save(scope, checkpoint, -1)).rejects.toThrow(
          'working_checkpoint_revision_invalid'
        );
        expect((await store.load(scope, runId))!.revision).toBe(1);
        if (mode === 'pg') {
          await pool.query(
            `UPDATE agent_working_checkpoints SET data=jsonb_set(data,'{prompt}','"corrupt"') WHERE run_id=$1`,
            [runId]
          );
          await expect(store.load(scope, runId)).rejects.toThrow(
            'working_checkpoint_digest_mismatch'
          );
          expect(await store.remove(scope, runId, 1)).toBe(true);
          await store.save(scope, checkpoint, 0);
          await pool.query('DELETE FROM agent_runs WHERE id=$1', [runId]);
          expect(
            (await pool.query('SELECT 1 FROM agent_working_checkpoints WHERE run_id=$1', [runId]))
              .rowCount
          ).toBe(0);
          await expect(store.save(scope, checkpoint, 0)).rejects.toThrow(
            'working_checkpoint_source_missing'
          );
        }
      });
    }
  );
