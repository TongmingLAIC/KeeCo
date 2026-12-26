import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, test } from 'vitest';
import type { AgentRunService, RunStore } from '@keeco/agent-runtime';
import {
  A2AInboundService,
  createA2AHttpHandler,
  type A2AAuthorizationPort,
  type A2ACardSource,
  type A2AOperation,
  type A2AProtocolStore,
  type A2APublishedAgent,
  type A2ATransportPrincipal
} from '../packages/protocol-a2a/src/index.js';

const ALPHA: A2APublishedAgent = {
  agentKey: 'alpha',
  name: 'Alpha Agent',
  description: 'Published test agent',
  version: '1.0.0',
  skills: [{ id: 'echo', name: 'Echo', description: 'Echo', tags: ['test'] }],
  tools: [],
  defaultInputModes: ['text/plain'],
  defaultOutputModes: ['text/plain'],
  agent: { agentId: 'agent-alpha', installationId: 'inst-alpha' }
};

const ALLOWED_USER: A2ATransportPrincipal = {
  kind: 'user',
  id: 'u-allowed',
  tenantId: 't-1',
  workspaceId: 'w-1',
  authenticatedBy: 'http-session'
};

const FORBIDDEN_USER: A2ATransportPrincipal = {
  kind: 'user',
  id: 'u-forbidden',
  tenantId: 't-2',
  workspaceId: 'w-2',
  authenticatedBy: 'http-session'
};

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

async function startTestBridge() {
  const authzCalls: Array<{ principalId: string; operation: A2AOperation }> = [];
  const authorization: A2AAuthorizationPort = {
    async authenticate({ headers }) {
      const auth = headers['authorization'];
      if (auth === 'Bearer allowed') return ALLOWED_USER;
      if (auth === 'Bearer forbidden') return FORBIDDEN_USER;
      return null;
    },
    async authorize(principal, operation) {
      authzCalls.push({ principalId: principal.id, operation });
      if (principal.id === ALLOWED_USER.id) return { allowed: true };
      return { allowed: false, code: 'forbidden', message: 'denied by policy' };
    },
    executionPrincipalOf() {
      throw new Error('unused in authz boundary tests');
    }
  };

  const agents: A2ACardSource = {
    async listPublishedAgents() {
      return [ALPHA];
    }
  };

  const inbound = new A2AInboundService({
    agents,
    authorization,
    runService: {} as AgentRunService,
    runStore: {} as RunStore,
    protocolStore: {} as A2AProtocolStore,
    config: {
      baseUrl: 'http://127.0.0.1/a2a',
      blockingWaitMs: 1_000,
      pollIntervalMs: 50
    }
  });
  await inbound.start();

  const server = createServer(createA2AHttpHandler({ inbound, authorization }));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  cleanups.push(async () => {
    await inbound.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  return { origin: `http://127.0.0.1:${port}`, authzCalls };
}

describe('A2A HTTP bridge fail-closed authorization guards', () => {
  test('denies non-submit/non-task JSON-RPC methods with 403 for forbidden callers without leaking agent existence', async () => {
    const { origin, authzCalls } = await startTestBridge();

    for (const agentKey of ['alpha', 'nonexistent']) {
      for (const method of ['GetExtendedAgentCard', 'GetTaskPushNotificationConfig', 'Probe']) {
        const res = await fetch(`${origin}/a2a/${agentKey}/jsonrpc`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: 'Bearer forbidden'
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: {} })
        });
        expect(res.status, `${agentKey}:${method}`).toBe(403);
      }
    }

    expect(authzCalls.length).toBe(6);
    expect(authzCalls.every((call) => call.operation.kind === 'read-card')).toBe(true);
  });

  test('rejects JSON-RPC batch arrays with 400 before agent lookup or transport dispatch', async () => {
    const { origin } = await startTestBridge();

    const res = await fetch(`${origin}/a2a/alpha/jsonrpc`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer forbidden'
      },
      body: JSON.stringify([{ jsonrpc: '2.0', id: 1, method: 'SendMessage', params: {} }])
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error?: { code?: number } };
    expect(body.error?.code).toBe(-32600);
  });

  test('card.json checks authorization before agent lookup so forbidden callers cannot enumerate agents via 403 vs 404', async () => {
    const { origin } = await startTestBridge();

    const existing = await fetch(`${origin}/a2a/alpha/card.json`, {
      headers: { authorization: 'Bearer forbidden' }
    });
    const missing = await fetch(`${origin}/a2a/nonexistent/card.json`, {
      headers: { authorization: 'Bearer forbidden' }
    });
    expect(existing.status).toBe(403);
    expect(missing.status).toBe(403);
  });

  test('authorized callers still read published cards, get 404 for unknown agents, and reach JSON-RPC handlers', async () => {
    const { origin } = await startTestBridge();

    const cardRes = await fetch(`${origin}/a2a/alpha/card.json`, {
      headers: { authorization: 'Bearer allowed' }
    });
    expect(cardRes.status).toBe(200);
    const card = (await cardRes.json()) as { name?: string };
    expect(card.name).toBe('Alpha Agent');

    const missingCardRes = await fetch(`${origin}/a2a/nonexistent/card.json`, {
      headers: { authorization: 'Bearer allowed' }
    });
    expect(missingCardRes.status).toBe(404);

    const rpcRes = await fetch(`${origin}/a2a/alpha/jsonrpc`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer allowed'
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 7,
        method: 'GetExtendedAgentCard',
        params: {}
      })
    });
    expect(rpcRes.status).toBe(200);
    const rpcBody = (await rpcRes.json()) as { id?: number; error?: { code?: number } };
    expect(rpcBody.id).toBe(7);
    expect(rpcBody.error).toBeTruthy();
  });
});
