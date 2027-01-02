import type {
  NodeCommandEnvelope,
  NodeCredentialClaims,
  NodeMessage
} from '@keeco/interaction-contracts';
import type { ControlPlaneSendRefusal, NodeControlSession } from './control-plane.js';

/**
 * The dispatch consumer — the promise-oriented face over
 * NodeControlSession.sendCommand: mint-and-send is fire-and-forget on the
 * session, receipts surface asynchronously through onReceipt. This executor
 * closes that loop for control-plane callers:
 *
 *   execute() → sendCommand (one envelope, minted once) → await THAT
 *   invocation's receipt → resolve {dispatched, receipt} | refuse.
 *
 * Discipline carried over from the session: a dropped link never justifies a
 * second execution — a detach does NOT fail the promise (the pending envelope
 * survives for reconnect retransmission and the receipt can still arrive via
 * journal-report reconciliation); the DEADLINE is the only refusal clock
 * node-side too (expiredInvocations). Within the deadline the caller waits;
 * past it, the executor refuses `deadline_expired` and the caller owns the
 * effect-unknown window, exactly like the ledger does.
 *
 * Remote PROVIDERS are WP08/WP11 — nothing in this file speaks provider; it
 * moves verified envelopes and receipts, which is all WP10 promises.
 */

/** What the composition must provide: live sessions by node id. */
export interface NodeSessionLookup {
  sessionFor(nodeId: string): NodeControlSession | null;
}

export interface NodeDispatchInput {
  nodeId: string;
  requireReconciled?: boolean;
  kind: 'command' | 'cancel';
  /** Scope check target: the resource's kind/provider must sit inside the paired claims. */
  capability: { kind: NodeCredentialClaims['kinds'][number]; provider: string };
  runId: string;
  sessionId?: string;
  binding: NodeCommandEnvelope['binding'];
  fence: number;
  argsDigest: string;
  deadlineMs?: number;
  /** Pre-minted invocation id (broker-args callers stage under it pre-send). */
  invocationId?: string;
}

export type NodeDispatchRefusal =
  ControlPlaneSendRefusal | 'deadline_expired' | 'reconcile_pending';

export type NodeDispatchOutcome =
  | {
      status: 'dispatched';
      envelope: NodeCommandEnvelope;
      receipt: Extract<NodeMessage, { type: 'receipt' }>;
    }
  /** Cancels never pend on a receipt — their confirmation is the journal. */
  | { status: 'sent'; envelope: NodeCommandEnvelope }
  | { status: 'refused'; reason: NodeDispatchRefusal };

interface Waiter {
  readonly invocationId: string;
  readonly nodeId: string;
  readonly envelope: NodeCommandEnvelope;
  timer: ReturnType<typeof setTimeout> | null;
  resolve(outcome: NodeDispatchOutcome): void;
}

export class NodeDispatchExecutor {
  private registry: NodeSessionLookup | null = null;
  private readonly waiters = new Map<string, Waiter>();

  /** Bind the live-session registry (the WS route returns one). */
  bindRegistry(registry: NodeSessionLookup): void {
    this.registry = registry;
  }

  /**
   * onReceipt fan-in — the composition installs this as every session's
   * onReceipt option; receipts route to the waiting executor call only when
   * invocationId, nodeId, and authorityDomain all match the dispatched target.
   */
  acceptReceipt(message: Extract<NodeMessage, { type: 'receipt' }>): void {
    const waiter = this.waiters.get(message.key.invocationId);
    if (waiter === undefined) return;
    if (
      message.key.nodeId !== waiter.nodeId ||
      message.key.authorityDomain !== waiter.envelope.authorityDomain
    ) {
      return;
    }
    if (waiter.timer !== null) clearTimeout(waiter.timer);
    this.waiters.delete(waiter.invocationId);
    waiter.resolve({ status: 'dispatched', envelope: waiter.envelope, receipt: message });
  }

  /** Waiters still inside their deadline (diagnostics/monitoring face). */
  pendingCount(): number {
    return this.waiters.size;
  }

  /** The pended envelope of a live waiter (diagnostics; null when none). */
  envelopeOf(invocationId: string): NodeCommandEnvelope | null {
    return this.waiters.get(invocationId)?.envelope ?? null;
  }

  execute(input: NodeDispatchInput): Promise<NodeDispatchOutcome> {
    const session = this.registry?.sessionFor(input.nodeId);
    if (session === null || session === undefined)
      return Promise.resolve({ status: 'refused', reason: 'node_disconnected' });
    if (input.requireReconciled && !session.allocationReady())
      return Promise.resolve({ status: 'refused', reason: 'reconcile_pending' });
    const sent = session.sendCommand({
      kind: input.kind,
      capability: input.capability,
      runId: input.runId,
      ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
      binding: input.binding,
      fence: input.fence,
      argsDigest: input.argsDigest,
      ...(input.deadlineMs !== undefined ? { deadlineMs: input.deadlineMs } : {}),
      ...(input.invocationId !== undefined ? { invocationId: input.invocationId } : {})
    });
    if (sent.status === 'refused')
      return Promise.resolve({ status: 'refused', reason: sent.reason });
    if (input.kind === 'cancel')
      return Promise.resolve({ status: 'sent', envelope: sent.envelope });
    return new Promise<NodeDispatchOutcome>((resolve) => {
      const waiter: Waiter = {
        invocationId: sent.envelope.invocationId,
        nodeId: input.nodeId,
        envelope: sent.envelope,
        timer: null,
        resolve
      };
      waiter.timer = setTimeout(
        () => {
          this.waiters.delete(waiter.invocationId);
          resolve({ status: 'refused', reason: 'deadline_expired' });
        },
        Math.max(0, sent.envelope.deadlineMs - Date.now())
      );
      this.waiters.set(waiter.invocationId, waiter);
    });
  }
}
