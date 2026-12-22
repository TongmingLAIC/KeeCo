import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import {
  A2AInboundService,
  A2A_SERVER_ERROR,
  InMemoryA2AProtocolStore,
  createA2AHttpHandler,
  sessionExecutionPrincipalOf,
  type A2AAuthorizationPort,
  type A2APublishedAgent,
  type A2ATransportPrincipal
} from '@keeco/protocol-a2a';

const ALICE: A2ATransportPrincipal = {
  kind: 'user',
  id: 'user-alice',
  tenantId: 't1',
  workspaceId: 'ws-1',
  authenticatedBy: 'http-session'
};

const ECHO_AGENT: A2APublishedAgent = {
  agentKey: 'echo',
  name: 'Echo Agent',
  description: 'Inbound close-fence test agent',
  version: '1.0.0',
  publicCard: false,
  skills: [],
  defaultInputModes: ['text/plain'],
  defaultOutputModes: ['text/plain'],
  tools: [],
  agent: null
};

function makeInbound(authorization?: A2AAuthorizationPort): {
  inbound: A2AInboundService;
  authorization: A2AAuthorizationPort;
} {
  const auth: A2AAuthorizationPort = authorization ?? {
    authenticate: async () => ALICE,
    authorize: async () => ({ allowed: true }),
    executionPrincipalOf: sessionExecutionPrincipalOf
  };
  const inbound = new A2AInboundService({
    agents: {
      listPublishedAgents: async () => [ECHO_AGENT],
      findPublishedAgent: async (key) => (key === 'echo' ? ECHO_AGENT : null)
    },
    authorization: auth,
    protocolStore: new InMemoryA2AProtocolStore(),
    runService: {
      submit: async () => {
        throw new Error('unexpected submit');
      },
      cancel: async () => ({ outcome: 'rejected', reason: 'run-missing' })
    } as unknown as ConstructorParameters<typeof A2AInboundService>[0]['runService'],
    runStore: {
      getRun: async () => null,
      listEvents: async () => ({
        events: [],
        cursor: 0,
        head: 0,
        gap: false,
        snapshotRequired: false
      })
    } as unknown as ConstructorParameters<typeof A2AInboundService>[0]['runStore'],
    config: {
      baseUrl: 'http://127.0.0.1',
      pollIntervalMs: 10,
      blockingWaitMs: 500
    }
  });
  return { inbound, authorization: auth };
}

async function startBridge(inbound: A2AInboundService, authorization: A2AAuthorizationPort) {
  const server = createServer(createA2AHttpHandler({ inbound, authorization }));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}/a2a/echo`,
    closeServer: () => new Promise<void>((resolve) => server.close(() => resolve()))
  };
}

describe('A2AInboundService close drain and HTTP dispatch fence', () => {
  it('close() drains remaining in-flight work and stays idempotent when a tracked promise rejects', async () => {
    const { inbound } = makeInbound();
    await inbound.start();

    let rejectFast!: (err: Error) => void;
    const fast = new Promise<void>((_, reject) => {
      rejectFast = reject;
    });

    let slowSettled = false;
    let resolveSlow!: () => void;
    const slow = new Promise<void>((resolve) => {
      resolveSlow = () => {
        slowSettled = true;
        resolve();
      };
    });

    const trackedFast = inbound.track(fast);
    trackedFast.catch(() => undefined);
    inbound.track(slow);

    const closing = inbound.close();
    rejectFast(new Error('transient store error'));
    setTimeout(resolveSlow, 50);

    await expect(closing).resolves.toBeUndefined();
    expect(slowSettled).toBe(true);
    await expect(inbound.close()).resolves.toBeUndefined();
  });

  it('refuses POST jsonrpc with 503 ADMISSION_CLOSED when close() finishes during async authenticate', async () => {
    let authEntered!: () => void;
    const authStarted = new Promise<void>((resolve) => {
      authEntered = resolve;
    });
    let releaseAuth!: () => void;
    const authGate = new Promise<void>((resolve) => {
      releaseAuth = resolve;
    });

    const auth: A2AAuthorizationPort = {
      authenticate: async () => {
        authEntered();
        await authGate;
        return ALICE;
      },
      authorize: async () => ({ allowed: true }),
      executionPrincipalOf: sessionExecutionPrincipalOf
    };
    const { inbound } = makeInbound(auth);
    await inbound.start();

    let handleInvoked = false;
    const origFactory = inbound.transportHandlerFor.bind(inbound);
    inbound.transportHandlerFor = ((...args: Parameters<typeof origFactory>) => {
      const transport = origFactory(...args);
      if (!transport) return null;
      const origHandle = transport.handle.bind(transport);
      transport.handle = ((...hArgs: Parameters<typeof origHandle>) => {
        handleInvoked = true;
        return origHandle(...hArgs);
      }) as typeof transport.handle;
      return transport;
    }) as typeof inbound.transportHandlerFor;

    const { baseUrl, closeServer } = await startBridge(inbound, auth);
    try {
      const resPromise = fetch(`${baseUrl}/jsonrpc`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer alice'
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 42,
          method: 'ListTasks',
          params: {}
        })
      });

      await authStarted;
      await inbound.close();
      releaseAuth();

      const res = await resPromise;
      const body = (await res.json()) as {
        id: number | null;
        error?: { code: number; message: string };
      };
      expect(res.status).toBe(503);
      expect(body.id).toBe(42);
      expect(body.error?.code).toBe(A2A_SERVER_ERROR.ADMISSION_CLOSED);
      expect(handleInvoked).toBe(false);
    } finally {
      await closeServer();
    }
  });

  it('refuses GET card.json with 503 ADMISSION_CLOSED when close() finishes during async authenticate', async () => {
    let authEntered!: () => void;
    const authStarted = new Promise<void>((resolve) => {
      authEntered = resolve;
    });
    let releaseAuth!: () => void;
    const authGate = new Promise<void>((resolve) => {
      releaseAuth = resolve;
    });

    const auth: A2AAuthorizationPort = {
      authenticate: async () => {
        authEntered();
        await authGate;
        return ALICE;
      },
      authorize: async () => ({ allowed: true }),
      executionPrincipalOf: sessionExecutionPrincipalOf
    };
    const { inbound } = makeInbound(auth);
    await inbound.start();

    let cardForInvoked = false;
    const origCardFor = inbound.cardFor.bind(inbound);
    inbound.cardFor = (async (...args: Parameters<typeof origCardFor>) => {
      cardForInvoked = true;
      return origCardFor(...args);
    }) as typeof inbound.cardFor;

    const { baseUrl, closeServer } = await startBridge(inbound, auth);
    try {
      const resPromise = fetch(`${baseUrl}/card.json`, {
        headers: { authorization: 'Bearer alice' }
      });

      await authStarted;
      await inbound.close();
      releaseAuth();

      const res = await resPromise;
      const body = (await res.json()) as { error?: { code: number } };
      expect(res.status).toBe(503);
      expect(body.error?.code).toBe(A2A_SERVER_ERROR.ADMISSION_CLOSED);
      expect(cardForInvoked).toBe(false);
    } finally {
      await closeServer();
    }
  });

  it('close() waits across the transport.handle -> streamSse handoff without resolving in the gap', async () => {
    const { inbound, authorization } = makeInbound();
    await inbound.start();

    let handleEntered!: () => void;
    const handleStarted = new Promise<void>((resolve) => {
      handleEntered = resolve;
    });
    let releaseHandle!: () => void;
    const handleGate = new Promise<void>((resolve) => {
      releaseHandle = resolve;
    });

    let generatorReturned = false;
    const controlledTransport = {
      handle: async () => {
        handleEntered();
        await handleGate;
        return (async function* () {
          try {
            await new Promise<void>((resolve) => setTimeout(resolve, 60));
            yield { jsonrpc: '2.0' as const, id: 7, result: { ok: true } };
          } finally {
            await new Promise<void>((resolve) => setTimeout(resolve, 30));
            generatorReturned = true;
          }
        })();
      }
    } as unknown as NonNullable<ReturnType<typeof inbound.transportHandlerFor>>;

    inbound.transportHandlerFor = (() => controlledTransport) as typeof inbound.transportHandlerFor;

    const { baseUrl, closeServer } = await startBridge(inbound, authorization);
    try {
      const reqPromise = fetch(`${baseUrl}/jsonrpc`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer alice',
          accept: 'text/event-stream'
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 7,
          method: 'SendStreamingMessage',
          params: {}
        })
      });

      await handleStarted;
      const closing = inbound.close();
      releaseHandle();

      await closing;
      expect(generatorReturned).toBe(true);

      const res = await reqPromise;
      await res.text().catch(() => undefined);
    } finally {
      await closeServer();
    }
  });
});
