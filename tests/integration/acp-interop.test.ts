import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { SessionNotification } from '@agentclientprotocol/sdk';
import type { WorkspaceGrant } from '@keeco/agent-runtime';
import {
  AcpClientRole,
  InMemoryAcpProtocolStore,
  executionPrincipalFromTransport,
  type AcpAuthorizationPort,
  type AcpObservationEvent,
  type AcpObservationSink,
  type AcpOutboundTurn,
  type AcpPermissionDecisionRequest,
  type AcpPermissionPort,
  type AcpTransportPrincipal
} from '@keeco/protocol-acp';

/**
 * P25c CLIENT-ROLE interop against an INDEPENDENT process: the fixture agent
 * (tests/fixtures/acp-host/echo-agent.mjs) is our own first-party test
 * software built on the official SDK in its OWN node process, so these tests
 * exercise real cross-process ndjson stdio — the SDK-loopback coverage lives
 * in tests/acp-protocol.test.ts. The fixture is FIRST-PARTY TRUSTED: these
 * tests prove host/child interop, honest unknown outcomes, permission
 * routing and idempotent sends — NOT untrusted-agent isolation (untrusted
 * peers are refused without the P07 host, asserted below).
 */

const FIXTURE_PATH = fileURLToPath(new URL('../fixtures/acp-host/echo-agent.mjs', import.meta.url));
const SEATBELT = process.platform === 'darwin' && existsSync('/usr/bin/sandbox-exec');

const PRINCIPAL: AcpTransportPrincipal = {
  kind: 'user',
  id: 'user-alice',
  tenantId: 'tenant-a',
  workspaceId: 'ws-1'
};

const AUTHORIZATION: AcpAuthorizationPort = {
  async authenticate() {
    return PRINCIPAL;
  },
  async authorize() {
    return { allowed: true };
  },
  executionPrincipalOf: executionPrincipalFromTransport
};

type PermissionMode = 'allow' | 'reject' | 'hang';

/** Recording permission port: selects per mode, counts every consultation. */
function makePermissions(mode: () => PermissionMode): {
  port: AcpPermissionPort;
  requests: AcpPermissionDecisionRequest[];
} {
  const requests: AcpPermissionDecisionRequest[] = [];
  return {
    requests,
    port: {
      async decide(request) {
        requests.push(request);
        const current = mode();
        if (current === 'hang') return new Promise<never>(() => undefined);
        const wanted = current === 'allow' ? 'allow_once' : 'reject_once';
        const option = request.options.find((candidate) => candidate.kind === wanted);
        if (!option) return { outcome: 'cancelled' };
        return { outcome: 'selected', optionId: option.optionId };
      }
    }
  };
}

function makeHarness(options: {
  fixtureArgs?: readonly string[];
  permissions?: AcpPermissionPort | null;
  requestTimeoutMs?: number;
  cancelGraceMs?: number;
  trust?: 'first-party' | 'untrusted';
}) {
  const protocolStore = new InMemoryAcpProtocolStore();
  const observations: AcpObservationEvent[] = [];
  const observe: AcpObservationSink = { observe: (event) => observations.push(event) };
  const role = new AcpClientRole({
    authorization: AUTHORIZATION,
    registry: {
      get: async (peerId) =>
        peerId === 'fixture-peer'
          ? {
              peerId: 'fixture-peer',
              name: 'first-party fixture agent',
              command: process.execPath,
              args: [FIXTURE_PATH, ...(options.fixtureArgs ?? [])],
              trust: options.trust ?? 'first-party'
            }
          : null,
      list: async () => []
    },
    protocolStore,
    ...(options.permissions !== undefined ? { permissions: options.permissions } : {}),
    config: {
      clientInfo: { name: 'keeco-acp-client', version: '0.0.0' },
      allowFirstPartyTrustedHost: true,
      ...(options.requestTimeoutMs !== undefined
        ? { requestTimeoutMs: options.requestTimeoutMs }
        : {}),
      ...(options.cancelGraceMs !== undefined ? { cancelGraceMs: options.cancelGraceMs } : {})
    },
    observe
  });
  return { role, protocolStore, observations };
}

interface RunningHarness {
  role: AcpClientRole;
  protocolStore: InMemoryAcpProtocolStore;
  observations: AcpObservationEvent[];
  connectionId: string;
  sessionId: string;
  sessionKey: string;
}

/** Connect + handshake + one session — the common prefix of every test. */
async function startSession(options: Parameters<typeof makeHarness>[0]): Promise<RunningHarness> {
  const harness = makeHarness(options);
  const connection = await harness.role.connect({ peerId: 'fixture-peer', principal: PRINCIPAL });
  const { sessionId } = await connection.newSession('/tmp/keeco-acp-test');
  return {
    role: harness.role,
    protocolStore: harness.protocolStore,
    observations: harness.observations,
    connectionId: connection.connectionId,
    sessionId,
    sessionKey: `c:fixture-peer:${sessionId}`
  };
}

const beginPrompt = (
  harness: RunningHarness,
  connection: Awaited<ReturnType<AcpClientRole['connect']>>,
  input: { turnKey: string; promptText: string }
) => connection.beginTurn({ sessionId: harness.sessionId, ...input });

const agentTextOf = (updates: readonly SessionNotification[]): string =>
  updates
    .map((notification) =>
      notification.update.sessionUpdate === 'agent_message_chunk' &&
      notification.update.content.type === 'text'
        ? notification.update.content.text
        : ''
    )
    .join('');

/** Pulls the updates buffered for a SETTLED turn (nothing pends). */
async function bufferedUpdates(
  turn: AcpOutboundTurn,
  count: number
): Promise<SessionNotification[]> {
  const collected: SessionNotification[] = [];
  for (let index = 0; index < count; index += 1) {
    const next = await turn.updates();
    if (next.done) break;
    collected.push(next.value);
  }
  return collected;
}

async function until(assertion: () => boolean | Promise<boolean>, ms = 5_000): Promise<void> {
  const deadline = Date.now() + ms;
  for (;;) {
    if (await assertion()) return;
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe('ACP client role against the first-party fixture child (P25c items 5-8)', () => {
  const closers: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const close of closers.splice(0).reverse()) await close();
  });

  it('handshakes, records peer facts, serves two turns and dedups by business turn key', async () => {
    const harness = await startSession({});
    closers.push(() => harness.role.close());
    const connection = harness.role.liveConnections()[0]!;

    // Peer facts from the REAL handshake are persisted as provenance.
    const record = await harness.protocolStore.getConnection(harness.connectionId);
    expect(record?.state).toBe('open');
    expect(record?.peerAgentInfo?.name).toBe('keeco-acp-fixture');
    expect(record?.peerProtocolVersion).toBe(1);

    const first = await beginPrompt(harness, connection, {
      turnKey: 'turn-1',
      promptText: 'hello-one'
    });
    const firstResult = await first.result;
    expect(firstResult.stopReason).toBe('end_turn');
    expect(firstResult.outputText).toBe('echo:1:hello-one');
    expect(agentTextOf(await bufferedUpdates(first, 1))).toBe('echo:1:hello-one');

    const second = await beginPrompt(harness, connection, {
      turnKey: 'turn-2',
      promptText: 'hello-two'
    });
    const secondResult = await second.result;
    expect(secondResult.outputText).toBe('echo:2:hello-two');
    expect(agentTextOf(await bufferedUpdates(second, 1))).toBe('echo:2:hello-two');

    // Same turnKey + same prompt: a DUPLICATE — the existing turn comes back
    // with duplicate=true and the SAME turnId; nothing is re-sent.
    const duplicate = await beginPrompt(harness, connection, {
      turnKey: 'turn-1',
      promptText: 'hello-one'
    });
    expect(duplicate.duplicate).toBe(true);
    expect(duplicate.turnId).toBe(first.turnId);
    expect((await duplicate.result).outputText).toBe('echo:1:hello-one');

    // Same turnKey + different prompt: an explicit conflict, never a re-send.
    await expect(
      beginPrompt(harness, connection, { turnKey: 'turn-1', promptText: 'different-prompt' })
    ).rejects.toThrow(/冲突/);

    const turns = await harness.protocolStore.listTurns(harness.sessionKey);
    expect(turns.map((turn) => turn.turnSeq)).toEqual([1, 2]);
    expect(turns.every((turn) => turn.state === 'succeeded' && turn.sendAttempts === 1)).toBe(true);
  });

  it('streams ordered progress updates across a real pipe', async () => {
    const harness = await startSession({ fixtureArgs: ['--delay-ms', '30'] });
    closers.push(() => harness.role.close());
    const connection = harness.role.liveConnections()[0]!;
    const turn = await beginPrompt(harness, connection, {
      turnKey: 'progress-1',
      promptText: 'progress-question'
    });
    const result = await turn.result;
    expect(result.stopReason).toBe('end_turn');
    const text = agentTextOf(await bufferedUpdates(turn, 6));
    expect(text).toBe('chunk-1chunk-2chunk-3chunk-4chunk-5echo:1:progress-question');
  });

  it('tears down the child and closes the connection fact on a bad protocol version', async () => {
    const harness = makeHarness({ fixtureArgs: ['--bad-version'] });
    await expect(
      harness.role.connect({ peerId: 'fixture-peer', principal: PRINCIPAL })
    ).rejects.toThrow(/protocolVersion 99/);
    // The child tree exit was CONFIRMED before connect rejected, and the
    // half-open connection left no live state behind.
    expect(harness.role.liveConnections()).toHaveLength(0);
    const closeFacts = harness.observations.filter((event) => event.kind === 'connection-close');
    expect(closeFacts).toHaveLength(1);
    const record = await harness.protocolStore.getConnection(
      (closeFacts[0] as { connectionId: string }).connectionId
    );
    expect(record?.state).toBe('closed');
  });

  it('routes permission requests through the decision port per request, then honors a rejection', async () => {
    const mode = { current: 'allow' as PermissionMode };
    const permissions = makePermissions(() => mode.current);
    const harness = await startSession({ permissions: permissions.port });
    closers.push(() => harness.role.close());
    const connection = harness.role.liveConnections()[0]!;

    const first = await beginPrompt(harness, connection, {
      turnKey: 'perm-1',
      promptText: 'permission: one'
    });
    const firstResult = await first.result;
    expect(firstResult.stopReason).toBe('end_turn');
    expect(firstResult.outputText).toBe('granted-1');

    const second = await beginPrompt(harness, connection, {
      turnKey: 'perm-2',
      promptText: 'permission: two'
    });
    const secondResult = await second.result;
    expect(secondResult.outputText).toBe('granted-2');

    // allow_once is NEVER carried over: the port was consulted for every
    // request, and the option set it saw belonged to THAT request.
    expect(permissions.requests).toHaveLength(2);
    expect(permissions.requests[0]!.toolCall.toolCallId).toBe('fixture-tool-1');
    expect(permissions.requests[1]!.toolCall.toolCallId).toBe('fixture-tool-2');
    expect(permissions.requests[0]!.options.map((option) => option.kind)).toEqual([
      'allow_once',
      'reject_once'
    ]);
    expect(permissions.requests[1]!.options.map((option) => option.optionId)).toEqual([
      'allow-2',
      'reject-2'
    ]);

    // A rejecting decision actually blocks the operation: refusal.
    mode.current = 'reject';
    const third = await beginPrompt(harness, connection, {
      turnKey: 'perm-3',
      promptText: 'permission: three'
    });
    const thirdResult = await third.result;
    expect(thirdResult.stopReason).toBe('refusal');
    expect(thirdResult.outputText).toBe('rejected-3');
    const turns = await harness.protocolStore.listTurns(harness.sessionKey);
    expect(turns[2]!.state).toBe('failed');
  });

  it('denies by default when no business permission port is configured', async () => {
    const harness = await startSession({ permissions: null });
    closers.push(() => harness.role.close());
    const connection = harness.role.liveConnections()[0]!;
    const turn = await beginPrompt(harness, connection, {
      turnKey: 'deny-1',
      promptText: 'permission: denied'
    });
    const result = await turn.result;
    // The strongest rejection the PEER itself offered was selected on the
    // adapter's default-deny authority — the operation is blocked.
    expect(result.stopReason).toBe('refusal');
    expect(result.outputText).toBe('rejected-1');
    expect(
      harness.observations.some(
        (event) => event.kind === 'permission-decision' && event.outcome === 'default-deny'
      )
    ).toBe(true);
  });

  it('refuses fs capability requests precisely while P07 is not integrated', async () => {
    const harness = await startSession({ fixtureArgs: ['--fs-request'] });
    closers.push(() => harness.role.close());
    const connection = harness.role.liveConnections()[0]!;
    const turn = await beginPrompt(harness, connection, {
      turnKey: 'fs-1',
      promptText: 'fs-probe'
    });
    const result = await turn.result;
    // The host answered the peer's fs/readTextFile with an explicit
    // method-level refusal (JSON-RPC methodNotFound) naming the missing
    // integration — no pretend success, no hang, no weak local fallback.
    expect(result.stopReason).toBe('refusal');
    expect(result.outputText).toBe('fs-error:-32601');
  });

  it('records a late permission decision when close overtakes the decider', async () => {
    const mode = { current: 'hang' as PermissionMode };
    const permissions = makePermissions(() => mode.current);
    const harness = await startSession({
      permissions: permissions.port,
      requestTimeoutMs: 800,
      cancelGraceMs: 150
    });
    const connection = harness.role.liveConnections()[0]!;
    const turn = await beginPrompt(harness, connection, {
      turnKey: 'late-1',
      promptText: 'permission: late'
    });
    const resultPromise = turn.result.then(
      () => 'unexpected-success' as const,
      (error: Error) => error.message
    );
    await until(() => permissions.requests.length === 1);

    // The decider never answers; close() overtakes it. The pending decision
    // is settled LATE (it can never authorize anything) and the open turn is
    // honestly unknown — the remote may or may not have acted.
    await connection.close('test-close');
    const rejection = await resultPromise;
    expect(rejection).not.toBe('unexpected-success');
    expect(
      harness.observations.some(
        (event) => event.kind === 'permission-decision' && event.outcome === 'late'
      )
    ).toBe(true);
    const stored = await harness.protocolStore.getTurn(turn.turnId);
    expect(stored?.state).toBe('unknown');
    expect(harness.role.liveConnections()).toHaveLength(0);
  });

  it('delivers a business cancel and settles the turn from the remote response', async () => {
    const harness = await startSession({});
    closers.push(() => harness.role.close());
    const connection = harness.role.liveConnections()[0]!;
    const turn = await beginPrompt(harness, connection, {
      turnKey: 'cancel-1',
      promptText: 'to-be-cancelled'
    });
    const resultPromise = turn.result;
    await connection.cancel(harness.sessionId);
    // The remote terminal state (its own cancelled response) settles the
    // turn — not a locally fabricated abort outcome.
    const result = await resultPromise;
    expect(result.stopReason).toBe('cancelled');
    const stored = await harness.protocolStore.getTurn(turn.turnId);
    expect(stored?.state).toBe('cancelled');
    expect(stored?.stopReason).toBe('cancelled');
  });

  it('declares a hanging turn unknown on timeout and tears the child tree down', async () => {
    const harness = await startSession({
      fixtureArgs: ['--hang'],
      requestTimeoutMs: 300,
      cancelGraceMs: 150
    });
    const connection = harness.role.liveConnections()[0]!;
    const turn = await beginPrompt(harness, connection, {
      turnKey: 'hang-1',
      promptText: 'never-answered'
    });
    await expect(turn.result).rejects.toThrow(/超时/);
    const stored = await harness.protocolStore.getTurn(turn.turnId);
    expect(stored?.state).toBe('unknown');
    expect(stored?.unknownReason).toBe('timeout');
    // The owned process tree is gone and the connection is closed for real.
    expect(harness.role.liveConnections()).toHaveLength(0);
    const closeFacts = harness.observations.filter((event) => event.kind === 'connection-close');
    expect(
      closeFacts.some((fact) => fact.kind === 'connection-close' && fact.reason === 'turn-timeout')
    ).toBe(true);
    const record = await harness.protocolStore.getConnection(harness.connectionId);
    expect(record?.state).toBe('closed');
  });

  it('persists an unknown outcome when the child dies mid-turn and never re-sends', async () => {
    const harness = await startSession({
      fixtureArgs: ['--exit-mid-turn'],
      requestTimeoutMs: 500,
      cancelGraceMs: 150
    });
    const connection = harness.role.liveConnections()[0]!;
    const turn = await beginPrompt(harness, connection, {
      turnKey: 'crash-1',
      promptText: 'die-now'
    });
    await expect(turn.result).rejects.toThrow();
    const stored = await harness.protocolStore.getTurn(turn.turnId);
    expect(stored?.state).toBe('unknown');
    expect(stored?.unknownReason).toBe('process-exit');
    // No auto-resend: exactly one send attempt, ever.
    expect(stored?.sendAttempts).toBe(1);
    expect(harness.role.liveConnections()).toHaveLength(0);
    // A duplicate beginTurn on the SAME business key against the now-dead
    // connection is refused at admission — it can never resurrect or re-send
    // the turn (recovery owns the unknown outcome).
    await expect(
      beginPrompt(harness, connection, { turnKey: 'crash-1', promptText: 'die-now' })
    ).rejects.toThrow(/尚未连接/);
    const after = await harness.protocolStore.getTurn(turn.turnId);
    expect(after?.state).toBe('unknown');
    expect(after?.sendAttempts).toBe(1);
  });

  it('tolerates a polluted protocol line from the peer and settles the hanging turn unknown', async () => {
    // The SDK answers a non-JSON line with a parse error and keeps reading;
    // the host must not crash, fake success, or hang forever — the turn
    // ends honestly unknown via the timeout boundary.
    const harness = await startSession({
      fixtureArgs: ['--pollute-mid'],
      requestTimeoutMs: 300,
      cancelGraceMs: 150
    });
    const connection = harness.role.liveConnections()[0]!;
    const turn = await beginPrompt(harness, connection, {
      turnKey: 'pollute-1',
      promptText: 'pollute-now'
    });
    await expect(turn.result).rejects.toThrow();
    const stored = await harness.protocolStore.getTurn(turn.turnId);
    expect(stored?.state).toBe('unknown');
    expect(['timeout', 'process-exit']).toContain(stored?.unknownReason);
  });

  it('refuses untrusted external agents without a P07 OS-isolation host', async () => {
    const harness = makeHarness({ trust: 'untrusted' });
    closers.push(() => harness.role.close());
    // No host port wired: production untrusted connections are refused —
    // cleared env / same-user subprocesses are not a security boundary.
    await expect(
      harness.role.connect({ peerId: 'fixture-peer', principal: PRINCIPAL })
    ).rejects.toThrow(/P07/);
    expect(harness.role.liveConnections()).toHaveLength(0);
    // A first-party-trusted host does NOT upgrade an untrusted peer either.
    const trustedHostHarness = makeHarness({ trust: 'untrusted' });
    closers.push(() => trustedHostHarness.role.close());
    const refusedRole = new AcpClientRole({
      authorization: AUTHORIZATION,
      registry: {
        get: async () => ({
          peerId: 'fixture-peer',
          name: 'untrusted peer',
          command: process.execPath,
          args: [FIXTURE_PATH],
          trust: 'untrusted' as const
        }),
        list: async () => []
      },
      protocolStore: trustedHostHarness.protocolStore,
      host: {
        isolation: 'first-party-trusted',
        spawn: async () => {
          throw new Error('must never be reached');
        }
      },
      config: { clientInfo: { name: 'keeco-acp-client', version: '0.0.0' } }
    });
    await expect(
      refusedRole.connect({ peerId: 'fixture-peer', principal: PRINCIPAL })
    ).rejects.toThrow(/P07/);
  });
});

describe('per-turn workspace capabilities: fs/* and terminal/* behind a WorkspaceGrant (P25c r3 item 2)', () => {
  const closers: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const close of closers.splice(0).reverse()) await close();
  });

  /**
   * Temp workspace with notes.txt inside and sibling-marker.txt OUTSIDE.
   * Roots are realpath'd: P07-L's access control rejects symlinked path
   * components (honest symlink_denied), and macOS tmpdir() lives behind
   * the /var → /private/var symlink.
   */
  function makeWorkspace(prefix: string): { base: string; root: string; sibling: string } {
    const base = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
    closers.push(() => rmSync(base, { recursive: true, force: true }));
    const root = join(base, 'ws');
    mkdirSync(root);
    writeFileSync(join(root, 'notes.txt'), 'workspace-notes');
    const sibling = join(base, 'sibling-marker.txt');
    writeFileSync(sibling, 'sibling-secret');
    return { base, root, sibling };
  }

  /** Client role with a per-turn workspace grant provider + observation sink. */
  function makeWorkspaceRole(input: {
    fixtureArgs: readonly string[];
    grantOf: (ids: { sessionId: string; turnId: string }) => WorkspaceGrant | null;
    observations: AcpObservationEvent[];
  }): AcpClientRole {
    return new AcpClientRole({
      authorization: AUTHORIZATION,
      registry: {
        get: async (peerId) =>
          peerId === 'fixture-peer'
            ? {
                peerId: 'fixture-peer',
                name: 'first-party fixture agent',
                command: process.execPath,
                args: [FIXTURE_PATH, ...input.fixtureArgs],
                trust: 'first-party' as const
              }
            : null,
        list: async () => []
      },
      protocolStore: new InMemoryAcpProtocolStore(),
      workspace: {
        grant: async ({ sessionId, turnId }) => input.grantOf({ sessionId, turnId })
      },
      config: {
        clientInfo: { name: 'keeco-acp-client', version: '0.0.0' },
        allowFirstPartyTrustedHost: true
      },
      observe: { observe: (event) => input.observations.push(event) }
    });
  }

  /** A fresh grant for the given workspace with per-test budgets. */
  function grantFor(
    root: string,
    ids: { sessionId: string; turnId: string },
    allow: readonly ('read' | 'write' | 'terminal')[],
    budgets: { maxReadBytes: number; maxWriteBytes: number; maxOutputBytes?: number }
  ): WorkspaceGrant {
    return {
      sessionId: ids.sessionId,
      turnId: ids.turnId,
      principal: {
        tenantId: PRINCIPAL.tenantId,
        workspaceId: PRINCIPAL.workspaceId,
        subject: `${PRINCIPAL.kind}:${PRINCIPAL.id}`
      },
      workspaceRoot: root,
      allow,
      maxReadBytes: budgets.maxReadBytes,
      maxWriteBytes: budgets.maxWriteBytes,
      ...(budgets.maxOutputBytes !== undefined ? { maxOutputBytes: budgets.maxOutputBytes } : {})
    };
  }

  it.runIf(SEATBELT)(
    'serves fs read/write inside the grant, refuses the sibling, and re-grants per turn',
    async () => {
      const { root, sibling } = makeWorkspace('acp-ws-');
      const observations: AcpObservationEvent[] = [];
      const mints: number[] = [];
      const role = makeWorkspaceRole({
        fixtureArgs: ['--fs-use'],
        grantOf: (ids) => {
          mints.push(1);
          return grantFor(root, ids, ['read', 'write'], {
            maxReadBytes: 4096,
            maxWriteBytes: 4096
          });
        },
        observations
      });
      closers.push(() => role.close());

      const connection = await role.connect({ peerId: 'fixture-peer', principal: PRINCIPAL });
      const { sessionId } = await connection.newSession(root);

      const first = await connection.beginTurn({
        sessionId,
        turnKey: 'ws-fs-1',
        promptText: 'fs-turn-1'
      });
      const firstResult = await first.result;
      // Inside the workspace: read + write succeed; the SIBLING read is
      // refused with the protocol's forbidden code (-32014), the honest
      // per-operation boundary — never a pretend success.
      expect(firstResult.outputText).toBe('fs:1|read:workspace-notes|write:ok|sibling:-32014');
      expect(readFileSync(join(root, 'out-1.txt'), 'utf8')).toBe('written-1');

      const second = await connection.beginTurn({
        sessionId,
        turnKey: 'ws-fs-2',
        promptText: 'fs-turn-2'
      });
      const secondResult = await second.result;
      // Turn 2 reads turn 1's file under a FRESH grant (allow-once per turn)
      // and may write again; the sibling stays refused.
      expect(secondResult.outputText).toBe('fs:2|read:written-1|write:ok|sibling:-32014');
      expect(readFileSync(join(root, 'out-2.txt'), 'utf8')).toBe('written-2');
      // The sibling was never touched host-side.
      expect(readFileSync(sibling, 'utf8')).toBe('sibling-secret');
      // Exactly one mint per turn (allow-once), revoked at each settlement.
      expect(mints).toHaveLength(2);
      expect(observations.filter((event) => event.kind === 'workspace-grant')).toHaveLength(2);
      expect(
        observations.filter(
          (event) => event.kind === 'workspace-grant-revoked' && event.reason === 'turn-settled'
        )
      ).toHaveLength(2);
    }
  );

  it.runIf(SEATBELT)(
    'serves terminals per turn and refuses TURN-1 terminal handles in turn 2',
    async () => {
      const { root } = makeWorkspace('acp-term-');
      const observations: AcpObservationEvent[] = [];
      const role = makeWorkspaceRole({
        fixtureArgs: ['--terminal-use'],
        grantOf: (ids) =>
          grantFor(root, ids, ['terminal'], {
            maxReadBytes: 4096,
            maxWriteBytes: 4096,
            maxOutputBytes: 65_536
          }),
        observations
      });
      closers.push(() => role.close());

      const connection = await role.connect({ peerId: 'fixture-peer', principal: PRINCIPAL });
      const { sessionId } = await connection.newSession(root);

      const first = await connection.beginTurn({
        sessionId,
        turnKey: 'ws-term-1',
        promptText: 'term-turn-1'
      });
      const firstResult = await first.result;
      expect(firstResult.outputText).toMatch(/^term:1\|created:[^|]+\|exit:0\|out:term-hello$/);

      const second = await connection.beginTurn({
        sessionId,
        turnKey: 'ws-term-2',
        promptText: 'term-turn-2'
      });
      const secondResult = await second.result;
      // The turn-1 terminal id is DEAD in turn 2 (resourceNotFound -32002);
      // a fresh create+release under the new grant succeeds.
      expect(secondResult.outputText).toBe('term:2|stale:-32002|fresh-release:ok');
      expect(
        observations.filter(
          (event) => event.kind === 'workspace-grant-revoked' && event.reason === 'turn-settled'
        )
      ).toHaveLength(2);
    }
  );

  it.skipIf(SEATBELT)(
    'refuses file I/O and terminal execution without the required OS isolation',
    async () => {
      for (const flag of ['--fs-use', '--terminal-use']) {
        const { root, sibling } = makeWorkspace('acp-unsupported-');
        const role = makeWorkspaceRole({
          fixtureArgs: [flag],
          grantOf: (ids) =>
            grantFor(root, ids, ['read', 'write', 'terminal'], {
              maxReadBytes: 4096,
              maxWriteBytes: 4096
            }),
          observations: []
        });
        closers.push(() => role.close());
        const connection = await role.connect({ peerId: 'fixture-peer', principal: PRINCIPAL });
        const { sessionId } = await connection.newSession(root);
        const turn = await connection.beginTurn({
          sessionId,
          turnKey: flag,
          promptText: 'unsupported host'
        });
        expect((await turn.result).outputText).toBe(
          flag === '--fs-use'
            ? 'fs:1|read-error:-32014|write-error:-32014|sibling:-32014'
            : 'term:1|t1-error:-32603'
        );
        expect(existsSync(join(root, 'out-1.txt'))).toBe(false);
        expect(readFileSync(join(root, 'notes.txt'), 'utf8')).toBe('workspace-notes');
        expect(readFileSync(sibling, 'utf8')).toBe('sibling-secret');
      }
    }
  );

  it('enforces the grant byte budgets on read and write', async () => {
    const { root } = makeWorkspace('acp-budget-');
    writeFileSync(join(root, 'notes.txt'), 'workspace-notes-longer-than-budget');
    const role = makeWorkspaceRole({
      fixtureArgs: ['--fs-use'],
      // Budgets far below the payload sizes: both operations must be
      // refused by the access snapshot (too_large), surfaced as -32014.
      grantOf: (ids) =>
        grantFor(root, ids, ['read', 'write'], { maxReadBytes: 4, maxWriteBytes: 4 }),
      observations: []
    });
    closers.push(() => role.close());

    const connection = await role.connect({ peerId: 'fixture-peer', principal: PRINCIPAL });
    const { sessionId } = await connection.newSession(root);
    const turn = await connection.beginTurn({
      sessionId,
      turnKey: 'ws-budget-1',
      promptText: 'budget-turn'
    });
    const result = await turn.result;
    expect(result.outputText).toBe('fs:1|read-error:-32014|write-error:-32014|sibling:-32014');
  });

  it('answers workspace requests with forbidden when the provider denies the turn', async () => {
    const { root } = makeWorkspace('acp-deny-');
    const role = makeWorkspaceRole({
      fixtureArgs: ['--fs-use'],
      grantOf: () => null,
      observations: []
    });
    closers.push(() => role.close());

    const connection = await role.connect({ peerId: 'fixture-peer', principal: PRINCIPAL });
    const { sessionId } = await connection.newSession(root);
    const turn = await connection.beginTurn({
      sessionId,
      turnKey: 'ws-deny-1',
      promptText: 'denied-turn'
    });
    const result = await turn.result;
    expect(result.outputText).toBe('fs:1|read-error:-32014|write-error:-32014|sibling:-32014');
  });
});
