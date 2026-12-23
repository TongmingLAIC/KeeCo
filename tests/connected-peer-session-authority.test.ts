import { createServer } from 'node:http';
import { expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import type { AccountConnection } from '@keeco/identity/portable';
import { ConnectedPeerSessions } from '../packages/connections/src/connected-peer-sessions.js';
import type { PeerSessionRequest } from '../packages/connections/src/peer-sessions.js';

const composer = {
  models: [{ modelId: 'remote' }],
  defaultModelId: 'remote',
  projectCreation: true
};

// Transport/authority contract only. Real HTTP, no model or model substitute.
async function world() {
  let directoryStatus = 200,
    businessStatus = 200;
  let accountDirectory:
    { accountPairingId: string; nextCursor: string | null; canCreateSession?: boolean } | undefined;
  let rejectContext = false;
  let composerMode: 'owner' | 'legacy' | 'unscoped' = 'owner';
  const creates: unknown[] = [];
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
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const url = new URL(req.url!, 'http://loopback');
    requests.push(url.pathname);
    const discovery = url.pathname.endsWith('/sessions');
    if (url.pathname.endsWith('/sessions-create'))
      creates.push(JSON.parse(Buffer.concat(chunks).toString()));
    const wantsComposer = url.searchParams.get('composer') === 'true';
    if (!discovery) beforeBusinessReply();
    const status =
      discovery &&
      ((rejectContext && url.searchParams.has('context')) ||
        (composerMode === 'legacy' && wantsComposer))
        ? 400
        : discovery
          ? directoryStatus
          : businessStatus;
    res.writeHead(status, {
      'content-type': 'application/json'
    });
    res.end(
      JSON.stringify(
        status === 429
          ? { error: { code: 'peer_rate_limited' } }
          : discovery
            ? {
                deviceId: connection.instanceId,
                accountId: connection.accountId,
                sourceDeviceId: connection.deviceId,
                ...accountDirectory,
                ...(wantsComposer && (accountDirectory || composerMode === 'unscoped')
                  ? { composer }
                  : {}),
                canCreateSession:
                  req.headers['x-keeco-peer-session-create'] === '1'
                    ? accountDirectory?.canCreateSession
                    : undefined,
                sessions:
                  accountDirectory && url.searchParams.get('cursor')
                    ? []
                    : [
                        {
                          ...session,
                          ...(accountDirectory && url.searchParams.get('context') === 'true'
                            ? {
                                liveRun: { status: 'waiting' },
                                project: { id: session.pairingId, name: 'Remote project' },
                                ...(url.searchParams.get('metadata') === 'true'
                                  ? {
                                      scheduledTask: true,
                                      scheduledTaskId: session.id,
                                      scheduledTaskName: '日报',
                                      scheduledAt: session.updatedAt
                                    }
                                  : {})
                              }
                            : {})
                        }
                      ]
              }
            : url.pathname.endsWith('/sessions-create')
              ? { sessionId: session.id }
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
    useAccountDirectory(canCreateSession?: boolean) {
      session.grantId = session.pairingId;
      request.grantId = request.pairingId;
      accountDirectory = {
        accountPairingId: session.pairingId,
        nextCursor: 'next-page',
        ...(canCreateSession ? { canCreateSession } : {})
      };
    },
    requests,
    creates,
    composerMode: (mode: typeof composerMode) => {
      composerMode = mode;
    },
    setLinks: (value: AccountConnection[]) => {
      links = value;
    },
    discoveryFails: (status = 503) => {
      directoryStatus = status;
    },
    businessFails: (status = 503) => {
      businessStatus = status;
    },
    legacyDirectory: () => {
      rejectContext = true;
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

it('creates only on the verified account pairing with advertised creation access', async () => {
  const w = await world();
  const input = {
    deviceId: w.connection.instanceId!,
    pairingId: w.session.pairingId,
    commandKey: newEntityId()
  };
  try {
    await expect(w.client.create(w.connection.ownerId, input)).rejects.toMatchObject({
      statusCode: 403
    });
    w.useAccountDirectory();
    await expect(w.client.create(w.connection.ownerId, input)).rejects.toMatchObject({
      statusCode: 403
    });
    w.useAccountDirectory(true);
    expect(await w.client.list(w.connection.ownerId)).toMatchObject([{ canCreateSession: true }]);
    await expect(
      w.client.create(w.connection.ownerId, { ...input, pairingId: newEntityId() })
    ).rejects.toMatchObject({ statusCode: 403 });
    expect(await w.client.create(newEntityId(), input)).toBeNull();
    expect(w.requests).not.toContain('/api/v1/device-resources/sessions-create');
    w.setLinks([{ ...w.connection, id: newEntityId(), accountId: newEntityId() }, w.connection]);
    expect(await w.client.create(w.connection.ownerId, input)).toEqual({ sessionId: w.session.id });
    expect(
      await w.client.request(w.connection.ownerId, {
        ...w.request,
        method: 'POST',
        path: '/api/v1/session-drafts',
        body: { sessionId: w.session.id }
      })
    ).toMatchObject({ status: 200 });
  } finally {
    await w.close();
  }
});

it('projects paginated account access and sends a saved account link through the connected authority', async () => {
  const w = await world();
  try {
    w.useAccountDirectory();
    const oldId = newEntityId();
    w.request.sessionId = oldId;
    w.request.path = `/api/v1/sessions/${oldId}`;
    expect(await w.client.request(w.connection.ownerId, w.request)).toMatchObject({ status: 200 });
    expect(w.requests).toEqual([
      '/api/v1/device-resources/sessions',
      '/api/v1/device-resources/session-request'
    ]);
    const [first] = await w.client.list(w.connection.ownerId);
    expect(first).toMatchObject({
      pairingId: w.session.pairingId,
      platform: 'web',
      composer,
      nextCursor: 'next-page',
      sessions: [
        {
          ...w.session,
          liveRun: { status: 'waiting' },
          project: { id: w.session.pairingId, name: 'Remote project' },
          scheduledTask: true,
          scheduledTaskId: w.session.id,
          scheduledTaskName: '日报',
          scheduledAt: w.session.updatedAt
        }
      ]
    });
    const [next] = await w.client.list(w.connection.ownerId, {
      deviceId: w.connection.instanceId!,
      cursor: first!.nextCursor
    });
    expect(next).toMatchObject({ sessionsState: 'empty', sessions: [] });
    expect(next?.composer).toBeUndefined();
  } finally {
    await w.close();
  }
});

it('keeps cloud project creation on the advertised account and rejects legacy or unscoped metadata', async () => {
  const w = await world();
  try {
    const { ownerId, accountId, deviceId: sourceDeviceId } = w.connection;
    w.composerMode('unscoped');
    expect(await w.client.list(ownerId)).toMatchObject([{ state: 'blocked', sessions: [] }]);
    w.useAccountDirectory(true);
    const input = {
      deviceId: w.connection.instanceId!,
      pairingId: w.session.pairingId,
      projectId: newEntityId(),
      commandKey: newEntityId()
    };
    w.composerMode('legacy');
    const [legacy] = await w.client.list(ownerId);
    expect(legacy?.composer).toBeUndefined();
    expect(legacy?.sessions[0]?.scheduledTask).toBe(true);
    await expect(w.client.create(ownerId, input)).rejects.toMatchObject({
      code: 'peer_resource_denied'
    });
    expect(w.creates).toEqual([]);
    w.composerMode('owner');
    expect(await w.client.create(ownerId, input)).toEqual({ sessionId: w.session.id });
    expect(w.creates).toEqual([{ ...input, accountId, sourceDeviceId }]);
  } finally {
    await w.close();
  }
});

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

it('opens a verified link after optional discovery fails and preserves the remote business refusal', async () => {
  const w = await world();
  try {
    w.legacyDirectory();
    expect(await w.client.list(w.connection.ownerId)).toMatchObject([
      { state: 'available', sessions: [{ id: w.session.id }] }
    ]);
    w.discoveryFails();
    expect(await w.client.list(w.connection.ownerId)).toMatchObject([
      { state: 'unavailable', sessions: [] }
    ]);
    expect(await w.client.request(w.connection.ownerId, w.request)).toMatchObject({ status: 200 });
    w.businessFails(429);
    await expect(w.client.request(w.connection.ownerId, w.request)).rejects.toMatchObject({
      code: 'peer_rate_limited',
      statusCode: 429
    });
    expect(w.requests.filter((path) => path.endsWith('/session-request'))).toHaveLength(2);
    w.discoveryFails(403);
    await w.client.list(w.connection.ownerId);
    await expect(w.client.request(w.connection.ownerId, w.request)).rejects.toMatchObject({
      statusCode: 403
    });
    expect(w.requests.filter((path) => path.endsWith('/session-request'))).toHaveLength(2);
  } finally {
    await w.close();
  }
});

it('opens a saved read when a fresh directory is unavailable, without dispatching an unverified write', async () => {
  const w = await world();
  try {
    w.discoveryFails(503);
    expect(await w.client.request(w.connection.ownerId, w.request)).toMatchObject({ status: 200 });
    await expect(
      w.client.request(w.connection.ownerId, {
        ...w.request,
        method: 'POST',
        path: '/api/v1/session-drafts',
        body: { sessionId: w.request.sessionId }
      })
    ).rejects.toMatchObject({ statusCode: 503 });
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
    expect(await w.client.list(w.connection.ownerId, { devicesOnly: true })).toEqual([
      expect.objectContaining({
        deviceId: w.connection.instanceId,
        platform: 'web',
        state: 'checking',
        sessions: []
      })
    ]);
    expect(await w.client.list(w.connection.ownerId, { deviceId: newEntityId() })).toEqual([]);
    expect(w.requests).toEqual([]);
    w.onVerify(() => {});
    expect(
      await w.client.list(w.connection.ownerId, { deviceId: w.connection.instanceId! })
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
