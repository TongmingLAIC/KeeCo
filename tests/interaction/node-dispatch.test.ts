import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import {
  NodeControlSession,
  NodeDispatchExecutor,
  PairingAuthority,
  computeHelloProof
} from '@keeco/interaction-node';
import { NODE_PROTOCOL_VERSION, type NodeMessage } from '@keeco/interaction-contracts';

/**
 * WP10 dispatch consumer — the promise face over sendCommand/onReceipt.
 * Package-level truth worth locking (the provider adapters that USE it are
 * WP08/WP11; this file proves envelope→receipt closure, not providers):
 *
 *   - execute resolves with the exact minted envelope + the node's receipt;
 *   - a DETACH mid-flight does not fail the promise (§14: reconnect may
 *     still deliver the receipt) — only the deadline refuses;
 *   - deadline expiry refuses 'deadline_expired' and leaves no waiter;
 *   - cancels return without pending on a receipt;
 *   - out-of-scope capabilities refuse before anything is sent.
 */

const AUTHORITY_DOMAIN = 'keeco-dispatch-test';

/** Collecting transport — the socket in miniature. */
class FakeTransport {
  sent: NodeMessage[] = [];
  closed: Array<{ code: number; reason: string }> = [];
  send(message: NodeMessage): void {
    this.sent.push(message);
  }
  close(code: number, reason: string): void {
    this.closed.push({ code, reason });
  }
}

async function pairAndIntroduceNode(authority: PairingAuthority, dispatcher: NodeDispatchExecutor) {
  const issued = await authority.issuePairing({
    accountId: newEntityId(),
    deviceId: newEntityId(),
    kinds: ['browser'],
    providers: ['playwright'],
    authorityDomain: AUTHORITY_DOMAIN,
    ttlMs: 60_000,
    now: Date.now()
  });
  const nodeId = newEntityId();
  const consumed = await authority.consumePairing({ code: issued.code, nodeId, now: Date.now() });
  if (consumed.status !== 'issued') throw new Error('consume refused');
  const session = new NodeControlSession({
    authority,
    authorityDomain: AUTHORITY_DOMAIN,
    onReceipt: (message) => dispatcher.acceptReceipt(message)
  });
  const transport = new FakeTransport();
  session.attach(transport);
  const nonce = 'n-' + randomBytes(8).toString('hex');
  await session.handle({
    type: 'hello',
    protocolVersion: NODE_PROTOCOL_VERSION,
    nodeId,
    nonce,
    proof: computeHelloProof(consumed.credential.secret, { nodeId, nonce })
  });
  if (session.state() !== 'ready')
    throw new Error('hello did not introduce: ' + JSON.stringify(transport.closed));
  return { session, transport, nodeId, secret: consumed.credential.secret };
}

async function introducedSession() {
  const authority = new PairingAuthority();
  const dispatcher = new NodeDispatchExecutor();
  const { session, transport, nodeId, secret } = await pairAndIntroduceNode(authority, dispatcher);
  const registry = {
    sessionFor(id: string): NodeControlSession | null {
      return id === nodeId ? session : null;
    }
  };
  dispatcher.bindRegistry(registry);
  return { authority, dispatcher, session, transport, nodeId, secret };
}

function commandInput(nodeId: string, overrides: Record<string, unknown> = {}) {
  return {
    nodeId,
    kind: 'command' as const,
    capability: { kind: 'browser' as const, provider: 'playwright' },
    runId: newEntityId(),
    binding: { resourceId: newEntityId(), activationId: newEntityId(), generation: 1 },
    fence: 3,
    argsDigest: 'sha256:' + 'ab'.repeat(32),
    ...overrides
  };
}

describe('WP10 node dispatch executor', () => {
  it('resolves with the exact minted envelope and the node receipt', async () => {
    const { dispatcher, session, transport, nodeId } = await introducedSession();
    const outcomePromise = dispatcher.execute(commandInput(nodeId));
    expect(dispatcher.pendingCount()).toBe(1);
    const envelope = transport.sent.find((message) => message.type === 'envelope');
    if (envelope === undefined || envelope.type !== 'envelope') throw new Error('no envelope sent');
    const invocationId = envelope.envelope.invocationId;
    expect(dispatcher.envelopeOf(invocationId)?.invocationId).toBe(invocationId);

    await session.handle({
      type: 'receipt',
      receipt: {
        operationId: newEntityId(),
        execution: 'completed',
        effect: 'confirmed',
        verification: 'not_checked',
        attachmentIds: []
      },
      key: { authorityDomain: AUTHORITY_DOMAIN, nodeId, invocationId }
    });

    const outcome = await outcomePromise;
    if (outcome.status !== 'dispatched')
      throw new Error('not dispatched: ' + JSON.stringify(outcome));
    expect(outcome.envelope.invocationId).toBe(invocationId);
    expect(outcome.receipt.receipt.execution).toBe('completed');
    expect(dispatcher.pendingCount()).toBe(0);
  });

  it('a detach mid-flight does NOT fail the promise — the deadline is the only clock', async () => {
    const { dispatcher, session, nodeId } = await introducedSession();
    const outcomePromise = dispatcher.execute(
      commandInput(nodeId, { deadlineMs: Date.now() + 250 })
    );
    session.detach();
    // Still pending: the receipt may arrive on a reconnected socket.
    await new Promise((done) => setTimeout(done, 50));
    expect(dispatcher.pendingCount()).toBe(1);
    const outcome = await outcomePromise;
    expect(outcome).toEqual({ status: 'refused', reason: 'deadline_expired' });
    expect(dispatcher.pendingCount()).toBe(0);
  });

  it('refuses node_disconnected before minting anything', async () => {
    const { dispatcher } = await introducedSession();
    const outcome = await dispatcher.execute(commandInput(newEntityId()));
    expect(outcome).toEqual({ status: 'refused', reason: 'node_disconnected' });
  });

  it('refuses out-of-scope capabilities at the session boundary', async () => {
    const { dispatcher, transport, nodeId } = await introducedSession();
    const outcome = await dispatcher.execute(
      commandInput(nodeId, { capability: { kind: 'computer' as const, provider: 'playwright' } })
    );
    expect(outcome).toEqual({ status: 'refused', reason: 'out_of_scope' });
    expect(transport.sent.filter((message) => message.type === 'envelope')).toHaveLength(0);
  });

  it('cancels send once and never pend on a receipt', async () => {
    const { dispatcher, transport, nodeId } = await introducedSession();
    const outcome = await dispatcher.execute(commandInput(nodeId, { kind: 'cancel' }));
    if (outcome.status !== 'sent')
      throw new Error('cancel did not send: ' + JSON.stringify(outcome));
    expect(outcome.envelope.kind).toBe('cancel');
    expect(transport.sent.filter((message) => message.type === 'envelope')).toHaveLength(1);
    expect(dispatcher.pendingCount()).toBe(0);
  });

  it('answers hello with hello-ok over the fake transport', async () => {
    // Guards the handshake the dispatch path rides on: introduce() HMACs
    // nodeHelloMaterial(...) — a client proof over the RAW nonce would
    // refuse credential_unknown with no other symptom.
    const { session, transport } = await introducedSession();
    expect(session.state()).toBe('ready');
    expect(transport.closed).toHaveLength(0);
    const helloOk = transport.sent.find((message) => message.type === 'hello-ok');
    expect(helloOk).toBeDefined();
  });

  it('ignores receipts from a different node sharing the same dispatcher', async () => {
    const authority = new PairingAuthority();
    const dispatcher = new NodeDispatchExecutor();
    const nodeA = await pairAndIntroduceNode(authority, dispatcher);
    const nodeB = await pairAndIntroduceNode(authority, dispatcher);
    const sessions = new Map<string, NodeControlSession>([
      [nodeA.nodeId, nodeA.session],
      [nodeB.nodeId, nodeB.session]
    ]);
    dispatcher.bindRegistry({ sessionFor: (id) => sessions.get(id) ?? null });

    const outcomePromise = dispatcher.execute(commandInput(nodeA.nodeId));
    const envelope = nodeA.transport.sent.find((message) => message.type === 'envelope');
    if (envelope === undefined || envelope.type !== 'envelope') throw new Error('no envelope sent');
    const invocationId = envelope.envelope.invocationId;

    // Node B sends a receipt under its own nodeId referencing Node A's invocationId.
    await nodeB.session.handle({
      type: 'receipt',
      receipt: {
        operationId: newEntityId(),
        execution: 'failed',
        effect: 'none',
        verification: 'failed',
        attachmentIds: []
      },
      key: { authorityDomain: AUTHORITY_DOMAIN, nodeId: nodeB.nodeId, invocationId }
    });

    // Must not resolve Node A's pending waiter.
    expect(dispatcher.pendingCount()).toBe(1);

    // Node A's genuine receipt still resolves the waiter cleanly.
    await nodeA.session.handle({
      type: 'receipt',
      receipt: {
        operationId: newEntityId(),
        execution: 'completed',
        effect: 'confirmed',
        verification: 'passed',
        attachmentIds: []
      },
      key: { authorityDomain: AUTHORITY_DOMAIN, nodeId: nodeA.nodeId, invocationId }
    });

    const outcome = await outcomePromise;
    if (outcome.status !== 'dispatched')
      throw new Error('not dispatched: ' + JSON.stringify(outcome));
    expect(outcome.receipt.key.nodeId).toBe(nodeA.nodeId);
    expect(outcome.receipt.receipt.execution).toBe('completed');
    expect(dispatcher.pendingCount()).toBe(0);
  });

  it('ignores receipts with a mismatched authorityDomain', async () => {
    const { dispatcher, session, transport, nodeId } = await introducedSession();
    const outcomePromise = dispatcher.execute(commandInput(nodeId));
    const envelope = transport.sent.find((message) => message.type === 'envelope');
    if (envelope === undefined || envelope.type !== 'envelope') throw new Error('no envelope sent');
    const invocationId = envelope.envelope.invocationId;

    dispatcher.acceptReceipt({
      type: 'receipt',
      receipt: {
        operationId: newEntityId(),
        execution: 'failed',
        effect: 'none',
        verification: 'failed',
        attachmentIds: []
      },
      key: { authorityDomain: 'other-authority.example', nodeId, invocationId }
    });

    expect(dispatcher.pendingCount()).toBe(1);

    await session.handle({
      type: 'receipt',
      receipt: {
        operationId: newEntityId(),
        execution: 'completed',
        effect: 'confirmed',
        verification: 'passed',
        attachmentIds: []
      },
      key: { authorityDomain: AUTHORITY_DOMAIN, nodeId, invocationId }
    });

    const outcome = await outcomePromise;
    if (outcome.status !== 'dispatched')
      throw new Error('not dispatched: ' + JSON.stringify(outcome));
    expect(outcome.receipt.key.authorityDomain).toBe(AUTHORITY_DOMAIN);
    expect(outcome.receipt.receipt.execution).toBe('completed');
    expect(dispatcher.pendingCount()).toBe(0);
  });
});
