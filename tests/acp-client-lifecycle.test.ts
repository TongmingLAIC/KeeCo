import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import {
  AcpClientRole,
  InMemoryAcpProtocolStore,
  executionPrincipalFromTransport,
  type AcpAgentHostPort,
  type AcpChildProcess,
  type AcpOperation
} from '@keeco/protocol-acp';

const PRINCIPAL = {
  kind: 'user' as const,
  id: 'user-1',
  tenantId: 'tenant-1',
  workspaceId: 'ws-1'
};

function makeFakeChild(options?: { onKillTree?: () => Promise<void>; onPromptError?: boolean }): {
  child: AcpChildProcess;
  killed: () => boolean;
} {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const exit = Promise.withResolvers<{ code: number | null; signal: NodeJS.Signals | null }>();
  let isKilled = false;

  let buf = '';
  stdin.on('data', (chunk: Buffer) => {
    buf += chunk.toString('utf8');
    let nl = buf.indexOf('\n');
    while (nl !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line) {
        const msg = JSON.parse(line) as { id?: number; method?: string };
        if (msg.id !== undefined && msg.method === 'initialize') {
          stdout.write(
            JSON.stringify({
              jsonrpc: '2.0',
              id: msg.id,
              result: { protocolVersion: 1, agentInfo: { name: 'fake', version: '1' } }
            }) + '\n'
          );
        } else if (msg.id !== undefined && msg.method === 'session/new') {
          stdout.write(
            JSON.stringify({
              jsonrpc: '2.0',
              id: msg.id,
              result: { sessionId: 'sess-1' }
            }) + '\n'
          );
        } else if (
          msg.id !== undefined &&
          msg.method === 'session/prompt' &&
          options?.onPromptError
        ) {
          stdout.write(
            JSON.stringify({
              jsonrpc: '2.0',
              id: msg.id,
              error: { code: -32603, message: 'peer internal failure' }
            }) + '\n'
          );
        }
      }
      nl = buf.indexOf('\n');
    }
  });

  const child: AcpChildProcess = {
    pid: 12345,
    stdin,
    stdout,
    stderr: new PassThrough(),
    exit: exit.promise,
    async killTree() {
      isKilled = true;
      await options?.onKillTree?.();
      stdin.end();
      stdout.end();
      exit.resolve({ code: null, signal: 'SIGKILL' });
    }
  };

  return { child, killed: () => isKilled };
}

function makeDeps(options: {
  host: AcpAgentHostPort;
  authorize?: (
    op: AcpOperation
  ) => Promise<{ allowed: true } | { allowed: false; code: string; message: string }>;
}) {
  const protocolStore = new InMemoryAcpProtocolStore();
  return {
    protocolStore,
    deps: {
      protocolStore,
      host: options.host,
      authorization: {
        authenticate: async () => PRINCIPAL,
        authorize: async (_p: unknown, op: AcpOperation) =>
          options.authorize ? options.authorize(op) : { allowed: true as const },
        executionPrincipalOf: executionPrincipalFromTransport
      },
      registry: {
        get: async () => ({
          peerId: 'peer-1',
          name: 'fake peer',
          command: 'node',
          args: [],
          trust: 'first-party' as const
        }),
        list: async () => []
      },
      config: {
        clientInfo: { name: 'test', version: '1' },
        requestTimeoutMs: 2_000,
        initializeTimeoutMs: 2_000
      }
    }
  };
}

const roles: AcpClientRole[] = [];
afterEach(async () => {
  await Promise.all(roles.splice(0).map((r) => r.close()));
});

describe('ACP client role lifecycle concurrency fences', () => {
  it('role.close() fences in-flight connect() before admitting a post-close connection or leaking its child', async () => {
    const spawnEntered = Promise.withResolvers<void>();
    const spawnRelease = Promise.withResolvers<void>();
    const fake = makeFakeChild();
    let openedConnectionId: string | null = null;

    const { protocolStore, deps } = makeDeps({
      host: {
        isolation: 'first-party-trusted',
        async spawn(input) {
          openedConnectionId = input.connectionId;
          spawnEntered.resolve();
          await spawnRelease.promise;
          return fake.child;
        }
      }
    });

    const role = new AcpClientRole(deps);
    roles.push(role);

    const pendingConnect = role.connect({ peerId: 'peer-1', principal: PRINCIPAL });
    await spawnEntered.promise;

    await role.close();
    spawnRelease.resolve();

    await expect(pendingConnect).rejects.toThrow('admission is closed');
    expect(fake.killed()).toBe(true);
    expect(role.liveConnections()).toEqual([]);
    expect((await protocolStore.getConnection(openedConnectionId!))?.state).toBe('closed');
  });

  it('concurrent close() calls await full child teardown instead of returning early', async () => {
    const killEntered = Promise.withResolvers<void>();
    const killRelease = Promise.withResolvers<void>();
    const fake = makeFakeChild({
      onKillTree: async () => {
        killEntered.resolve();
        await killRelease.promise;
      }
    });

    const { protocolStore, deps } = makeDeps({
      host: {
        isolation: 'first-party-trusted',
        async spawn() {
          return fake.child;
        }
      }
    });

    const role = new AcpClientRole(deps);
    roles.push(role);

    const conn = await role.connect({ peerId: 'peer-1', principal: PRINCIPAL });
    const firstClose = conn.close('first');
    await killEntered.promise;

    let secondResolved = false;
    const secondClose = conn.close('second').then(() => {
      secondResolved = true;
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(secondResolved).toBe(false);

    killRelease.resolve();
    await Promise.all([firstClose, secondClose]);
    expect(secondResolved).toBe(true);
    expect((await protocolStore.getConnection(conn.connectionId))?.state).toBe('closed');
  });

  it('beginTurn() fences close() during authorization without burning turnKey, and dispatchPrompt() clears activeTurnId on peer error', async () => {
    const authEntered = Promise.withResolvers<void>();
    const authRelease = Promise.withResolvers<void>();
    let gatePromptAuth = false;
    const fake = makeFakeChild({ onPromptError: true });

    const { protocolStore, deps } = makeDeps({
      host: {
        isolation: 'first-party-trusted',
        async spawn() {
          return fake.child;
        }
      },
      authorize: async (op) => {
        if (op.kind === 'outbound-prompt' && gatePromptAuth) {
          authEntered.resolve();
          await authRelease.promise;
        }
        return { allowed: true as const };
      }
    });

    const role = new AcpClientRole(deps);
    roles.push(role);

    const conn = await role.connect({ peerId: 'peer-1', principal: PRINCIPAL });
    const { sessionId } = await conn.newSession('/tmp');
    const sessionKey = `c:peer-1:${sessionId}`;

    // Part A: peer error on dispatchPrompt clears activeTurnId
    const errTurn = await conn.beginTurn({
      sessionId,
      turnKey: `key-${newEntityId()}`,
      promptText: 'fail-me'
    });
    await expect(errTurn.result).rejects.toThrow();
    const internalSessions = (
      conn as unknown as { sessions: Map<string, { activeTurnId: string | null }> }
    ).sessions;
    expect(internalSessions.get(sessionId)?.activeTurnId).toBeNull();

    // Part B: close() during beginTurn authorization does not burn turnKey
    gatePromptAuth = true;
    const turnKey = `key-${newEntityId()}`;
    const pendingTurn = conn.beginTurn({ sessionId, turnKey, promptText: 'hi' });
    await authEntered.promise;
    await conn.close('shutdown');
    authRelease.resolve();

    await expect(pendingTurn).rejects.toThrow('not connected');
    expect(await protocolStore.findTurnByKey({ sessionKey, idempotencyKey: turnKey })).toBeNull();
  });
});
