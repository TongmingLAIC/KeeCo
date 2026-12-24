import { newEntityId } from '@keeco/ids';
import type {
  NodeCommandEnvelope,
  NodeCredentialClaims,
  NodeEffectRecord,
  NodeMessage,
  OperationKey
} from '@keeco/interaction-contracts';
import {
  nodeHelloMaterial,
  nodeMessageSchema,
  NODE_PROTOCOL_VERSION
} from '@keeco/interaction-contracts';
import { computeHelloOkProof, type PairingAuthority } from './handshake.js';
import { computeEnvelopeProof } from './remote.js';
import { readyGate, reassignmentDecision, reconcile, type ReconcileDecision } from './reconcile.js';

/**
 * Control-plane side of the remote node protocol — design §14 (WP10 steps
 * 1, 4, 5). One session per node connection: it enforces the hello
 * possession handshake before anything else flows, mints command envelopes
 * under the credential secret (scope-checked against the paired claims),
 * keeps sent commands pending until a receipt or journal report settles
 * them — retransmission ALWAYS reuses the same envelope, never a fresh
 * invocation id — and drives reconcile on every journal report: unknowns
 * are queried before the node counts as ready, and a lease expiry alone
 * never frees a resource while the journal still has unresolved
 * operations.
 *
 * Transport-neutral like NodeRemoteLink: the socket binding is wiring.
 */

export interface ControlPlaneTransport {
  send(message: NodeMessage): void;
  close(code: number, reason: string): void;
}

export interface ControlPlaneSettlements {
  /** Record that an invocation settled — receipt evidence or journal report. */
  markSettled(invocationId: string): void | Promise<void>;
  /** Invocations this control plane already holds — survives a restart. */
  settledInvocationIds(): ReadonlySet<string> | Promise<ReadonlySet<string>>;
}

/** In-session settlements: honest default, a restart re-reconciles from reports. */
export class MemoryControlPlaneSettlements implements ControlPlaneSettlements {
  private readonly settled = new Set<string>();
  markSettled(invocationId: string): void {
    this.settled.add(invocationId);
  }
  settledInvocationIds(): ReadonlySet<string> {
    return this.settled;
  }
}

export type ControlPlaneSendRefusal =
  'node_disconnected' | 'not_introduced' | 'out_of_scope' | 'no_secret';

export interface NodeControlSessionOptions {
  readonly authorityDomain: string;
  readonly authority: PairingAuthority;
  readonly now?: () => number;
  readonly newId?: () => string;
  /** Default command deadline (ms from now) when a caller does not give one. */
  readonly defaultDeadlineMs?: number;
  /** Durable settlement records; omit for session-local. */
  readonly settlements?: ControlPlaneSettlements;
  /**
   * Journal-reported effects this control plane had no record of — the
   * CP-restart recovery path: ingest them into the authoritative ledger
   * (they are evidence, not commands to replay).
   */
  readonly onUnacknowledgedEffect?: (effect: NodeEffectRecord) => void | Promise<void>;
  /** Every settled receipt, for the dispatch consumer. */
  readonly onReceipt?: (message: Extract<NodeMessage, { type: 'receipt' }>) => void;
}

export class NodeControlSession {
  private readonly options: Required<Pick<NodeControlSessionOptions, 'now' | 'newId'>> &
    NodeControlSessionOptions;
  private readonly pending = new Map<
    string,
    {
      envelope: NodeCommandEnvelope;
      capability: { kind: NodeCredentialClaims['kinds'][number]; provider: string };
    }
  >();
  private readonly settlements: ControlPlaneSettlements;
  private transport: ControlPlaneTransport | null = null;
  private claims: NodeCredentialClaims | null = null;
  private lastReconcile: ReconcileDecision | null = null;
  private introduced = false;
  private readonly queriedUnsettled = new Set<string>();

  constructor(options: NodeControlSessionOptions) {
    this.options = {
      now: () => Date.now(),
      newId: newEntityId,
      defaultDeadlineMs: 30_000,
      ...options
    };
    this.settlements = options.settlements ?? new MemoryControlPlaneSettlements();
  }

  /** The socket arrived; nothing flows until hello verifies. */
  attach(transport: ControlPlaneTransport): void {
    this.transport = transport;
    this.introduced = false;
  }

  state(): 'awaiting-hello' | 'ready' | 'detached' {
    if (this.transport === null) return 'detached';
    return this.introduced ? 'ready' : 'awaiting-hello';
  }

  /** Paired claims once hello verified; null before. Reflects live scope narrowing. */
  nodeClaims(): NodeCredentialClaims | null {
    if (this.claims === null) return null;
    const overview = this.options.authority.nodeOverview(this.claims.nodeId);
    if (overview !== null) this.claims = overview.claims;
    return this.claims;
  }

  /** One inbound wire message from the node socket. */
  async handle(raw: unknown): Promise<void> {
    if (this.transport === null) return;
    const message = nodeMessageSchema.safeParse(raw);
    if (!message.success) {
      this.transport.close(1002, 'undecodable node message');
      return;
    }
    const parsed = message.data;
    if (!this.introduced) {
      if (parsed.type !== 'hello') {
        // §14: the connection is unauthenticated until the possession proof.
        this.transport.close(1002, 'hello required before any other message');
        return;
      }
      await this.introduce(parsed);
      return;
    }
    if (parsed.type === 'hello') {
      this.transport.close(1002, 'already introduced');
      return;
    }
    if (parsed.type === 'receipt') {
      if (
        parsed.key.nodeId !== this.claims?.nodeId ||
        parsed.key.authorityDomain !== this.options.authorityDomain
      ) {
        this.transport.close(1008, 'receipt identity mismatch');
        return;
      }
      this.pending.delete(parsed.key.invocationId);
      await this.settlements.markSettled(parsed.key.invocationId);
      this.options.onReceipt?.(parsed);
      return;
    }
    if (parsed.type === 'journal-report') {
      await this.absorbReport(parsed.settled, parsed.unsettled);
      return;
    }
    // envelope/journal-query toward the control plane, or a qualification
    // sent by the node, make no sense in this socket direction.
    this.transport.close(1002, 'unexpected message direction');
  }

  /**
   * Mint and send one command envelope. The invocation id is minted HERE,
   * once; retransmission reuses the exact envelope (§14: a dropped link
   * never justifies a second execution). A caller that stages broker args
   * under its own id BEFORE dispatching may pass that id in — the envelope
   * then carries it so the node's args fetch and the staged payload key
   * match; otherwise a fresh id is minted as before.
   */
  sendCommand(input: {
    kind: 'command' | 'cancel';
    /** Scope check target: the resource's kind/provider must sit inside the paired claims. */
    capability: { kind: NodeCredentialClaims['kinds'][number]; provider: string };
    runId: string;
    sessionId?: string;
    binding: NodeCommandEnvelope['binding'];
    fence: number;
    argsDigest: string;
    deadlineMs?: number;
    /** Pre-minted invocation id (broker-args callers); must be a fresh entity id. */
    invocationId?: string;
  }):
    | { status: 'sent'; envelope: NodeCommandEnvelope }
    | { status: 'refused'; reason: ControlPlaneSendRefusal } {
    if (this.transport === null) return { status: 'refused', reason: 'node_disconnected' };
    if (!this.introduced || this.claims === null)
      return { status: 'refused', reason: 'not_introduced' };
    const now = this.options.now();
    const claims = this.liveActiveClaims(now);
    if (claims === null) return { status: 'refused', reason: 'no_secret' };
    if (
      claims.authorityDomain !== this.options.authorityDomain ||
      !claims.kinds.includes(input.capability.kind) ||
      !claims.providers.includes(input.capability.provider)
    )
      return { status: 'refused', reason: 'out_of_scope' };
    const secret = this.options.authority.credentialSecret(claims.nodeId, now);
    if (secret === null) return { status: 'refused', reason: 'no_secret' };
    const base: Omit<NodeCommandEnvelope, 'proof'> = {
      protocolVersion: NODE_PROTOCOL_VERSION,
      kind: input.kind,
      authorityDomain: this.options.authorityDomain,
      runId: input.runId,
      invocationId: input.invocationId ?? this.options.newId(),
      ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
      binding: input.binding,
      fence: input.fence,
      deadlineMs: input.deadlineMs ?? now + (this.options.defaultDeadlineMs ?? 30_000),
      argsDigest: input.argsDigest
    };
    const envelope: NodeCommandEnvelope = {
      ...base,
      proof: computeEnvelopeProof(secret, base)
    };
    // Only commands pend on receipts; a cancel is confirmed through the
    // journal (tombstone + report), not a receipt of its own.
    if (input.kind === 'command')
      this.pending.set(envelope.invocationId, { envelope, capability: input.capability });
    this.transport.send({ type: 'envelope', envelope });
    return { status: 'sent', envelope };
  }

  /**
   * Retransmit every still-live pending command — same envelopes, same ids.
   * Expired deadlines are NOT resent: the node would refuse them anyway;
   * they surface via expiredInvocations for the caller to fail honestly.
   */
  retryPending(): number {
    if (this.transport === null || !this.introduced) return 0;
    const now = this.options.now();
    const claims = this.liveActiveClaims(now);
    if (claims === null || claims.authorityDomain !== this.options.authorityDomain) return 0;
    if (this.options.authority.credentialSecret(claims.nodeId, now) === null) return 0;
    let sent = 0;
    for (const { envelope, capability } of this.pending.values()) {
      if (envelope.deadlineMs <= now) continue;
      if (
        !claims.kinds.includes(capability.kind) ||
        !claims.providers.includes(capability.provider)
      )
        continue;
      this.transport.send({ type: 'envelope', envelope });
      sent += 1;
    }
    return sent;
  }

  /** Pending commands whose deadline has passed — dead, never executed node-side. */
  expiredInvocations(): string[] {
    const now = this.options.now();
    return [...this.pending.entries()]
      .filter(([, { envelope }]) => envelope.deadlineMs <= now)
      .map(([invocationId]) => invocationId);
  }

  /** Short-term qualification push (lease freshness, §14 step 4). */
  pushQualification(expiresMs: number): void {
    if (this.transport === null || !this.introduced) return;
    const now = this.options.now();
    const claims = this.liveActiveClaims(now);
    if (claims === null || claims.authorityDomain !== this.options.authorityDomain) return;
    if (this.options.authority.credentialSecret(claims.nodeId, now) === null) return;
    this.transport.send({ type: 'qualification', nodeId: claims.nodeId, expiresMs });
  }

  /** Latest reconcile view over the node's most recent journal report. */
  reconcileState(): ReconcileDecision | null {
    return this.lastReconcile;
  }

  /**
   * §14 step 4: lease expiry alone never reassigns a resource while the
   * node journal still has unresolved operations (unsettled or pending).
   */
  reassignment(input: { leaseExpired: boolean }): ReturnType<typeof reassignmentDecision> {
    const unresolved = (this.lastReconcile?.mustQuery.length ?? 0) + this.pending.size;
    return reassignmentDecision({
      leaseExpired: input.leaseExpired,
      unresolvedOperations: unresolved
    });
  }

  allocationReady(): boolean {
    const state = this.lastReconcile;
    return readyGate({
      readable: state !== null && state.status !== 'blocked',
      reconciled: state?.status === 'ready',
      unknownEffects: state?.unknownEffects.length ?? 0
    }).ready;
  }

  /** Socket gone: the session stays queryable (reassignment evidence), sends refuse. */
  detach(): void {
    this.transport = null;
  }

  private liveActiveClaims(now: number): NodeCredentialClaims | null {
    if (this.claims === null) return null;
    const overview = this.options.authority.nodeOverview(this.claims.nodeId);
    if (overview === null) return null;
    if (overview.revokedAt !== null && overview.revokedAt <= now) return null;
    this.claims = overview.claims;
    return overview.claims;
  }

  private async introduce(hello: Extract<NodeMessage, { type: 'hello' }>): Promise<void> {
    const now = this.options.now();
    const verified = this.options.authority.verifyPossession({
      nodeId: hello.nodeId,
      nonce: nodeHelloMaterial({
        protocolVersion: hello.protocolVersion,
        nodeId: hello.nodeId,
        nonce: hello.nonce
      }),
      proof: hello.proof,
      now
    });
    if (verified.status !== 'verified') {
      this.transport?.close(4003, 'credential ' + verified.reason);
      return;
    }
    const secret = this.options.authority.credentialSecret(hello.nodeId, now);
    if (secret === null) {
      this.transport?.close(4003, 'credential secret unavailable');
      return;
    }
    this.claims = verified.claims;
    this.introduced = true;
    this.transport?.send({
      type: 'hello-ok',
      protocolVersion: NODE_PROTOCOL_VERSION,
      nodeId: hello.nodeId,
      nonce: hello.nonce,
      authorityDomain: this.options.authorityDomain,
      proof: computeHelloOkProof(secret, { nodeId: hello.nodeId, nonce: hello.nonce })
    });
  }

  private async absorbReport(
    settled: readonly NodeEffectRecord[],
    unsettled: readonly OperationKey[]
  ): Promise<void> {
    for (const key of unsettled) {
      if (
        key.nodeId !== this.claims?.nodeId ||
        key.authorityDomain !== this.options.authorityDomain
      )
        throw new Error('Unsettled journal identity mismatch');
    }
    // Effects the node settled that this control plane has no record of are
    // CP-restart (or ACK-loss) recovery: hand them to the ledger, then mark.
    for (const effect of settled) {
      if (
        effect.key.nodeId !== this.claims?.nodeId ||
        effect.key.authorityDomain !== this.options.authorityDomain
      )
        throw new Error('Journal report identity mismatch');
      await this.options.onUnacknowledgedEffect?.(effect);
      await this.settlements.markSettled(effect.key.invocationId);
      this.pending.delete(effect.key.invocationId);
    }
    const held = await this.settlements.settledInvocationIds();
    const decision = reconcile({
      journal: { readable: true, settled, unsettled },
      controlPlaneSettled: held
    });
    this.lastReconcile = decision;
    // §14 step 5: query the node's unknowns before it counts as ready. The
    // answer arrives as the next journal report; unresolved operations stay
    // visible in reconcileState and quarantine reassignment.
    const queries = decision.mustQuery
      .filter((key) => !this.queriedUnsettled.has(key.invocationId))
      .slice(0, 256);
    if (queries.length > 0) {
      for (const key of queries) this.queriedUnsettled.add(key.invocationId);
      this.transport?.send({ type: 'journal-query', keys: queries });
    }
  }
}
