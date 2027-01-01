import { afterEach, describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import websocket from '@fastify/websocket';
import WebSocket from 'ws';
import { newEntityId } from '@keeco/ids';
import {
  NODE_PROTOCOL_VERSION,
  type NodeCredentialClaims,
  type NodeEffectRecord
} from '@keeco/interaction-contracts';
import {
  computeHelloProof,
  MemoryControlPlaneSettlements,
  MemoryNodeJournal,
  NodeControlSession,
  NodeRemoteLink,
  NodeWsClient,
  PairingAuthority,
  sha256Hex
} from '@keeco/interaction-node';
import {
  INTERACTION_NODE_PATH,
  INTERACTION_NODE_PROTOCOL,
  NodeControlRegistry,
  registerInteractionNodeRoute
} from '../../apps/api/src/interaction-node-ws.js';
import { AUTHORITY_DOMAIN, CountingExecutor } from './helpers/remote-harness.js';

/**
 * WP10 node endpoint over a REAL upgrade — the socket binding in
 * apps/api/src/interaction-node-ws.ts against the REAL NodeWsClient from
 * @keeco/interaction-node: the mutual hello handshake, the credential
 * refusal close, a command→receipt round trip minted control-plane side
 * and verified node side over the wire, and the reconnect/CP-restart
 * reconcile. The session RULES are pinned by control-plane.test.ts; this
 * suite pins that both socket bindings speak the same contract.
 */

const cleanup: Array<() => Promise<void>> = [];

interface EndpointStack {
  registry: NodeControlRegistry;
  authority: PairingAuthority;
  url: string;
  unacknowledged: NodeEffectRecord[];
  settlements: MemoryControlPlaneSettlements;
}

/**
 * One control-plane process: its own registry and settlements. Pass an
 * existing authority to simulate credentials that outlive a restart (in
 * production the credential store is durable; the in-memory authority is
 * the honest boundary recorded in the ledger).
 */
async function stack(input?: {
  authority?: PairingAuthority;
  onUnacknowledgedEffect?: (effect: NodeEffectRecord) => void | Promise<void>;
}): Promise<EndpointStack> {
  const authority = input?.authority ?? new PairingAuthority();
  const settlements = new MemoryControlPlaneSettlements();
  const unacknowledged: NodeEffectRecord[] = [];
  const app = Fastify({ logger: false });
  await app.register(websocket, {
    options: {
      // Same admission rule as the app.ts upgrade dispatcher: ws does not
      // abort on `false` — it merely negotiates no protocol, and the route
      // handler's own check is the gate that closes 1002.
      handleProtocols: (protocols: Set<string>) =>
        protocols.has(INTERACTION_NODE_PROTOCOL) ? INTERACTION_NODE_PROTOCOL : false
    }
  });
  const registry = registerInteractionNodeRoute(app, {
    authority,
    authorityDomain: AUTHORITY_DOMAIN,
    settlements,
    onUnacknowledgedEffect: async (effect) => {
      unacknowledged.push(effect);
      await input?.onUnacknowledgedEffect?.(effect);
    }
  });
  await app.listen({ host: '127.0.0.1', port: 0 });
  const address = app.server.address();
  if (!address || typeof address === 'string') throw new Error('expected tcp address');
  cleanup.push(async () => {
    await app.close();
  });
  return {
    registry,
    authority,
    url: `ws://127.0.0.1:${address.port}${INTERACTION_NODE_PATH}`,
    unacknowledged,
    settlements
  };
}

/** Pair one node credential on the given authority. */
async function pairNode(authority: PairingAuthority): Promise<{
  claims: NodeCredentialClaims;
  secret: string;
}> {
  const issue = await authority.issuePairing({
    accountId: newEntityId(),
    deviceId: newEntityId(),
    kinds: ['browser'],
    providers: ['playwright'],
    authorityDomain: AUTHORITY_DOMAIN,
    ttlMs: 60_000,
    now: Date.now()
  });
  const consumed = await authority.consumePairing({
    code: issue.code,
    nodeId: newEntityId(),
    now: Date.now() + 1
  });
  if (consumed.status !== 'issued') throw new Error('pairing failed: ' + consumed.reason);
  return { claims: consumed.credential.claims, secret: consumed.credential.secret };
}

/** A live node (link + client) over the endpoint; waits for a ready session. */
async function connectNode(
  stack_: EndpointStack,
  claims: NodeCredentialClaims,
  secret: string,
  journal: MemoryNodeJournal = new MemoryNodeJournal(),
  executor: CountingExecutor = new CountingExecutor()
): Promise<{
  client: NodeWsClient;
  link: NodeRemoteLink;
  executor: CountingExecutor;
  session: NodeControlSession;
}> {
  const link = new NodeRemoteLink({
    claims,
    secret,
    journal,
    executor,
    freshnessMs: 60_000,
    now: () => Date.now()
  });
  const client = new NodeWsClient({ url: stack_.url, claims, secret, link });
  const connected = await client.connect();
  if (connected.status !== 'connected') {
    throw new Error('node connect refused: ' + connected.refusal.kind);
  }
  const session = await waitForReadySession(stack_.registry, claims.nodeId);
  return { client, link, executor, session };
}

/** Open a raw node WebSocket and complete the signed hello handshake. */
async function connectRawSocket(
  stack_: EndpointStack,
  claims: NodeCredentialClaims,
  secret: string
): Promise<{ socket: WebSocket; session: NodeControlSession }> {
  const socket = new WebSocket(stack_.url, [INTERACTION_NODE_PROTOCOL]);
  await new Promise<void>((resolve, reject) => {
    socket.once('open', () => resolve());
    socket.once('error', reject);
  });
  const nonce = `nonce-${newEntityId()}`;
  const helloOk = new Promise<void>((resolve, reject) => {
    const onMessage = (data: Buffer): void => {
      socket.off('close', onClose);
      const parsed = JSON.parse(data.toString('utf8')) as { type?: string };
      if (parsed.type === 'hello-ok') resolve();
      else reject(new Error('unexpected handshake reply: ' + String(parsed.type)));
    };
    const onClose = (code: number): void => {
      socket.off('message', onMessage);
      reject(new Error('closed during hello: ' + code));
    };
    socket.once('message', onMessage);
    socket.once('close', onClose);
  });
  socket.send(
    JSON.stringify({
      type: 'hello',
      protocolVersion: NODE_PROTOCOL_VERSION,
      nodeId: claims.nodeId,
      nonce,
      proof: computeHelloProof(secret, { nodeId: claims.nodeId, nonce })
    })
  );
  await helloOk;
  const session = await waitForReadySession(stack_.registry, claims.nodeId);
  return { socket, session };
}

async function waitForReadySession(
  registry: NodeControlRegistry,
  nodeId: string
): Promise<NodeControlSession> {
  const deadline = Date.now() + 5_000;
  for (;;) {
    const session = registry.sessionFor(nodeId);
    if (session !== null && session.state() === 'ready') return session;
    if (Date.now() > deadline) throw new Error('session never became ready');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function waitForClose(socket: WebSocket): Promise<{ code: number; reason: string }> {
  return new Promise((resolve) => {
    socket.once('close', (code: number, reason: Buffer) =>
      resolve({ code, reason: reason.toString('utf8') })
    );
  });
}

afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()!();
});

describe('WP10 node endpoint over real sockets', () => {
  it('refuses connections without the node subprotocol', async () => {
    const stack_ = await stack();
    const socket = new WebSocket(stack_.url);
    const result = await waitForClose(socket);
    expect(result.code).toBe(1002);
    expect(result.reason).toContain('subprotocol required');
  });

  it('a wrong credential secret is refused with the 4003 credential close', async () => {
    const stack_ = await stack();
    const { claims } = await pairNode(stack_.authority);
    const link = new NodeRemoteLink({
      claims,
      secret: 'not-the-secret',
      journal: new MemoryNodeJournal(),
      executor: new CountingExecutor(),
      freshnessMs: 60_000,
      now: () => Date.now()
    });
    const client = new NodeWsClient({
      url: stack_.url,
      claims,
      secret: 'not-the-secret',
      link
    });
    const result = await client.connect();
    if (result.status !== 'refused') throw new Error('expected refusal');
    expect(result.refusal.kind).toBe('credential_refused');
    if (result.refusal.kind === 'credential_refused') {
      expect(result.refusal.detail).toContain('credential');
    }
    // The node was never introduced — nothing is registered.
    await waitFor(() => stack_.registry.size() === 0);
  });

  it('unverified traffic: anything before hello is closed 1002, never answered', async () => {
    const stack_ = await stack();
    const socket = new WebSocket(stack_.url, [INTERACTION_NODE_PROTOCOL]);
    await new Promise<void>((resolve, reject) => {
      socket.once('open', () => resolve());
      socket.once('error', reject);
    });
    socket.send(JSON.stringify({ type: 'journal-report', settled: [], unsettled: [] }));
    const result = await waitForClose(socket);
    expect(result.code).toBe(1002);
    expect(result.reason).toContain('hello required');
  });

  it('a full round trip: CP-minted command verifies node-side and the receipt settles CP-side', async () => {
    const stack_ = await stack();
    const { claims, secret } = await pairNode(stack_.authority);
    const node = await connectNode(stack_, claims, secret);
    const sent = node.session.sendCommand({
      kind: 'command',
      capability: { kind: 'browser', provider: 'playwright' },
      runId: newEntityId(),
      binding: { resourceId: newEntityId(), activationId: newEntityId(), generation: 1 },
      fence: 1,
      argsDigest: sha256Hex('wire-round-trip')
    });
    if (sent.status !== 'sent') throw new Error('send refused: ' + sent.reason);
    // The node executes exactly once; the receipt crosses the wire back.
    await waitFor(() => node.executor.calls.length === 1);
    await waitFor(() => stack_.settlements.settledInvocationIds().has(sent.envelope.invocationId));
    await waitFor(() => node.session.reconcileState()?.status === 'ready');
    expect(node.session.reassignment({ leaseExpired: true })).toEqual({
      decision: 'allow',
      note: 'clean'
    });
    node.client.close();
  });

  it('node reconnect after a CP restart: the same journal re-ingests as unacknowledged evidence', async () => {
    const first = await stack();
    const { claims, secret } = await pairNode(first.authority);
    const journal = new MemoryNodeJournal();
    const executor = new CountingExecutor();
    const node = await connectNode(first, claims, secret, journal, executor);
    const sent = node.session.sendCommand({
      kind: 'command',
      capability: { kind: 'browser', provider: 'playwright' },
      runId: newEntityId(),
      binding: { resourceId: newEntityId(), activationId: newEntityId(), generation: 1 },
      fence: 1,
      argsDigest: sha256Hex('wire-restart')
    });
    if (sent.status !== 'sent') throw new Error('send refused: ' + sent.reason);
    await waitFor(() => first.settlements.settledInvocationIds().has(sent.envelope.invocationId));
    expect(executor.calls).toHaveLength(1);
    node.client.close();
    // Control-plane restart: a FRESH process (registry and settlements are
    // gone with the old one); only the credential authority survives.
    const second = await stack({ authority: first.authority });
    const reconnected = await connectNode(second, claims, secret, journal, executor);
    await waitFor(() => second.unacknowledged.length === 1);
    expect(second.unacknowledged[0]!.key.invocationId).toBe(sent.envelope.invocationId);
    // Same journal, no re-execution; the fresh control plane is whole again.
    expect(executor.calls).toHaveLength(1);
    expect(reconnected.session.reconcileState()?.status).toBe('ready');
    expect(reconnected.session.reassignment({ leaseExpired: true })).toEqual({
      decision: 'allow',
      note: 'clean'
    });
    reconnected.client.close();
  });

  it('a superseded socket sending a later frame never re-registers or detaches the active session', async () => {
    const stack_ = await stack();
    const { claims, secret } = await pairNode(stack_.authority);
    const first = await connectRawSocket(stack_, claims, secret);
    const second = await connectNode(stack_, claims, secret);

    expect(stack_.registry.sessionFor(claims.nodeId)).toBe(second.session);
    expect(first.session.state()).toBe('detached');
    expect(second.session.state()).toBe('ready');

    // The superseded socket is still open; a late frame from it must not
    // re-register the detached session or detach the newly active session.
    first.socket.send(JSON.stringify({ type: 'journal-report', settled: [], unsettled: [] }));
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(stack_.registry.sessionFor(claims.nodeId)).toBe(second.session);
    expect(second.session.state()).toBe('ready');
    const sent = second.session.sendCommand({
      kind: 'command',
      capability: { kind: 'browser', provider: 'playwright' },
      runId: newEntityId(),
      binding: { resourceId: newEntityId(), activationId: newEntityId(), generation: 1 },
      fence: 1,
      argsDigest: sha256Hex('after-superseded-frame')
    });
    expect(sent.status).toBe('sent');

    first.socket.close();
    second.client.close();
  });

  it('an in-flight async handle settling after close and reconnect never re-registers or detaches the live session', async () => {
    let releaseEffect!: () => void;
    let enteredEffect!: () => void;
    const effectStarted = new Promise<void>((resolve) => {
      enteredEffect = resolve;
    });
    const effectGate = new Promise<void>((resolve) => {
      releaseEffect = resolve;
    });

    const stack_ = await stack({
      onUnacknowledgedEffect: async () => {
        enteredEffect();
        await effectGate;
      }
    });
    const { claims, secret } = await pairNode(stack_.authority);
    const first = await connectRawSocket(stack_, claims, secret);

    // Send a journal-report with one settled effect so handle() awaits onUnacknowledgedEffect.
    first.socket.send(
      JSON.stringify({
        type: 'journal-report',
        settled: [
          {
            operationId: newEntityId(),
            key: {
              invocationId: newEntityId(),
              nodeId: claims.nodeId,
              authorityDomain: AUTHORITY_DOMAIN
            },
            argsDigest: sha256Hex('in-flight-reconcile'),
            execution: 'completed',
            effect: 'confirmed'
          }
        ],
        unsettled: []
      })
    );
    await effectStarted;

    // Close the first socket while handle() is still in flight, then reconnect.
    const closed = waitForClose(first.socket);
    first.socket.close();
    await closed;
    await waitFor(() => stack_.registry.sessionFor(claims.nodeId) === null);

    const second = await connectNode(stack_, claims, secret);
    expect(stack_.registry.sessionFor(claims.nodeId)).toBe(second.session);
    expect(second.session.state()).toBe('ready');

    // Now let the detached first session's in-flight handle() finish.
    releaseEffect();
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(stack_.registry.sessionFor(claims.nodeId)).toBe(second.session);
    expect(second.session.state()).toBe('ready');
    second.client.close();
  });

  it('a rejected handle() terminates and unregisters the session without re-registering or clobbering a newer session', async () => {
    let rejectEffect!: (err: Error) => void;
    let enteredEffect!: () => void;
    const effectStarted = new Promise<void>((resolve) => {
      enteredEffect = resolve;
    });
    const effectGate = new Promise<void>((_resolve, reject) => {
      rejectEffect = reject;
    });

    const stack_ = await stack({
      onUnacknowledgedEffect: async () => {
        enteredEffect();
        await effectGate;
      }
    });
    const { claims, secret } = await pairNode(stack_.authority);
    const first = await connectRawSocket(stack_, claims, secret);

    first.socket.send(
      JSON.stringify({
        type: 'journal-report',
        settled: [
          {
            operationId: newEntityId(),
            key: {
              invocationId: newEntityId(),
              nodeId: claims.nodeId,
              authorityDomain: AUTHORITY_DOMAIN
            },
            argsDigest: sha256Hex('in-flight-reject'),
            execution: 'completed',
            effect: 'confirmed'
          }
        ],
        unsettled: []
      })
    );
    await effectStarted;

    // Reject after the first socket already closed: .catch() must never fall
    // through into .then() and leak the terminated session back into registry.
    const closed = waitForClose(first.socket);
    first.socket.close();
    await closed;
    await waitFor(() => stack_.registry.sessionFor(claims.nodeId) === null);

    rejectEffect(new Error('reconcile failed'));
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(first.session.state()).toBe('detached');
    expect(stack_.registry.sessionFor(claims.nodeId)).toBeNull();
    expect(stack_.registry.size()).toBe(0);
  });
});

function waitFor(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const check = (): void => {
      if (predicate()) {
        resolve();
        return;
      }
      if (Date.now() - started > timeoutMs) {
        reject(new Error('condition not reached in ' + timeoutMs + 'ms'));
        return;
      }
      setTimeout(check, 10);
    };
    check();
  });
}
