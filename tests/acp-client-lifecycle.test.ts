import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import {
  AcpClientRole,
  InMemoryAcpProtocolStore,
  executionPrincipalFromTransport,
  type AcpAgentHostPort,
  type AcpChildProcess,
  type AcpObservationEvent,
  type AcpOperation,
  type AcpWorkspaceGrantProvider
} from '@keeco/protocol-acp';

const PRINCIPAL = {
  kind: 'user' as const,
  id: 'user-1',
  tenantId: 'tenant-1',
  workspaceId: 'ws-1'
};

function makeFakeChild(options?: {
  onKillTree?: () => Promise<void>;
  onPromptError?: boolean;
  onPrompt?: (ctx: {
    id: number;
    sessionId: string;
    send: (msg: Record<string, unknown>) => void;
    callClient: (
      method: string,
      params: Record<string, unknown>
    ) => Promise<Record<string, unknown>>;
  }) => void | Promise<void>;
}): {
  child: AcpChildProcess;
  killed: () => boolean;
} {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const exit = Promise.withResolvers<{ code: number | null; signal: NodeJS.Signals | null }>();
  let isKilled = false;

  const pendingClientCalls = new Map<number, (reply: Record<string, unknown>) => void>();
  let nextClientCallId = 1000;
  const send = (msg: Record<string, unknown>) => {
    stdout.write(JSON.stringify(msg) + '\n');
  };
  const callClient = (method: string, params: Record<string, unknown>) => {
    const id = nextClientCallId++;
    return new Promise<Record<string, unknown>>((resolve) => {
      pendingClientCalls.set(id, resolve);
      send({ jsonrpc: '2.0', id, method, params });
    });
  };

  let buf = '';
  stdin.on('data', (chunk: Buffer) => {
    buf += chunk.toString('utf8');
    let nl = buf.indexOf('\n');
    while (nl !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line) {
        const msg = JSON.parse(line) as {
          id?: number;
          method?: string;
          params?: { sessionId?: string };
        };
        if (msg.id !== undefined && msg.method === undefined) {
          const done = pendingClientCalls.get(msg.id);
          if (done) {
            pendingClientCalls.delete(msg.id);
            done(msg as unknown as Record<string, unknown>);
          }
        } else if (msg.id !== undefined && msg.method === 'initialize') {
          send({
            jsonrpc: '2.0',
            id: msg.id,
            result: { protocolVersion: 1, agentInfo: { name: 'fake', version: '1' } }
          });
        } else if (msg.id !== undefined && msg.method === 'session/new') {
          send({
            jsonrpc: '2.0',
            id: msg.id,
            result: { sessionId: 'sess-1' }
          });
        } else if (msg.id !== undefined && msg.method === 'session/prompt') {
          if (options?.onPrompt) {
            void options.onPrompt({
              id: msg.id,
              sessionId: msg.params?.sessionId ?? 'sess-1',
              send,
              callClient
            });
          } else if (options?.onPromptError) {
            send({
              jsonrpc: '2.0',
              id: msg.id,
              error: { code: -32603, message: 'peer internal failure' }
            });
          }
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
  workspace?: AcpWorkspaceGrantProvider | null;
  observe?: { observe: (event: AcpObservationEvent) => void } | null;
}) {
  const protocolStore = new InMemoryAcpProtocolStore();
  return {
    protocolStore,
    deps: {
      protocolStore,
      host: options.host,
      workspace: options.workspace ?? null,
      observe: options.observe ?? null,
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
const tempDirs: string[] = [];
afterEach(async () => {
  await Promise.all(roles.splice(0).map((r) => r.close()));
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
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

    await expect(pendingConnect).rejects.toThrow('准入已关闭');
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

    await expect(pendingTurn).rejects.toThrow('尚未连接');
    expect(await protocolStore.findTurnByKey({ sessionKey, idempotencyKey: turnKey })).toBeNull();
  });

  it('single-flights concurrent workspace grant requests within the same turn so provider.grant runs once', async () => {
    const workRoot = mkdtempSync(join(tmpdir(), 'acp-ws-singleflight-'));
    tempDirs.push(workRoot);
    const events: AcpObservationEvent[] = [];
    let grantCalls = 0;

    const fake = makeFakeChild({
      async onPrompt({ id, sessionId, send, callClient }) {
        await Promise.all([
          callClient('fs/read_text_file', { sessionId, path: 'a.txt' }),
          callClient('fs/read_text_file', { sessionId, path: 'b.txt' })
        ]);
        send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
      }
    });

    const { deps } = makeDeps({
      host: {
        isolation: 'first-party-trusted',
        async spawn() {
          return fake.child;
        }
      },
      workspace: {
        async grant(input) {
          grantCalls += 1;
          await new Promise((r) => setTimeout(r, 40));
          return {
            sessionId: input.sessionId,
            turnId: input.turnId,
            principal: {
              tenantId: PRINCIPAL.tenantId,
              workspaceId: PRINCIPAL.workspaceId,
              subject: PRINCIPAL.id
            },
            workspaceRoot: workRoot,
            allow: ['read', 'terminal'] as const,
            maxReadBytes: 4_096,
            maxWriteBytes: 4_096,
            maxOutputBytes: 4_096
          };
        }
      },
      observe: { observe: (event) => events.push(event) }
    });

    const role = new AcpClientRole(deps);
    roles.push(role);
    const conn = await role.connect({ peerId: 'peer-1', principal: PRINCIPAL });
    const { sessionId } = await conn.newSession(workRoot);

    const turn = await conn.beginTurn({
      sessionId,
      turnKey: `key-${newEntityId()}`,
      promptText: 'concurrent-reads'
    });
    await turn.result;

    expect(grantCalls).toBe(1);
    expect(events.filter((e) => e.kind === 'workspace-grant')).toHaveLength(1);
    expect(events.filter((e) => e.kind === 'workspace-grant-revoked')).toHaveLength(1);
  });

  it('rejects an in-flight workspace grant if the turn ends before provider.grant resolves without caching a zombie bundle', async () => {
    const workRoot = mkdtempSync(join(tmpdir(), 'acp-ws-post-turn-'));
    tempDirs.push(workRoot);
    const events: AcpObservationEvent[] = [];
    const grantEntered = Promise.withResolvers<void>();
    const releaseGrant = Promise.withResolvers<void>();
    const fsReplyCaptured = Promise.withResolvers<Record<string, unknown>>();

    const fake = makeFakeChild({
      async onPrompt({ id, sessionId, send, callClient }) {
        const fsPromise = callClient('fs/read_text_file', { sessionId, path: 'a.txt' });
        await grantEntered.promise;
        send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
        fsReplyCaptured.resolve(await fsPromise);
      }
    });

    const { deps } = makeDeps({
      host: {
        isolation: 'first-party-trusted',
        async spawn() {
          return fake.child;
        }
      },
      workspace: {
        async grant(input) {
          grantEntered.resolve();
          await releaseGrant.promise;
          return {
            sessionId: input.sessionId,
            turnId: input.turnId,
            principal: {
              tenantId: PRINCIPAL.tenantId,
              workspaceId: PRINCIPAL.workspaceId,
              subject: PRINCIPAL.id
            },
            workspaceRoot: workRoot,
            allow: ['read', 'terminal'] as const,
            maxReadBytes: 4_096,
            maxWriteBytes: 4_096,
            maxOutputBytes: 4_096
          };
        }
      },
      observe: { observe: (event) => events.push(event) }
    });

    const role = new AcpClientRole(deps);
    roles.push(role);
    const conn = await role.connect({ peerId: 'peer-1', principal: PRINCIPAL });
    const { sessionId } = await conn.newSession(workRoot);

    const turn = await conn.beginTurn({
      sessionId,
      turnKey: `key-${newEntityId()}`,
      promptText: 'end-turn-while-grant-pending'
    });
    await turn.result;

    releaseGrant.resolve();
    const fsReply = await fsReplyCaptured.promise;
    const error = fsReply['error'] as { code?: number; data?: { reason?: string } } | undefined;

    expect(error?.data?.reason).toBe('no-active-turn');
    expect(events.filter((e) => e.kind === 'workspace-grant')).toHaveLength(0);
    const internalWorkspaceTurns = (conn as unknown as { workspaceTurns: Map<string, unknown> })
      .workspaceTurns;
    expect(internalWorkspaceTurns.size).toBe(0);
  });

  it('shares one WorkspaceAccess between files and terminals and calls terminals.releaseAll on turn revocation', async () => {
    const workRoot = mkdtempSync(join(tmpdir(), 'acp-ws-shared-revoke-'));
    tempDirs.push(workRoot);

    const fake = makeFakeChild({
      async onPrompt({ id, sessionId, send, callClient }) {
        await callClient('fs/read_text_file', { sessionId, path: 'a.txt' });
        send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
      }
    });

    const { deps } = makeDeps({
      host: {
        isolation: 'first-party-trusted',
        async spawn() {
          return fake.child;
        }
      },
      workspace: {
        async grant(input) {
          return {
            sessionId: input.sessionId,
            turnId: input.turnId,
            principal: {
              tenantId: PRINCIPAL.tenantId,
              workspaceId: PRINCIPAL.workspaceId,
              subject: PRINCIPAL.id
            },
            workspaceRoot: workRoot,
            allow: ['read', 'terminal'] as const,
            maxReadBytes: 4_096,
            maxWriteBytes: 4_096,
            maxOutputBytes: 4_096
          };
        }
      }
    });

    const role = new AcpClientRole(deps);
    roles.push(role);
    const conn = await role.connect({ peerId: 'peer-1', principal: PRINCIPAL });
    const { sessionId } = await conn.newSession(workRoot);

    type CapturedBundle = {
      access: { isRevoked: boolean };
      files: { read: (input: { sessionId: string; turnId: string; path: string }) => unknown };
      terminals: {
        create: (input: { sessionId: string; turnId: string; argv: string[] }) => Promise<unknown>;
        releaseAll: () => Promise<unknown[]>;
      };
    };
    let capturedBundle: CapturedBundle | null = null;
    let releaseAllSpy: ReturnType<typeof vi.spyOn> | null = null;
    const workspaceTurns = (conn as unknown as { workspaceTurns: Map<string, CapturedBundle> })
      .workspaceTurns;
    const origSet = workspaceTurns.set.bind(workspaceTurns);
    workspaceTurns.set = (key, value) => {
      capturedBundle = value;
      releaseAllSpy = vi.spyOn(value.terminals, 'releaseAll');
      return origSet(key, value);
    };

    const turn = await conn.beginTurn({
      sessionId,
      turnKey: `key-${newEntityId()}`,
      promptText: 'single-read-then-end'
    });
    await turn.result;

    expect(capturedBundle).not.toBeNull();
    expect(capturedBundle!.access.isRevoked).toBe(true);
    expect(releaseAllSpy).toHaveBeenCalledTimes(1);
    expect(() =>
      capturedBundle!.files.read({ sessionId, turnId: turn.turnId, path: 'a.txt' })
    ).toThrow(/revoked|已撤销/);
    await expect(
      capturedBundle!.terminals.create({
        sessionId,
        turnId: turn.turnId,
        argv: ['/bin/echo', 'after-revoke']
      })
    ).rejects.toThrow(/revoked|已撤销/);
  });
});
