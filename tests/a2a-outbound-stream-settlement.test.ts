import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import {
  A2AOutboundService,
  InMemoryA2AProtocolStore,
  sessionExecutionPrincipalOf,
  type A2AApprovedPeer,
  type A2AAuthorizationPort,
  type A2APeerCredentialResolver,
  type A2APeerRegistry,
  type A2ATransportPrincipal
} from '@keeco/protocol-a2a';

const ALICE: A2ATransportPrincipal = {
  kind: 'user',
  id: 'user-alice',
  tenantId: 'tenant-a',
  workspaceId: 'ws-1',
  authenticatedBy: 'http-session'
};

function makeCard(url: string) {
  return {
    name: 'SSE Stream Peer',
    description: 'Local SSE JSON-RPC peer for stream settlement tests',
    version: '1.0.0',
    supportedInterfaces: [{ url, protocolBinding: 'JSONRPC', protocolVersion: '1.0' }],
    capabilities: { streaming: true, pushNotifications: false },
    defaultInputModes: ['text/plain'],
    defaultOutputModes: ['text/plain'],
    skills: []
  };
}

async function startSsePeer(): Promise<{ server: Server; baseUrl: string }> {
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk: Buffer) => {
      body += chunk.toString('utf8');
    });
    req.on('end', () => {
      const rpc = JSON.parse(body || '{}') as {
        id?: number;
        params?: { message?: { contextId?: string; parts?: Array<{ text?: string }> } };
      };
      const text = rpc.params?.message?.parts?.[0]?.text ?? '';
      const contextId = rpc.params?.message?.contextId ?? 'ctx-1';
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive'
      });

      if (text === 'reply-message') {
        res.write(
          `data: ${JSON.stringify({
            jsonrpc: '2.0',
            id: rpc.id ?? 1,
            result: {
              message: {
                messageId: 'peer-msg-1',
                contextId,
                role: 'ROLE_AGENT',
                parts: [{ text: 'hello from peer' }]
              }
            }
          })}\n\n`
        );
        res.end();
        return;
      }

      if (text === 'reply-status-update') {
        res.write(
          `data: ${JSON.stringify({
            jsonrpc: '2.0',
            id: rpc.id ?? 1,
            result: {
              statusUpdate: {
                taskId: 'task-status-1',
                contextId,
                status: { state: 'TASK_STATE_WORKING' }
              }
            }
          })}\n\n`
        );
        res.end();
        return;
      }

      res.write(
        `data: ${JSON.stringify({
          jsonrpc: '2.0',
          id: rpc.id ?? 1,
          result: {
            task: {
              id: 'task-terminal-1',
              contextId,
              status: { state: 'TASK_STATE_COMPLETED' },
              history: []
            }
          }
        })}\n\n`
      );
      res.end();
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return { server, baseUrl: `http://127.0.0.1:${port}` };
}

function makePeers(baseUrl: string): A2APeerRegistry {
  const byId = new Map<string, A2AApprovedPeer>([
    [
      'peer-ok',
      {
        peerId: 'peer-ok',
        baseUrl,
        cardJson: makeCard(`${baseUrl}/rpc`),
        credentialRef: null
      }
    ],
    [
      'peer-bad-origin',
      {
        peerId: 'peer-bad-origin',
        baseUrl,
        cardJson: makeCard('http://127.0.0.1:9/rpc'),
        credentialRef: null
      }
    ]
  ]);
  return {
    async getPeer(peerId) {
      return byId.get(peerId) ?? null;
    }
  };
}

const emptyCredentials: A2APeerCredentialResolver = {
  async resolveHeaders() {
    return {};
  }
};

const allowAllAuth: A2AAuthorizationPort = {
  async authenticate() {
    return ALICE;
  },
  async authorize() {
    return { allowed: true };
  },
  executionPrincipalOf: sessionExecutionPrincipalOf
};

describe('A2AOutboundService.sendMessageStream ledger settlement', () => {
  const servers: Server[] = [];

  afterEach(async () => {
    for (const server of servers.splice(0)) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('settles the claimed intent to unknown when clientFor fails during stream setup', async () => {
    const peer = await startSsePeer();
    servers.push(peer.server);
    const store = new InMemoryA2AProtocolStore();
    const service = new A2AOutboundService({
      protocolStore: store,
      peers: makePeers(peer.baseUrl),
      credentials: emptyCredentials,
      authorization: allowAllAuth,
      config: { requestTimeoutMs: 5000, verifyListPageSize: 50 }
    });

    const gen = service.sendMessageStream({
      peerId: 'peer-bad-origin',
      principal: ALICE,
      messageId: 'msg-bad-origin',
      text: 'hello'
    });
    const step = await gen.next();
    expect(step.done).toBe(true);
    expect(step.value).toMatchObject({
      outcome: 'unknown',
      reason: 'network',
      detail: 'Error'
    });

    const intents = await store.listOutboundIntents({ peerId: 'peer-bad-origin', limit: 10 });
    expect(intents).toHaveLength(1);
    expect(intents[0]?.state).toBe('unknown');
    expect(intents[0]?.unknownReason).toBe('network');
    expect(intents[0]?.failureDetail).toBe('Error');
    await service.close();
  });

  it('persists task observation before yielding so early consumer break does not strand intent in sent', async () => {
    const peer = await startSsePeer();
    servers.push(peer.server);
    const store = new InMemoryA2AProtocolStore();
    const service = new A2AOutboundService({
      protocolStore: store,
      peers: makePeers(peer.baseUrl),
      credentials: emptyCredentials,
      authorization: allowAllAuth,
      config: { requestTimeoutMs: 5000, verifyListPageSize: 50 }
    });

    let seenTask = false;
    for await (const event of service.sendMessageStream({
      peerId: 'peer-ok',
      principal: ALICE,
      messageId: 'msg-early-break-task',
      text: 'reply-task'
    })) {
      if (event.payload?.$case === 'task') {
        seenTask = true;
        break;
      }
    }
    expect(seenTask).toBe(true);

    const intents = await store.listOutboundIntents({ peerId: 'peer-ok', limit: 10 });
    expect(intents).toHaveLength(1);
    expect(intents[0]?.state).toBe('terminal');
    expect(intents[0]?.remoteTaskId).toBe('task-terminal-1');
    expect(intents[0]?.remoteTerminal).toBe(true);
    await service.close();
  });

  it('persists statusUpdate observation before yielding so early consumer break still records remote task', async () => {
    const peer = await startSsePeer();
    servers.push(peer.server);
    const store = new InMemoryA2AProtocolStore();
    const service = new A2AOutboundService({
      protocolStore: store,
      peers: makePeers(peer.baseUrl),
      credentials: emptyCredentials,
      authorization: allowAllAuth,
      config: { requestTimeoutMs: 5000, verifyListPageSize: 50 }
    });

    let seenStatus = false;
    for await (const event of service.sendMessageStream({
      peerId: 'peer-ok',
      principal: ALICE,
      messageId: 'msg-early-break-status',
      text: 'reply-status-update'
    })) {
      if (event.payload?.$case === 'statusUpdate') {
        seenStatus = true;
        break;
      }
    }
    expect(seenStatus).toBe(true);

    const intents = await store.listOutboundIntents({ peerId: 'peer-ok', limit: 10 });
    expect(intents).toHaveLength(1);
    expect(intents[0]?.state).toBe('observed');
    expect(intents[0]?.remoteTaskId).toBe('task-status-1');
    await service.close();
  });

  it('settles the intent to observed when the peer streams a Message payload', async () => {
    const peer = await startSsePeer();
    servers.push(peer.server);
    const store = new InMemoryA2AProtocolStore();
    const service = new A2AOutboundService({
      protocolStore: store,
      peers: makePeers(peer.baseUrl),
      credentials: emptyCredentials,
      authorization: allowAllAuth,
      config: { requestTimeoutMs: 5000, verifyListPageSize: 50 }
    });

    const gen = service.sendMessageStream({
      peerId: 'peer-ok',
      principal: ALICE,
      messageId: 'msg-stream-message',
      text: 'reply-message'
    });
    const cases: string[] = [];
    let finalResult;
    while (true) {
      const step = await gen.next();
      if (step.done) {
        finalResult = step.value;
        break;
      }
      if (step.value.payload) cases.push(step.value.payload.$case);
    }

    expect(cases).toEqual(['message']);
    expect(finalResult.outcome).toBe('observed');
    expect(finalResult.record.state).toBe('observed');

    const intents = await store.listOutboundIntents({ peerId: 'peer-ok', limit: 10 });
    expect(intents).toHaveLength(1);
    expect(intents[0]?.state).toBe('observed');
    await service.close();
  });
});
