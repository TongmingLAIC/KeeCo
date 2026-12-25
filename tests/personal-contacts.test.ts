import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { SqliteDatabase } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import type { ApplicationInvocation } from '@keeco/contracts';
import { PersonalContacts, personalContactTools } from '@keeco/plugins/directory';
import { executionValueDigest, type RunRecord } from '@keeco/agent-runtime';

it('requires native dispatch evidence and refuses contacts after final read revocation', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-contacts-native-'));
  const db = await SqliteDatabase.open(join(root, 'contacts.sqlite'));
  const ownerId = newEntityId();
  const runId = newEntityId();
  const run = { id: runId } as RunRecord;
  let checks = 0;
  const service = await PersonalContacts.sqlite(
    db,
    async (_invocation, _ownerId, _capability, action) => action()
  );
  try {
    const tools = personalContactTools(
      () => service,
      async (_run, capability, input) => {
        checks += 1;
        if (checks > 1) throw new Error('directory_revoked');
        return {
          ownerId,
          invocation: {
            kind: 'agent',
            principal: {
              kind: 'agent-run',
              runId,
              delegationId: newEntityId(),
              scope: { tenantId: 'local', userId: ownerId },
              initiator: {
                kind: 'account',
                accountId: ownerId,
                scope: { tenantId: 'local', userId: ownerId },
                proof: { kind: 'session', sessionId: newEntityId() }
              }
            },
            context: {
              capabilityId: capability,
              callId: 'tool:read-one',
              argumentsDigest: executionValueDigest(input)
            },
            withCommitGuard: (action) => action()
          }
        };
      }
    );
    const read = tools.find((tool) => tool.id === 'directory.read')!;
    await expect(read.run({}, run, undefined, { callId: 'read-one' })).rejects.toThrow(
      'application_native_dispatch_required'
    );
    expect(checks).toBe(0);
    await expect(
      read.run({}, run, undefined, {
        callId: 'read-one',
        native: {
          kind: 'native-tool',
          runId,
          runtimeSessionId: newEntityId(),
          writerFence: 'test-fence',
          callId: 'tool:read-one',
          attemptId: newEntityId(),
          generation: 1,
          bindingDigest: 'test-binding'
        }
      })
    ).rejects.toThrow('directory_revoked');
    expect(checks).toBe(2);
  } finally {
    service.dispose();
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});

it('refuses a queued contact mutation after its owning host is disposed', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-contacts-lifetime-'));
  const db = await SqliteDatabase.open(join(root, 'contacts.sqlite'));
  const ownerId = newEntityId();
  let release!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const waiting = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const service = await PersonalContacts.sqlite(
    db,
    async (_invocation, _ownerId, _capability, action) => {
      entered();
      await gate;
      return action();
    }
  );
  const invocation: ApplicationInvocation = {
    kind: 'human',
    principal: {
      kind: 'account',
      accountId: ownerId,
      scope: { tenantId: 'local', userId: ownerId },
      proof: { kind: 'session', sessionId: newEntityId() }
    }
  };
  try {
    const pending = service
      .forInvocation(invocation)
      .create(ownerId, { name: '不能保存', commandKey: 'disposed' });
    await waiting;
    service.dispose();
    release();
    await expect(pending).rejects.toThrow('directory_host_unavailable');
    expect((await db.query('SELECT * FROM personal_contacts')).rows).toHaveLength(0);
  } finally {
    release();
    service.dispose();
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});
