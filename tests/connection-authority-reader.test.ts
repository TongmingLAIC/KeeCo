import { expect, it, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { credentialKey, InMemoryCredentialStore } from '@keeco/credentials';
import {
  CONNECTION_SCOPE,
  ConnectionsService,
  createInMemoryTestConnector,
  type ConnectorInvokeContext,
  type ConnectionRecord
} from '@keeco/connections';

it('revalidates every live authority fact using only the supplied host transaction readers', async () => {
  const tenantId = newEntityId(),
    userId = newEntityId(),
    otherId = newEntityId();
  const store = new InMemoryCredentialStore();
  const resolveAccountId = vi.fn(async () => userId);
  const handle = createInMemoryTestConnector();
  let authority: NonNullable<ConnectorInvokeContext['authority']> | undefined;
  const service = new ConnectionsService({
    store,
    resolveAccountId,
    adapters: [
      {
        ...handle.adapter,
        personalGrant: {
          ...handle.adapter.personalGrant,
          invoke: async (_operation, _credential, _input, context) => {
            authority = context.authority;
            return {};
          }
        }
      }
    ]
  });
  try {
    const connected = await service.connect({
      tenantId,
      userId,
      connectorId: handle.adapter.id,
      visibility: 'personal',
      account: {}
    });
    await service.invoke(
      tenantId,
      userId,
      {
        connectorId: handle.adapter.id,
        connectionId: connected.connectionId,
        operations: ['echo']
      },
      'echo',
      {}
    );
    expect(authority).toBeDefined();
    const key = credentialKey(CONNECTION_SCOPE, connected.connectionId);
    const record = (await store.readRecord(tenantId, key)) as ConnectionRecord;
    let latest: unknown = record;
    const reader = {
      resolveAccountId: vi.fn(async () => userId),
      readRecord: vi.fn(async () => latest)
    };
    // Any accidental pool read would fail instead of being hidden by ample capacity.
    resolveAccountId.mockRejectedValue(
      new Error('Pool unavailable while transaction owns connection')
    );
    vi.spyOn(store, 'readRecord').mockRejectedValue(new Error('Use the transaction reader'));
    await authority!.revalidate(reader);
    expect(reader.readRecord).toHaveBeenCalledWith(tenantId, key);
    expect(reader.resolveAccountId).toHaveBeenCalledWith(tenantId, userId);
    reader.resolveAccountId.mockResolvedValueOnce(otherId);
    await expect(authority!.revalidate(reader)).rejects.toMatchObject({
      code: 'connector_unauthorized'
    });
    for (const [change, code] of [
      [{ status: 'revoked' }, 'connector_revoked'],
      [{ grantedOperations: ['wait'] }, 'connector_scope_insufficient'],
      [{ ownerAccountId: otherId }, 'connector_unauthorized'],
      [{ credentialRevision: record.credentialRevision + 1 }, 'connector_expired']
    ] as const) {
      latest = { ...record, ...change };
      await expect(authority!.revalidate(reader)).rejects.toMatchObject({ code });
    }
    latest = undefined;
    await expect(authority!.revalidate(reader)).rejects.toMatchObject({
      code: 'connector_not_found'
    });
    latest = record;
    service.close();
    await expect(authority!.revalidate(reader)).rejects.toMatchObject({
      code: 'connector_unavailable'
    });
  } finally {
    service.close();
  }
});
