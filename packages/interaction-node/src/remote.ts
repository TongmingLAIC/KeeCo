import { newEntityId } from '@keeco/ids';
import type {
  ActionReceipt,
  NodeCommandEnvelope,
  NodeCredentialClaims,
  NodeMessage,
  NodeEffectRecord
} from '@keeco/interaction-contracts';
import { nodeMessageSchema, NODE_PROTOCOL_VERSION } from '@keeco/interaction-contracts';
import { computeDelegationProof, hexProofsEqual } from './handshake.js';
import type { NodeJournal } from './journal.js';

/**
 * Node-side remote link — design §14 (WP10 steps 1, 3, 4).
 *
 * Transport-neutral: the WSS client, frame codec and reconnect policy are
 * wiring; this class is the discipline that survives them. Every inbound
 * command passes the full §14 check (protocol, authority domain, deadline
 * fail-closed, per-resource fence high-water, delegation proof) before the
 * journal's dedupe decides retransmit-vs-execute. Nothing here ever mints a
 * new invocation id for a retry: unsettled operations surface through
 * reconcile, settled ones retransmit their stored receipt unchanged.
 */

export interface NodeLinkTransport {
  send(message: NodeMessage): void;
  close(): void;
}

/** What the node does with a verified, journal-admitted operation. */
export interface NodeExecutor {
  execute(input: {
    envelope: NodeCommandEnvelope;
    operationId: string;
  }): Promise<Pick<NodeEffectRecord, 'execution' | 'effect' | 'business'>>;
}

export type EnvelopeRefusal =
  | { kind: 'protocol'; detail: string }
  | { kind: 'authority_domain' }
  | { kind: 'deadline' }
  | { kind: 'fence'; detail: string }
  | { kind: 'proof' }
  | { kind: 'freshness' }
  | { kind: 'digest_conflict' }
  | { kind: 'cancelled' }
  | { kind: 'journal_unreadable' }
  | { kind: 'unknown_message' };

export interface NodeRemoteLinkOptions {
  readonly claims: NodeCredentialClaims;
  readonly secret: string;
  readonly journal: NodeJournal;
  readonly executor: NodeExecutor;
  readonly freshnessMs: number;
  readonly now?: () => number;
  readonly newId?: () => string;
}

/**
 * Canonical proof material — every field except the proof itself, in order.
 * Accepts the envelope with or without its proof: the proof field is never
 * part of the material it authenticates.
 */
export function envelopeProofMaterial(envelope: Omit<NodeCommandEnvelope, 'proof'>): string {
  const { proof: _proof, ...rest } = envelope as NodeCommandEnvelope;
  return JSON.stringify(rest);
}

export function computeEnvelopeProof(
  secret: string,
  envelope: Omit<NodeCommandEnvelope, 'proof'>
): string {
  return computeDelegationProof(secret, envelopeProofMaterial(envelope));
}

export class NodeRemoteLink {
  private readonly options: Required<Pick<NodeRemoteLinkOptions, 'now' | 'newId'>> &
    NodeRemoteLinkOptions;
  private readonly fenceHighWater = new Map<string, number>();
  private transport: NodeLinkTransport | null = null;
  private lastQualificationMs: number | null = null;

  constructor(options: NodeRemoteLinkOptions) {
    this.options = { now: () => Date.now(), newId: newEntityId, ...options };
  }

  /** Attach the (already authenticated) channel; grants the initial freshness window and reports journal state. */
  attach(transport: NodeLinkTransport, nowMs?: number): void {
    this.transport = transport;
    if (nowMs !== undefined) this.lastQualificationMs = nowMs + this.options.freshnessMs;
    this.send({
      type: 'journal-report',
      settled: this.options.journal.settledEffects(),
      unsettled: this.options.journal.unsettledKeys()
    });
  }

  /** Control-plane freshness push (§14 short-term qualification). */
  handleQualification(expiresMs: number): void {
    this.lastQualificationMs = expiresMs;
  }

  /** §14: settled receipts retransmit with the same ids on reconnect. */
  resendSettled(): void {
    for (const settled of this.options.journal.settledEffects())
      this.send({
        type: 'receipt',
        receipt: receiptFromEffect(settled),
        key: settled.key
      });
  }

  /**
   * Freshness watchdog input: whether the link may still admit NEW commands.
   * Fail closed on no-qualification-yet, expired qualification or detached
   * transport — a disconnect is treated exactly like lost freshness.
   */
  admitsNewCommands(): boolean {
    if (this.transport === null) return false;
    if (this.lastQualificationMs === null) return false;
    return this.options.now() <= this.lastQualificationMs;
  }

  /** One inbound wire message. Returns the refusal for audit; receipts go out via the transport. */
  async handle(
    raw: unknown
  ): Promise<{ handled: true } | { handled: false; refusal: EnvelopeRefusal }> {
    const message = nodeMessageSchema.safeParse(raw);
    if (!message.success) return { handled: false, refusal: { kind: 'unknown_message' } };
    const parsed = message.data;
    if (parsed.type === 'qualification') {
      this.handleQualification(parsed.expiresMs);
      return { handled: true };
    }
    if (parsed.type === 'journal-query') {
      this.send({
        type: 'journal-report',
        settled: this.options.journal
          .settledEffects()
          .filter((entry) =>
            parsed.keys.some(
              (key) =>
                key.authorityDomain === entry.key.authorityDomain &&
                key.invocationId === entry.key.invocationId
            )
          ),
        unsettled: this.options.journal.unsettledKeys()
      });
      return { handled: true };
    }
    if (parsed.type !== 'envelope') return { handled: false, refusal: { kind: 'unknown_message' } };
    const envelope = parsed.envelope;

    if (envelope.protocolVersion !== NODE_PROTOCOL_VERSION)
      return {
        handled: false,
        refusal: { kind: 'protocol', detail: `v${envelope.protocolVersion}` }
      };
    if (envelope.authorityDomain !== this.options.claims.authorityDomain)
      return { handled: false, refusal: { kind: 'authority_domain' } };
    const now = this.options.now();
    if (!Number.isFinite(now) || envelope.deadlineMs <= now)
      return { handled: false, refusal: { kind: 'deadline' } };
    if (!hexProofsEqual(computeEnvelopeProof(this.options.secret, envelope), envelope.proof))
      return { handled: false, refusal: { kind: 'proof' } };
    if (!this.admitsNewCommands()) return { handled: false, refusal: { kind: 'freshness' } };
    const high = this.fenceHighWater.get(envelope.binding.resourceId) ?? 0;
    if (envelope.fence < high)
      return { handled: false, refusal: { kind: 'fence', detail: `${envelope.fence}<${high}` } };
    this.fenceHighWater.set(envelope.binding.resourceId, envelope.fence);

    const key = {
      authorityDomain: envelope.authorityDomain,
      nodeId: this.options.claims.nodeId,
      invocationId: envelope.invocationId
    };
    const read = this.options.journal.read(key);
    if (!read.readable) return { handled: false, refusal: { kind: 'journal_unreadable' } };

    if (envelope.kind === 'cancel') {
      this.options.journal.append({
        type: 'cancel',
        key,
        reason: 'control-plane',
        cancelledMs: this.options.now()
      });
      if (read.lookup.effect)
        this.send({ type: 'receipt', receipt: receiptFromEffect(read.lookup.effect), key });
      return { handled: true };
    }

    if (read.lookup.cancelled) return { handled: false, refusal: { kind: 'cancelled' } };
    if (read.lookup.argsDigest !== undefined && read.lookup.argsDigest !== envelope.argsDigest)
      return { handled: false, refusal: { kind: 'digest_conflict' } };
    if (read.lookup.effect) {
      // Duplicate command: retransmit the stored receipt — never re-execute.
      this.send({ type: 'receipt', receipt: receiptFromEffect(read.lookup.effect), key });
      return { handled: true };
    }
    if (read.lookup.accepted) {
      // Crash window: accepted but never settled — the effect is
      // unknown, so no re-execution. Surface `unknown` under the SAME
      // operation id and leave settlement to reconcile.
      this.send({
        type: 'receipt',
        receipt: {
          operationId: read.lookup.operationId ?? this.options.newId(),
          execution: 'unknown',
          effect: 'possible',
          verification: 'not_checked',
          attachmentIds: []
        },
        key
      });
      return { handled: true };
    }

    const operationId = this.options.newId();
    this.options.journal.append({
      type: 'accept',
      operationId,
      key,
      argsDigest: envelope.argsDigest,
      acceptedMs: this.options.now()
    });
    const executed = await this.options.executor.execute({ envelope, operationId });
    const effect = {
      operationId,
      key,
      argsDigest: envelope.argsDigest,
      execution: executed.execution,
      effect: executed.effect,
      ...(executed.business ? { business: executed.business } : {})
    };
    this.options.journal.append({ type: 'effect', ...effect });
    this.send({ type: 'receipt', receipt: receiptFromEffect(effect), key });
    return { handled: true };
  }

  /** Simulated crash/unmount: transport gone, freshness meaningless, journal persists. */
  detach(): void {
    this.transport = null;
    this.lastQualificationMs = null;
  }

  private send(message: NodeMessage): void {
    this.transport?.send(message);
  }
}

function receiptFromEffect(effect: {
  operationId: string;
  execution: ActionReceipt['execution'];
  effect: ActionReceipt['effect'];
}): ActionReceipt {
  return {
    operationId: effect.operationId,
    execution: effect.execution,
    effect: effect.effect,
    verification: 'not_checked',
    attachmentIds: []
  };
}
