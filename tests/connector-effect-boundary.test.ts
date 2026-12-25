import { expect, it, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { InMemoryCredentialStore } from '@keeco/credentials';
import {
  ConnectionsService,
  ConnectorInvokeError,
  personalOperations,
  requirePersonalGrant,
  type PersonalGrant,
  type ConnectorInvokeContext
} from '@keeco/connections';

async function fixture(invoke: PersonalGrant['invoke'], explicit = true) {
  const tenantId = newEntityId(),
    userId = newEntityId(),
    accountId = newEntityId();
  const refresh = vi.fn<PersonalGrant['refresh']>(async () => ({
    kind: 'refreshed',
    credential: {}
  }));
  const service = new ConnectionsService({
    resolveAccountId: async () => accountId,
    store: new InMemoryCredentialStore(),
    adapters: [
      {
        id: 'write-fixture',
        provider: 'write-fixture',
        version: '1.0.0',
        invoke: requirePersonalGrant,
        operations: personalOperations('write-fixture', [
          {
            id: 'write',
            title: 'Write',
            effect: 'external-unknown',
            ...(explicit ? { effectBoundary: 'explicit' as const } : {})
          }
        ]),
        personalGrant: { title: 'Write fixture', connect: async () => ({}), refresh, invoke }
      }
    ]
  });
  const auth = await service.connect({
    tenantId,
    userId,
    connectorId: 'write-fixture',
    visibility: 'personal',
    account: {}
  });
  return {
    service,
    refresh,
    invoke: (context: ConnectorInvokeContext = {}, timeoutMs = 5000) =>
      service.invoke(
        tenantId,
        userId,
        { connectorId: 'write-fixture', connectionId: auth.connectionId, operations: ['write'] },
        'write',
        {},
        context,
        timeoutMs
      )
  };
}

it.each([false, true])(
  'only permits a token refresh when no effect boundary was crossed (marked=%s)',
  async (marked) => {
    let calls = 0;
    const f = await fixture(async (_operation, _credential, _input, context) => {
      calls++;
      if (calls > 1) return { completed: true };
      if (marked) context.markEffectStarted!();
      throw new ConnectorInvokeError('token_expired', 'expired', true, true);
    });
    try {
      if (marked) {
        await expect(f.invoke()).rejects.toMatchObject({ code: 'connector_effect_unknown' });
        expect(calls).toBe(1);
        expect(f.refresh).not.toHaveBeenCalled();
      } else {
        await expect(f.invoke()).resolves.toEqual({ completed: true });
        expect(calls).toBe(2);
        expect(f.refresh).toHaveBeenCalledTimes(1);
      }
    } finally {
      f.service.close();
    }
  }
);

it.each([false, true])(
  'timeout preserves the reached boundary and blocks late writes (marked=%s)',
  async (marked) => {
    let continueWork!: () => void;
    const gate = new Promise<void>((resolve) => {
      continueWork = resolve;
    });
    let started!: () => void;
    const entered = new Promise<void>((resolve) => {
      started = resolve;
    });
    let completed!: () => void;
    const finished = new Promise<void>((resolve) => {
      completed = resolve;
    });
    let writes = 0;
    const f = await fixture(async (_operation, _credential, _input, context) => {
      try {
        if (marked) {
          context.markEffectStarted!();
          writes++;
        }
        started();
        await gate;
        context.markEffectStarted!();
        writes++;
        return {};
      } finally {
        completed();
      }
    });
    try {
      const pending = f.invoke({}, 50);
      const rejection = expect(pending).rejects.toMatchObject({
        code: marked ? 'connector_effect_unknown' : 'connector_timeout'
      });
      await entered;
      await rejection;
      continueWork();
      await finished;
      expect(writes).toBe(marked ? 1 : 0);
      expect(f.refresh).not.toHaveBeenCalled();
    } finally {
      continueWork();
      f.service.close();
      await finished;
    }
  }
);

it('treats an undeclared adapter write boundary conservatively and sanitizes its thrown secret', async () => {
  const f = await fixture(async () => {
    throw Error('do-not-return-this-secret');
  }, false);
  try {
    await expect(f.invoke()).rejects.toMatchObject({ code: 'connector_effect_unknown' });
  } finally {
    f.service.close();
  }
});
