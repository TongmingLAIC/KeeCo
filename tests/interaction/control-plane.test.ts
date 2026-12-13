import { describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import type { NodeEffectRecord, NodeMessage } from '@keeco/interaction-contracts';
import { newEntityId } from '@keeco/ids';
import {
  MemoryControlPlaneSettlements,
  MemoryNodeJournal,
  NodeControlSession,
  NodeRemoteLink,
  computeHelloProof,
  type ControlPlaneTransport,
  type PairingAuthority
} from '@keeco/interaction-node';
import {
  AUTHORITY_DOMAIN,
  CountingExecutor,
  pairedCredential,
  sha256
} from './helpers/remote-harness.js';

/**
 * WP10 control-plane session (design §14 steps 1/4/5) — the CP half of the
 * node link, transport-neutral: hello possession enforcement, scope-checked
 * envelope minting under the credential secret, pending-until-receipt with
 * same-id retransmission, receipt reordering tolerance, and the
 * CP-restart recovery where a fresh control plane re-ingests journal
 * evidence it has no record of.
 */

interface SessionHarness {
  session: NodeControlSession;
  collector: CpTransportCollector;
  settlements: MemoryControlPlaneSettlements;
  unacknowledged: NodeEffectRecord[];
  nowMs: { value: number };
  nonce: string;
  authority: PairingAuthority;
  nodeId: string;
  secret: string;
}

class CpTransportCollector {
  readonly sent: NodeMessage[] = [];
  closed: { code: number; reason: string } | null = null;
  readonly transport: ControlPlaneTransport = {
    send: (message) => {
      this.sent.push(message);
    },
    close: (code, reason) => {
      this.closed = { code, reason };
    }
  };
}

async function makeSession(input?: { startAt?: number }): Promise<SessionHarness> {
  const nowMs = { value: input?.startAt ?? 1_000 };
  const { authority, claims, secret } = await pairedCredential();
  const collector = new CpTransportCollector();
  const settlements = new MemoryControlPlaneSettlements();
  const unacknowledged: NodeEffectRecord[] = [];
  const session = new NodeControlSession({
    authorityDomain: AUTHORITY_DOMAIN,
    authority,
    now: () => nowMs.value,
    settlements,
    onUnacknowledgedEffect: (effect) => {
      unacknowledged.push(effect);
    }
  });
  session.attach(collector.transport);
  const nonce = randomBytes(16).toString('hex');
  return {
    session,
    collector,
    settlements,
    unacknowledged,
    nowMs,
    nonce,
    authority,
    nodeId: claims.nodeId,
    secret
  };
}

/** A hello from the harness's paired node (optionally under a wrong secret). */
function helloFor(harness: SessionHarness, secretOverride?: string): NodeMessage {
  return {
    type: 'hello',
    protocolVersion: 1,
    nodeId: harness.nodeId,
    nonce: harness.nonce,
    proof: computeHelloProof(secretOverride ?? harness.secret, {
      nodeId: harness.nodeId,
      nonce: harness.nonce
    })
  };
}

const capability = { kind: 'browser' as const, provider: 'playwright' };

describe('control-plane session handshake (§14 step 1)', () => {
  it('hello verifies once, answers hello-ok, and sets the claims', async () => {
    const harness = await makeSession();
    await harness.session.handle(helloFor(harness));
    expect(harness.session.state()).toBe('ready');
    expect(harness.collector.closed).toBeNull();
    expect(harness.session.nodeClaims()?.authorityDomain).toBe(AUTHORITY_DOMAIN);
  });

  it('nothing but hello flows before the possession proof — and a second hello is a protocol error', async () => {
    const harness = await makeSession();
    await harness.session.handle({ type: 'journal-report', settled: [], unsettled: [] });
    expect(harness.collector.closed).toMatchObject({ code: 1002 });
    const second = await makeSession();
    await second.session.handle(helloFor(second));
    await second.session.handle(helloFor(second));
    expect(second.collector.closed).toMatchObject({ code: 1002, reason: 'already introduced' });
  });

  it('a wrong possession proof is refused fail-closed with the credential reason', async () => {
    const harness = await makeSession();
    await harness.session.handle(helloFor(harness, 'not-the-secret'));
    expect(harness.collector.closed).toMatchObject({ code: 4003 });
    expect(harness.collector.closed?.reason).toContain('credential');
    expect(harness.session.nodeClaims()).toBeNull();
  });
});

describe('control-plane command minting (§14)', () => {
  const binding = () => ({ resourceId: newEntityId(), activationId: newEntityId(), generation: 1 });

  it('refuses before hello, after detach, and outside the paired scope', async () => {
    const harness = await makeSession();
    const args = { runId: newEntityId(), binding: binding(), fence: 1, argsDigest: sha256('a') };
    expect(harness.session.sendCommand({ kind: 'command', capability, ...args })).toEqual({
      status: 'refused',
      reason: 'not_introduced'
    });
    await harness.session.handle(helloFor(harness));
    harness.session.detach();
    expect(harness.session.sendCommand({ kind: 'command', capability, ...args })).toEqual({
      status: 'refused',
      reason: 'node_disconnected'
    });

    const scoped = await makeSession();
    await scoped.session.handle(helloFor(scoped));
    // pairedCredential() scopes to browser/playwright only.
    expect(
      scoped.session.sendCommand({
        kind: 'command',
        capability: { kind: 'computer', provider: 'cua' },
        ...args
      })
    ).toEqual({ status: 'refused', reason: 'out_of_scope' });
  });

  it('mints a scoped envelope and holds it pending until the receipt settles it', async () => {
    const harness = await makeSession();
    await harness.session.handle(helloFor(harness));
    const sent = harness.session.sendCommand({
      kind: 'command',
      capability,
      runId: newEntityId(),
      binding: binding(),
      fence: 1,
      argsDigest: sha256('x')
    });
    if (sent.status !== 'sent') throw new Error(sent.reason);
    expect(sent.envelope.authorityDomain).toBe(AUTHORITY_DOMAIN);
    await harness.session.handle({
      type: 'receipt',
      receipt: {
        operationId: newEntityId(),
        execution: 'completed',
        effect: 'confirmed',
        verification: 'not_checked',
        attachmentIds: []
      },
      key: {
        authorityDomain: sent.envelope.authorityDomain,
        nodeId: harness.nodeId,
        invocationId: sent.envelope.invocationId
      }
    });
    expect(harness.settlements.settledInvocationIds().has(sent.envelope.invocationId)).toBe(true);
    expect(harness.session.expiredInvocations()).toHaveLength(0);
    expect(harness.session.reassignment({ leaseExpired: true })).toEqual({
      decision: 'allow',
      note: 'clean'
    });
  });

  it('receipts may reorder: both invocations settle regardless of arrival order', async () => {
    const harness = await makeSession();
    await harness.session.handle(helloFor(harness));
    const first = harness.session.sendCommand({
      kind: 'command',
      capability,
      runId: newEntityId(),
      binding: binding(),
      fence: 1,
      argsDigest: sha256('1')
    });
    const second = harness.session.sendCommand({
      kind: 'command',
      capability,
      runId: newEntityId(),
      binding: binding(),
      fence: 2,
      argsDigest: sha256('2')
    });
    if (first.status !== 'sent' || second.status !== 'sent') throw new Error('send refused');
    const receiptFor = (invocationId: string): NodeMessage => ({
      type: 'receipt',
      receipt: {
        operationId: newEntityId(),
        execution: 'completed',
        effect: 'confirmed',
        verification: 'not_checked',
        attachmentIds: []
      },
      key: { authorityDomain: AUTHORITY_DOMAIN, nodeId: harness.nodeId, invocationId }
    });
    // Deliberately reversed arrival order (WP10 acceptance: 重排).
    await harness.session.handle(receiptFor(second.envelope.invocationId));
    await harness.session.handle(receiptFor(first.envelope.invocationId));
    const settled = harness.settlements.settledInvocationIds();
    expect(settled.has(first.envelope.invocationId)).toBe(true);
    expect(settled.has(second.envelope.invocationId)).toBe(true);
  });

  it('retransmission reuses the exact envelope; a dead deadline is never resent', async () => {
    const harness = await makeSession();
    await harness.session.handle(helloFor(harness));
    const sent = harness.session.sendCommand({
      kind: 'command',
      capability,
      runId: newEntityId(),
      binding: binding(),
      fence: 1,
      argsDigest: sha256('r'),
      deadlineMs: harness.nowMs.value + 500
    });
    if (sent.status !== 'sent') throw new Error(sent.reason);
    // ACK loss: the receipt never arrives; retry BEFORE the deadline → the
    // same invocation id, the same proof, byte-identical intent.
    harness.collector.sent.length = 0;
    expect(harness.session.retryPending()).toBe(1);
    const retry = harness.collector.sent.find((message) => message.type === 'envelope');
    if (retry?.type !== 'envelope') throw new Error('retry envelope missing');
    expect(retry.envelope.invocationId).toBe(sent.envelope.invocationId);
    expect(retry.envelope.proof).toBe(sent.envelope.proof);
    expect(harness.session.expiredInvocations()).toHaveLength(0);
    // Past the deadline the envelope is dead — surfaced, never re-sent.
    harness.nowMs.value += 501;
    harness.collector.sent.length = 0;
    expect(harness.session.retryPending()).toBe(0);
    expect(harness.session.expiredInvocations()).toEqual([sent.envelope.invocationId]);
  });

  it('a pending command quarantines reassignment even after lease expiry (§14 step 4)', async () => {
    const harness = await makeSession();
    await harness.session.handle(helloFor(harness));
    const sent = harness.session.sendCommand({
      kind: 'command',
      capability,
      runId: newEntityId(),
      binding: binding(),
      fence: 1,
      argsDigest: sha256('q')
    });
    if (sent.status !== 'sent') throw new Error(sent.reason);
    expect(harness.session.reassignment({ leaseExpired: true })).toEqual({
      decision: 'quarantine',
      note: 'unresolved-journal'
    });
    // The receipt resolves it; reassignment may proceed cleanly.
    await harness.session.handle({
      type: 'receipt',
      receipt: {
        operationId: newEntityId(),
        execution: 'failed',
        effect: 'none',
        verification: 'not_checked',
        attachmentIds: []
      },
      key: {
        authorityDomain: sent.envelope.authorityDomain,
        nodeId: harness.nodeId,
        invocationId: sent.envelope.invocationId
      }
    });
    expect(harness.session.reassignment({ leaseExpired: true })).toEqual({
      decision: 'allow',
      note: 'clean'
    });
  });
});

describe('control-plane restart recovery (§14 step 5)', () => {
  /** Full node↔CP pipe in-process: both directions flow, no sockets. */
  async function pipe(input?: {
    startAt?: number;
    link?: NodeRemoteLink;
    credential?: Awaited<ReturnType<typeof pairedCredential>>;
  }) {
    const nowMs = { value: input?.startAt ?? 1_000 };
    const credential = input?.credential ?? (await pairedCredential());
    const { authority, claims, secret } = credential;
    const settlements = new MemoryControlPlaneSettlements();
    const unacknowledged: NodeEffectRecord[] = [];
    const executor = new CountingExecutor();
    const journal = new MemoryNodeJournal();
    const session = new NodeControlSession({
      authorityDomain: AUTHORITY_DOMAIN,
      authority,
      now: () => nowMs.value,
      settlements,
      onUnacknowledgedEffect: (effect) => {
        unacknowledged.push(effect);
      }
    });
    const link =
      input?.link ??
      new NodeRemoteLink({
        claims,
        secret,
        journal,
        executor,
        freshnessMs: 60_000,
        now: () => nowMs.value
      });
    const closes: Array<{ code: number; reason: string }> = [];
    const inflight: Promise<unknown>[] = [];
    const flush = async (): Promise<void> => {
      while (inflight.length > 0) await Promise.all(inflight.splice(0));
    };
    session.attach({
      send: (message) => {
        inflight.push(link.handle(message));
      },
      close: (code, reason) => {
        closes.push({ code, reason });
        session.detach();
      }
    });
    const nonce = randomBytes(16).toString('hex');
    return {
      session,
      link,
      settlements,
      unacknowledged,
      executor,
      nowMs,
      closes,
      claims,
      credential,
      async connect(): Promise<void> {
        await session.handle({
          type: 'hello',
          protocolVersion: 1,
          nodeId: claims.nodeId,
          nonce,
          proof: computeHelloProof(secret, { nodeId: claims.nodeId, nonce })
        });
        link.attach(
          {
            send: (message) => {
              inflight.push(session.handle(message));
            },
            close: () => {
              session.detach();
            }
          },
          nowMs.value
        );
        await flush();
      },
      async flush(): Promise<void> {
        await flush();
      }
    };
  }

  it('a restarted control plane re-ingests journal evidence it has no record of, then reports ready', async () => {
    const first = await pipe();
    await first.connect();
    const sent = first.session.sendCommand({
      kind: 'command',
      capability,
      runId: newEntityId(),
      binding: { resourceId: newEntityId(), activationId: newEntityId(), generation: 1 },
      fence: 1,
      argsDigest: sha256('restart')
    });
    if (sent.status !== 'sent') throw new Error(sent.reason);
    await first.flush();
    expect(first.executor.calls).toHaveLength(1);
    expect(first.settlements.settledInvocationIds().has(sent.envelope.invocationId)).toBe(true);

    // Control-plane restart: the process and its settlements are GONE; the
    // node reconnects with the SAME journal into a fresh session.
    first.session.detach();
    const replayed = await pipe({ link: first.link, credential: first.credential });
    await replayed.connect();
    expect(replayed.unacknowledged).toHaveLength(1);
    expect(replayed.unacknowledged[0]!.key.invocationId).toBe(sent.envelope.invocationId);
    expect(replayed.session.reconcileState()?.status).toBe('ready');
    // The journal evidence made the fresh control plane whole again.
    expect(replayed.session.reassignment({ leaseExpired: true })).toEqual({
      decision: 'allow',
      note: 'clean'
    });
    // And the settled operation did NOT re-execute on the node.
    expect(replayed.unacknowledged[0]!.execution).toBe('completed');
  });

  it('a journal report with unsettled operations drives the reconcile query before ready', async () => {
    const harness = await makeSession();
    await harness.session.handle(helloFor(harness));
    await harness.session.handle({
      type: 'journal-report',
      settled: [],
      unsettled: [
        { authorityDomain: AUTHORITY_DOMAIN, nodeId: harness.nodeId, invocationId: newEntityId() }
      ]
    });
    expect(harness.session.reconcileState()?.status).toBe('reconciling');
    expect(harness.collector.sent.some((m) => m.type === 'journal-query')).toBe(true);
    // §14 step 4: unresolved journal operations quarantine reassignment.
    expect(harness.session.reassignment({ leaseExpired: true })).toEqual({
      decision: 'quarantine',
      note: 'unresolved-journal'
    });
  });
});

describe('control-plane live revocation and mid-stream scope narrowing', () => {
  const binding = () => ({ resourceId: newEntityId(), activationId: newEntityId(), generation: 1 });

  it('refuses sendCommand, retryPending, and pushQualification after mid-stream revocation', async () => {
    const harness = await makeSession({ startAt: 1_000 });
    await harness.session.handle(helloFor(harness));
    const first = harness.session.sendCommand({
      kind: 'command',
      capability,
      runId: newEntityId(),
      binding: binding(),
      fence: 1,
      argsDigest: sha256('before-revoke'),
      deadlineMs: harness.nowMs.value + 10_000
    });
    expect(first.status).toBe('sent');

    harness.nowMs.value = 2_000;
    expect(
      await harness.authority.revoke({
        nodeId: harness.nodeId,
        reason: 'device_blocked',
        now: harness.nowMs.value
      })
    ).toBe(true);

    harness.collector.sent.length = 0;
    expect(
      harness.session.sendCommand({
        kind: 'command',
        capability,
        runId: newEntityId(),
        binding: binding(),
        fence: 2,
        argsDigest: sha256('after-revoke')
      })
    ).toEqual({ status: 'refused', reason: 'no_secret' });
    expect(harness.session.retryPending()).toBe(0);
    harness.session.pushQualification(harness.nowMs.value + 60_000);
    expect(harness.collector.sent).toHaveLength(0);
  });

  it('enforces mid-stream narrowScope on sendCommand, retryPending, and nodeClaims without reconnect', async () => {
    const harness = await makeSession({ startAt: 1_000 });
    await harness.session.handle(helloFor(harness));
    const initialClaims = harness.session.nodeClaims()!;

    // Stage a pending command before narrowing its provider away.
    const pendingBefore = harness.session.sendCommand({
      kind: 'command',
      capability,
      runId: newEntityId(),
      binding: binding(),
      fence: 1,
      argsDigest: sha256('pending-before-narrow'),
      deadlineMs: harness.nowMs.value + 10_000
    });
    expect(pendingBefore.status).toBe('sent');

    // Narrow providers from ['playwright'] to ['playwright-mcp'] on the live authority.
    const narrowed = await harness.authority.narrowScope({
      nodeId: initialClaims.nodeId,
      accountId: initialClaims.accountId,
      deviceId: initialClaims.deviceId,
      kinds: ['browser'],
      providers: ['playwright-mcp'],
      authorityDomain: AUTHORITY_DOMAIN
    });
    expect(narrowed?.providers).toEqual(['playwright-mcp']);
    expect(harness.session.nodeClaims()?.providers).toEqual(['playwright-mcp']);

    harness.collector.sent.length = 0;
    // Old provider is now refused out_of_scope and its pending command is not retried.
    expect(
      harness.session.sendCommand({
        kind: 'command',
        capability,
        runId: newEntityId(),
        binding: binding(),
        fence: 2,
        argsDigest: sha256('narrowed-out')
      })
    ).toEqual({ status: 'refused', reason: 'out_of_scope' });
    expect(harness.session.retryPending()).toBe(0);
    expect(harness.collector.sent).toHaveLength(0);

    // Narrowed-in provider still dispatches normally.
    const allowed = harness.session.sendCommand({
      kind: 'command',
      capability: { kind: 'browser', provider: 'playwright-mcp' },
      runId: newEntityId(),
      binding: binding(),
      fence: 3,
      argsDigest: sha256('narrowed-in')
    });
    expect(allowed.status).toBe('sent');

    // Narrowing authorityDomain away from this control plane refuses further sends and qualifications.
    await harness.authority.narrowScope({
      nodeId: initialClaims.nodeId,
      accountId: initialClaims.accountId,
      deviceId: initialClaims.deviceId,
      kinds: ['browser'],
      providers: ['playwright-mcp'],
      authorityDomain: 'other.domain'
    });
    harness.collector.sent.length = 0;
    expect(
      harness.session.sendCommand({
        kind: 'command',
        capability: { kind: 'browser', provider: 'playwright-mcp' },
        runId: newEntityId(),
        binding: binding(),
        fence: 4,
        argsDigest: sha256('domain-narrowed-out')
      })
    ).toEqual({ status: 'refused', reason: 'out_of_scope' });
    harness.session.pushQualification(harness.nowMs.value + 60_000);
    expect(harness.collector.sent).toHaveLength(0);
  });
});
