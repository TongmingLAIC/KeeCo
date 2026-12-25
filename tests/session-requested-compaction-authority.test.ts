// Session authorization protocol only. No model, model adapter, or generated summary.
import { recordedResultFacts } from '@keeco/plugins/composition/recorded-results';
import { expect, it, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import {
  createMemorySessionCore,
  InMemorySessionStore,
  InMemorySessionAdmission,
  SessionContextService
} from '@keeco/session';
import { createRequestedSessionCompaction } from '../apps/api/src/session-context-compaction.js';

async function fixture() {
  const core = createMemorySessionCore();
  const store = new InMemorySessionStore(core);
  const admission = new InMemorySessionAdmission(core);
  const tenantId = newEntityId(),
    userId = newEntityId(),
    sessionId = newEntityId();
  const workspaceId = newEntityId();
  const scope = { tenantId };
  await store.createSession({
    tenantId,
    sessionId,
    workspaceId,
    ownerId: userId,
    ownerType: 'human',
    title: 'Original session',
    now: new Date()
  });
  const context = new SessionContextService({
    recordedResults: recordedResultFacts,
    store,
    admission,
    runs: { getRun: async () => null }
  });
  const controller = new AbortController();
  return {
    store,
    admission,
    context,
    workspaceId,
    scope,
    sessionId,
    controller,
    input: { tenantId, userId, sessionId, modelId: 'unused', signal: controller.signal }
  };
}

it('refuses a session outside the configured workspace before handing history to the compactor', async () => {
  const f = await fixture();
  let entered = false;
  const request = createRequestedSessionCompaction({
    ...f,
    workspaceId: newEntityId(),
    compact: async () => {
      entered = true;
      return null;
    }
  });
  await expect(request(f.input)).rejects.toThrow();
  expect(entered).toBe(false);
});

it.each(['stop', 'cancel'] as const)(
  'rechecks %s after the final awaited application authorization before allowing disclosure',
  async (change) => {
    const f = await fixture();
    let validating = false,
      afterSnapshot = false,
      crossedBoundary = false;
    const request = createRequestedSessionCompaction({
      ...f,
      application: {
        async withPermissions(_principal, permissions, task) {
          const result = await task();
          if (validating && permissions.length === 1) afterSnapshot = true;
          else if (afterSnapshot && permissions.includes('sessions.send')) {
            afterSnapshot = false;
            if (change === 'cancel') f.controller.abort(new Error('request canceled'));
            else {
              const current = (await f.store.getSession(f.scope, f.sessionId))!;
              expect(
                await f.store.bumpStopEpoch(
                  f.scope,
                  f.sessionId,
                  current.stopEpoch,
                  new Date(),
                  true
                )
              ).toHaveProperty('outcome', 'bumped');
            }
          }
          return result;
        }
      },
      // Exercise the real validator contract without calling or replacing a model.
      compact: async (input) => {
        validating = true;
        await input.validate();
        crossedBoundary = true;
        return null;
      }
    });
    await expect(request(f.input)).rejects.toThrow();
    expect(crossedBoundary).toBe(false);
    expect(
      (await f.store.listEvents(f.scope, f.sessionId, { limit: 100 })).events.some(
        (event) => event.type === 'context.compacted'
      )
    ).toBe(false);
  }
);

it('allows the unchanged original owner through the validation protocol', async () => {
  const f = await fixture();
  let verified = false;
  const request = createRequestedSessionCompaction({
    ...f,
    compact: async (input) => {
      await input.validate();
      verified = true;
      return null;
    }
  });
  await expect(request(f.input)).resolves.toEqual({ status: 'unchanged' });
  expect(verified).toBe(true);
});

it('rejects a stop while awaiting the final queue read instead of using the earlier Session row', async () => {
  const f = await fixture();
  let validating = false,
    afterSnapshot = false,
    crossedBoundary = false;
  const listInputs = f.admission.listInputs.bind(f.admission);
  const delayedRead = vi.spyOn(f.admission, 'listInputs').mockImplementation(async (...args) => {
    const result = await listInputs(...args);
    if (afterSnapshot) {
      afterSnapshot = false;
      const session = (await f.store.getSession(f.scope, f.sessionId))!;
      await f.store.bumpStopEpoch(f.scope, f.sessionId, session.stopEpoch, new Date(), true);
    }
    return result;
  });
  const request = createRequestedSessionCompaction({
    ...f,
    application: {
      async withPermissions(_principal, permissions, task) {
        const result = await task();
        if (validating && permissions.length === 1) afterSnapshot = true;
        return result;
      }
    },
    compact: async (input) => {
      validating = true;
      await input.validate();
      crossedBoundary = true;
      return null;
    }
  });
  try {
    await expect(request(f.input)).rejects.toThrow();
    expect(crossedBoundary).toBe(false);
  } finally {
    delayedRead.mockRestore();
  }
});
