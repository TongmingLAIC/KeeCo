import { describe, expect, it } from 'vitest';
import {
  ACP_ERROR,
  AcpAdmissionAuthority,
  AcpAgentRole,
  InMemoryAcpProtocolStore,
  executionPrincipalFromTransport,
  type AcpAuthorizationPort,
  type AcpProtocolStore,
  type AcpTransportPrincipal
} from '@keeco/protocol-acp';

const ALICE: AcpTransportPrincipal = {
  kind: 'user',
  id: 'user-alice',
  tenantId: 't1',
  workspaceId: 'ws-1'
};

const BOB_OTHER_SCOPE: AcpTransportPrincipal = {
  kind: 'user',
  id: 'user-bob',
  tenantId: 't2',
  workspaceId: 'ws-2'
};

function makeRole(overrides?: {
  protocolStore?: AcpProtocolStore;
  authorization?: AcpAuthorizationPort;
  admission?: { authority: AcpAdmissionAuthority; required?: boolean };
  executionScope?: { tenantId: string; workspaceId: string };
}) {
  const protocolStore = overrides?.protocolStore ?? new InMemoryAcpProtocolStore();
  const authorization: AcpAuthorizationPort = overrides?.authorization ?? {
    authenticate: async () => ALICE,
    authorize: async () => ({ allowed: true }),
    executionPrincipalOf: executionPrincipalFromTransport
  };
  const role = new AcpAgentRole({
    protocolStore,
    authorization,
    ...(overrides?.admission ? { admission: overrides.admission } : {}),
    ...(overrides?.executionScope ? { executionScope: overrides.executionScope } : {}),
    runService: {
      submit: async () => {
        throw new Error('unexpected submit');
      },
      cancel: async () => ({ outcome: 'rejected', reason: 'run-missing' })
    } as unknown as ConstructorParameters<typeof AcpAgentRole>[0]['runService'],
    runStore: {
      getRun: async () => null,
      listEvents: async () => ({
        events: [],
        cursor: 0,
        head: 0,
        gap: false,
        snapshotRequired: false
      }),
      listCalls: async () => []
    } as unknown as ConstructorParameters<typeof AcpAgentRole>[0]['runStore'],
    config: {
      agentInfo: { name: 'agent-lifecycle-test', version: '1.0.0' },
      profile: { agentKey: 'agent-lifecycle-test', agent: null, tools: [] },
      pollIntervalMs: 10
    }
  });
  return { role, protocolStore };
}

describe('AcpAgentRole lifecycle close fences and markClosed serialization', () => {
  it('openConnection() rejects with ADMISSION_CLOSED without persisting a connection when close() finishes during authenticate()', async () => {
    let authEntered!: () => void;
    const authStarted = new Promise<void>((resolve) => {
      authEntered = resolve;
    });
    let releaseAuth!: () => void;
    const authGate = new Promise<void>((resolve) => {
      releaseAuth = resolve;
    });

    const store = new InMemoryAcpProtocolStore();
    let storeOpenCalls = 0;
    const origOpen = store.openConnection.bind(store);
    store.openConnection = async (input) => {
      storeOpenCalls += 1;
      return origOpen(input);
    };

    const { role } = makeRole({
      protocolStore: store,
      authorization: {
        authenticate: async () => {
          authEntered();
          await authGate;
          return ALICE;
        },
        authorize: async () => ({ allowed: true }),
        executionPrincipalOf: executionPrincipalFromTransport
      }
    });

    const opening = role.openConnection({ transport: 'stdio', metadata: {} });
    await authStarted;
    await role.close();
    releaseAuth();

    await expect(opening).rejects.toMatchObject({ code: ACP_ERROR.ADMISSION_CLOSED });
    expect(storeOpenCalls).toBe(0);
  });

  it('openConnection() rolls back the persisted connection and revokes the admission handle when close() races with protocolStore.openConnection()', async () => {
    const authority = new AcpAdmissionAuthority();
    const minted = authority.mint({ subject: ALICE });

    const store = new InMemoryAcpProtocolStore();
    let storeEntered!: () => void;
    const storeStarted = new Promise<void>((resolve) => {
      storeEntered = resolve;
    });
    let releaseStore!: () => void;
    const storeGate = new Promise<void>((resolve) => {
      releaseStore = resolve;
    });

    let persistedConnectionId: string | null = null;
    const origOpen = store.openConnection.bind(store);
    store.openConnection = async (input) => {
      const record = await origOpen(input);
      persistedConnectionId = record.connectionId;
      storeEntered();
      await storeGate;
      return record;
    };

    const { role } = makeRole({
      protocolStore: store,
      admission: { authority, required: true }
    });

    const opening = role.openConnection({
      transport: 'stdio',
      metadata: {},
      admission: { handle: minted.handle }
    });
    await storeStarted;
    const closing = role.close();
    releaseStore();

    await expect(opening).rejects.toMatchObject({ code: ACP_ERROR.ADMISSION_CLOSED });
    await closing;

    expect(persistedConnectionId).not.toBeNull();
    const row = await store.getConnection(persistedConnectionId!);
    expect(row?.state).toBe('closed');
    expect(row?.closedAt).not.toBeNull();
    expect(authority.revalidate(minted.handle, persistedConnectionId!)).toEqual({
      ok: false,
      reason: 'unknown-handle'
    });
  });

  it('openConnection() revokes a claimed admission handle when execution-scope validation fails before bind()', async () => {
    const authority = new AcpAdmissionAuthority();
    const minted = authority.mint({ subject: BOB_OTHER_SCOPE });

    const { role } = makeRole({
      admission: { authority, required: true },
      executionScope: { tenantId: 't1', workspaceId: 'ws-1' }
    });

    await expect(
      role.openConnection({
        transport: 'stdio',
        metadata: {},
        admission: { handle: minted.handle }
      })
    ).rejects.toMatchObject({ code: ACP_ERROR.FORBIDDEN });

    // Claimed handle must be revoked on failure rather than left in claimed-unrevoked state.
    expect(authority.bind(minted.handle, 'conn-any')).toEqual({
      ok: false,
      reason: 'unknown-handle'
    });
  });

  it('markClosed() serializes concurrent callers so role.close() waits for in-flight stream-end teardown', async () => {
    const store = new InMemoryAcpProtocolStore();
    const { role } = makeRole({ protocolStore: store });
    const conn = await role.openConnection({ transport: 'stdio', metadata: {} });

    let closeEntered!: () => void;
    const closeStarted = new Promise<void>((resolve) => {
      closeEntered = resolve;
    });
    let releaseClose!: () => void;
    const closeGate = new Promise<void>((resolve) => {
      releaseClose = resolve;
    });

    const origClose = store.closeConnection.bind(store);
    store.closeConnection = async (input) => {
      closeEntered();
      await closeGate;
      return origClose(input);
    };

    const streamClose = conn.markClosed('stream-end');
    await closeStarted;

    setTimeout(releaseClose, 50);
    await role.close();

    // When role.close() resolves, protocolStore.closeConnection() must already have completed.
    const row = await store.getConnection(conn.connectionId);
    expect(row?.state).toBe('closed');
    expect(row?.closedAt).not.toBeNull();
    await streamClose;
  });
});
