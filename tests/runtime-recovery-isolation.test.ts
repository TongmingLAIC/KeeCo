import { mkdtempDisposable } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import {
  AgentRunService,
  InMemoryRunStore,
  SqliteRunStore,
  type ServiceObservation
} from '@keeco/agent-runtime';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';

it.each(['memory', 'sqlite'])(
  'isolates a failed ledger read and rotates recovery past live runs (%s)',
  async (driver) => {
    await using root = await mkdtempDisposable(join(tmpdir(), 'keeco-recovery-'));
    const db = driver === 'sqlite' ? await SqliteDatabase.open(join(root.path, 'runs.db')) : null;
    try {
      const store = db ? await SqliteRunStore.open(db) : new InMemoryRunStore();
      const scope = { tenantId: newEntityId(), workspaceId: newEntityId() };
      const observations: ServiceObservation[] = [];
      const service = new AgentRunService({
        store,
        scope,
        authority: 'recovery',
        targets: [],
        onObservation: (event) => observations.push(event)
      });
      const now = new Date();
      const admit = async () => {
        const runId = newEntityId();
        await store.submitRun({
          ...scope,
          runId,
          taskId: newEntityId(),
          authority: 'recovery',
          idempotencyKey: runId,
          idempotencyDigest: runId,
          prompt: 'recover',
          tools: [],
          budget: { maxCalls: 10, maxAttemptsPerCall: 1, runDeadlineMs: 60_000 },
          binding: null,
          principal: null,
          history: null,
          now
        });
        return runId;
      };
      const ids = await Promise.all([admit(), admit(), admit()]);
      const [oldest, middle, newest] = ids.sort() as [string, string, string];
      const read = vi
        .spyOn(store, 'getRun')
        .mockRejectedValueOnce(new Error('private row payload'));
      const expired = vi.spyOn(store, 'recoverExpired');
      await service.recover(2);
      expect(expired).toHaveBeenCalledOnce();
      expect(observations).toContainEqual(
        expect.objectContaining({
          name: 'run.recovery_failed',
          runId: newest,
          message: 'run_recovery_read_failed'
        })
      );
      expect(JSON.stringify(observations)).not.toContain('private row payload');
      expect((await store.getRun(middle))?.status).toBe('running');
      expect((await store.getRun(oldest))?.status).toBe('pending');
      await service.cancel(middle);
      await admit();
      await service.recover(2);
      expect((await store.getRun(oldest))?.status).toBe('running');
      await service.recover(2);
      expect((await store.getRun(newest))?.status).toBe('running');
      expect(await store.listCalls(oldest)).toHaveLength(1);
      const claimed = await store.claimDispatch({
        workerId: newEntityId(),
        leaseTtlMs: 1000,
        now: new Date(),
        canAdvance: async ({ id }) => id === newest
      });
      expect(claimed?.run.id).toBe(newest);
      expect(await store.listCalls(oldest)).toMatchObject([
        { status: 'intended', attemptCount: 0 }
      ]);
      read.mockRestore();
      expired.mockRestore();
      await service.quiesce();
    } finally {
      await db?.close();
    }
  }
);
