import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import { openSqliteSessionStore } from '@keeco/session';
import { SessionService } from '../packages/plugins/src/modules/sessions/service/src/service.js';
import { localSessionAdmission } from './helpers/local-stores.js';

it.each(['after-accept', 'during-dispatch'] as const)(
  'requeues input revoked %s without charging a delivery failure or inheriting an expired predicate',
  async (moment) => {
    const root = await mkdtemp(join(tmpdir(), 'keeco-service-policy-'));
    const db = await SqliteDatabase.open(join(root, 'session.sqlite'));
    try {
      await db.query('CREATE TABLE application_test_policy (revision INTEGER NOT NULL)');
      await db.query('INSERT INTO application_test_policy VALUES (1)');
      const store = await openSqliteSessionStore(db);
      const admission = localSessionAdmission(db, {
        ownsExecution: async () => true,
        liveRootExists: async () => false,
        targetRun: async () => null,
        liveRunIds: async () => [],
        latestMainlineStatus: async () => null,
        liveRootRun: async () => null,
        mainlineRun: async () => null,
        liveRuns: async () => [],
        inputRun: async () => null,
        sessionHasLiveRuns: async () => false
      });
      const accept = admission.accept.bind(admission);
      let revoke!: () => void;
      const revoked = new Promise<void>((resolve) => {
        revoke = resolve;
      }).then(() => db.query('UPDATE application_test_policy SET revision=2'));
      admission.accept = async (input) => {
        const result = await accept(input);
        // This already-created continuation belongs to the policy writer's
        // context, not the service's AsyncLocalStorage guard interval.
        if (moment === 'after-accept') {
          revoke();
          await revoked;
        }
        return result;
      };
      let dispatched = 0;
      const application: NonNullable<
        ConstructorParameters<typeof SessionService>[0]['application']
      > = {
        async withPermissions(_principal, _required, task) {
          const row = (await db.query('SELECT revision FROM application_test_policy')).rows[0];
          if (row?.revision !== 1)
            throw Object.assign(new Error('denied'), { applicationPublicMessage: 'denied' });
          return db.withCommitGuard(
            [{ sql: 'SELECT 1 FROM application_test_policy WHERE revision=1', expectRows: 1 }],
            task
          );
        }
      };
      const service = new SessionService({
        store,
        admission,
        application,
        execution: {
          preflight: async () => ({ ok: true }),
          submitRun: async () => {
            if (moment === 'during-dispatch' && dispatched === 0) {
              revoke();
              await revoked;
              // A final ledger write must still honor its enlisted policy predicate.
              await db.query('SELECT revision FROM application_test_policy');
            }
            dispatched++;
            return { outcome: 'deferred', reason: 'session_busy' };
          },
          cancelRun: async () => true
        }
      });
      const scope = { tenantId: newEntityId(), workspaceId: newEntityId() };
      const actor = { type: 'human' as const, id: newEntityId() };
      const draft = await service.createDraft(scope.tenantId, actor);
      const result = await service.submit(scope, actor, {
        submissionToken: draft.submissionToken,
        kind: 'advance',
        text: '原始待恢复输入'
      });
      expect(result).toMatchObject({ ok: true });
      if (!result.ok) throw new Error('Expected accepted input');
      expect(dispatched).toBe(0);
      expect(await admission.listInputs(scope, result.sessionId)).toMatchObject([
        { status: 'queued', blockedReason: null, content: '原始待恢复输入' }
      ]);
      await db.query('UPDATE application_test_policy SET revision=1');
      await service.resumeSession(scope, result.sessionId);
      expect(dispatched).toBe(1);
    } finally {
      await db.close();
      await rm(root, { recursive: true, force: true });
    }
  }
);
