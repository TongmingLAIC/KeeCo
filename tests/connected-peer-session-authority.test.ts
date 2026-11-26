import { createServer } from 'node:http';
import { expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import type { AccountConnection } from '@keeco/identity/portable';
import { ConnectedPeerSessions } from '../packages/connections/src/connected-peer-sessions.js';
import type { PeerSessionRequest } from '../packages/connections/src/peer-sessions.js';

// Transport/authority contract only. Real HTTP, no model or model substitute.
async function world() {
  let directoryStatus = 200,
    businessStatus = 200;
  let beforeBusinessReply = () => {};
  let verifying = () => {};
  const requests: string[] = [];
  const connection: AccountConnection = {
    id: newEntityId(),
    ownerId: newEntityId(),
    accountId: newEntityId(),
    deviceId: newEntityId(),
    instanceId: newEntityId(),
    baseUrl: '',
    targetScope: 'isolated-authority-test',
    state: 'connected'
  };
  let links = [connection];
  const session = {
    id: newEntityId(),
    title: 'test',
    lifecycle: 'active',
    updatedAt: new Date().toISOString(),
    pairingId: newEntityId(),
    grantId: newEntityId(),
    actions: ['read']
  };
  const server = createServer(async (req, res) => {
    for await (const chunk of req) void chunk;
    requests.push(req.url!);
    const discovery = req.url!.endsWith('/sessions');
    if (!discovery) beforeBusinessReply();
    res.writeHead(discovery ? directoryStatus : businessStatus, {
      'content-type': 'application/json'
    });
    res.end(
      JSON.stringify(
        discovery
          ? {
              deviceId: connection.instanceId,
              accountId: connection.accountId,
              sourceDeviceId: connection.deviceId,
              sessions: [session]
            }
          : { status: 200, body: { accepted: true } }
      )
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('HTTP listener missing');
  connection.baseUrl = `http://127.0.0.1:${address.port}`;
  const client = new ConnectedPeerSessions({
    links: { list: async () => links.map((row) => ({ ...row })) },
    credentials: {
      outboundCredentialOf: async () => ({
        kind: 'ok',
        baseUrl: connection.baseUrl,
        deviceKey: 'isolated-transport-test',
        targetScope: connection.targetScope,
        generation: 1,
        expiresAt: null,
        targetTenantId: newEntityId(),
        learnedAt: Date.now(),
        updatedAt: Date.now()
      })
    },
    verifyInstance: async () => {
      verifying();
    }
  });
  const request: PeerSessionRequest = {
    version: 1,
    pairingId: session.pairingId,
    grantId: session.grantId,
    targetDeviceId: connection.instanceId!,
    sessionId: session.id,
    method: 'GET',
    path: `/api/v1/sessions/${session.id}`,
    query: {}
  };
  return {
    client,
    connection,
    session,
    request,
    requests,
    setLinks: (value: AccountConnection[]) => {
      links = value;
    },
    discoveryFails: (status = 503) => {
      directoryStatus = status;
    },
    businessFails: () => {
      businessStatus = 503;
    },
    onVerify: (fn: () => void) => {
      verifying = fn;
    },
    onReply: (fn: () => void) => {
      beforeBusinessReply = fn;
    },
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve()))
      );
    }
  };
}

it('selects a connected link even when an older revoked link names the same instance', async () => {
  const w = await world();
  try {
    w.setLinks([{ ...w.connection, id: newEntityId(), state: 'revoked' }, w.connection]);
    expect(await w.client.request(w.connection.ownerId, w.request)).toMatchObject({ status: 200 });
    expect(w.requests).toHaveLength(2);
  } finally {
    await w.close();
  }
});

it('revalidates cached directories against the full reconnect authority', async () => {
  const w = await world();
  try {
    await w.client.list(w.connection.ownerId);
    w.connection.accountId = newEntityId();
    w.session.grantId = newEntityId();
    expect(await w.client.request(w.connection.ownerId, w.request)).toBeNull();
    expect(w.requests).toEqual(Array(2).fill('/api/v1/device-resources/sessions'));
  } finally {
    await w.close();
  }
});

it('rejects a connection change during verification before dispatch', async () => {
  const w = await world();
  try {
    await w.client.list(w.connection.ownerId);
    w.onVerify(() => {
      w.connection.accountId = newEntityId();
    });
    await expect(w.client.request(w.connection.ownerId, w.request)).rejects.toThrow();
    expect(w.requests).toHaveLength(1);
  } finally {
    await w.close();
  }
});

it('suppresses a response after authority changes without repeating the dispatched request', async () => {
  const w = await world();
  try {
    w.onReply(() => {
      w.connection.accountId = newEntityId();
    });
    await expect(w.client.request(w.connection.ownerId, w.request)).rejects.toThrow();
    expect(w.requests.filter((path) => path.endsWith('/session-request'))).toHaveLength(1);
  } finally {
    await w.close();
  }
});

it('permits discovery fallback but never returns fallback after a dispatched business failure', async () => {
  const w = await world();
  try {
    w.businessFails();
    await expect(w.client.request(w.connection.ownerId, w.request)).rejects.toThrow();
    expect(w.requests.filter((path) => path.endsWith('/session-request'))).toHaveLength(1);
    w.discoveryFails();
    await w.client.list(w.connection.ownerId); // Failed refresh invalidates its cache.
    expect(await w.client.request(w.connection.ownerId, w.request)).toBeNull();
    expect(w.requests.filter((path) => path.endsWith('/session-request'))).toHaveLength(1);
  } finally {
    await w.close();
  }
});

it('enumerates local devices without network calls and targets only the selected device', async () => {
  const w = await world();
  try {
    w.onVerify(() => {
      throw new Error('metadata must not verify remote host');
    });
    expect(await w.client.list(w.connection.ownerId, false, { devicesOnly: true })).toEqual([
      expect.objectContaining({
        deviceId: w.connection.instanceId,
        state: 'checking',
        sessions: []
      })
    ]);
    expect(await w.client.list(w.connection.ownerId, false, { deviceId: newEntityId() })).toEqual(
      []
    );
    expect(w.requests).toEqual([]);
    w.onVerify(() => {});
    expect(
      await w.client.list(w.connection.ownerId, false, { deviceId: w.connection.instanceId! })
    ).toEqual([expect.objectContaining({ state: 'available', sessionsState: 'ready' })]);
    expect(w.requests).toHaveLength(1);
  } finally {
    await w.close();
  }
});

it('distinguishes network failure from changed authority and never exposes stale sessions', async () => {
  const w = await world();
  try {
    await w.client.list(w.connection.ownerId);
    w.discoveryFails();
    expect(await w.client.list(w.connection.ownerId)).toEqual([
      expect.objectContaining({ state: 'unavailable', sessions: [] })
    ]);
    w.discoveryFails(403);
    expect(await w.client.list(w.connection.ownerId)).toEqual([
      expect.objectContaining({ state: 'blocked', sessions: [] })
    ]);
  } finally {
    await w.close();
  }
});
