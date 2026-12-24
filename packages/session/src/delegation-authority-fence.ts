/**
 * EC-06b R09 generation guard — the delegation side of the EC-05c authority
 * handoff (A03's sync/handoff.ts). NO import of the handoff module: the input
 * type below is STRUCTURAL over the fields the fence reads, so A03's real
 * HandoffRecord[] assigns to it as-is and the composition wires the port as a
 * one-line projection (handoffStore.listByResource). A phase vocabulary change
 * in A03's surface breaks this file's compile on purpose — that is the
 * surface-freeze signal, not an adapter to write.
 *
 * What R09 fences: an execution authority (a node that runs delegated work
 * for a session) must stop acting the moment its authority provably ended.
 * The handoff chain encodes exactly that:
 *
 *  - a SEAL is permanent for its source (the source can never self-unseal;
 *    after sealing only forward completion exists — S19/S20). So "I sealed
 *    out" is a PERMANENT fence: this node can never again admit work for
 *    that session here — a durable rejection, not a transient failure;
 *  - ACTIVATION is the only event that grants authority (at the transfer's
 *    epoch, exactly once). An activation of this node at an epoch HIGHER
 *    than it believes means the belief is stale (restore-from-backup): the
 *    node must reconcile upward before executing — transient;
 *  - a sealed chain whose target is this node but has not activated means
 *    the authority is in transit: not this node's yet — transient;
 *  - abort-before-seal hands service back; pending (pre-seal) transfers
 *    change nothing. Original ownership is IMPLICIT (no record names the
 *    first owner): a node the facts never mention is treated as current —
 *    proving otherwise is identity work (A03's account-claim/governance),
 *    not the fence's remit. Documented boundary, not an oversight.
 *
 * Supersession (A→B→C) needs no separate rule here: supersedeInbound marks
 * chains INTO the later source, so a superseded record can only mislead a
 * node whose own later seal-out already fired rule 1 — order of the rules
 * absorbs it (sealed_out is checked first and dominates).
 */

/** Structural mirror of A03's HandoffPhase (sync/handoff.ts). The fence only
 *  needs the authority-relevant staging, but the vocabulary stays verbatim so
 *  a new A03 phase is a compile error here, never a silent 'pending'. */
export type DelegationHandoffPhase =
  | 'requested'
  | 'validated'
  | 'freezing'
  | 'snapshot-ready'
  | 'target-prepared'
  | 'source-sealed'
  | 'target-active'
  | 'completed'
  | 'aborted';

/** Structural mirror of A03's AuthorityRef. */
export interface DelegationAuthorityNodeRef {
  readonly nodeId: string;
  readonly epoch: number;
}

/** Structural mirror of the handoff-record fields the fence reads (A03's
 *  HandoffRecord minus everything the fence must not care about). A03's real
 *  records — extra fields and all — are assignable to this as-is. */
export interface DelegationHandoffFenceInput {
  readonly transferId: string;
  readonly source: DelegationAuthorityNodeRef;
  readonly target: DelegationAuthorityNodeRef;
  /** The epoch the TARGET owns after activation (not the source's epoch). */
  readonly epoch: number;
  readonly phase: DelegationHandoffPhase;
  readonly supersededBy: string | null;
}

/** What the executing node currently believes it owns. */
export interface DelegationAuthoritySelfRef {
  readonly nodeId: string;
  readonly epoch: number;
}

/** EC-05c G3: the record page a belief is evaluated over. A host with no
 *  local epoch authority (the cloud target) derives its belief from these
 *  SAME facts instead of storing one — no second authority exists. */
export interface DelegationAuthorityBeliefContext {
  readonly tenantId: string;
  readonly sessionRef: string;
  readonly records: readonly DelegationHandoffFenceInput[];
}

/** A static belief (hosts with a real local epoch), or a source resolved
 *  against the session's records (cloud targets, see storeDerivedSelf). */
export type DelegationAuthoritySelfSource =
  | DelegationAuthoritySelfRef
  | ((context: DelegationAuthorityBeliefContext) => DelegationAuthoritySelfRef);

export type DelegationAuthorityVerdict =
  | { verdict: 'current' }
  /** I sealed authority away — permanent (forward-only); never re-admit here. */
  | { verdict: 'sealed_out'; transferId: string }
  /** A sealed chain awaits MY activation — authority in transit, not mine yet. */
  | { verdict: 'not_yet_owner'; transferId: string }
  /** A LATER activation of me exists than I believe (restore case) —
   *  reconcile the belief upward before executing. */
  | { verdict: 'epoch_behind'; transferId: string; currentEpoch: number };

/** Transient fence outcomes share one error: the facade lets it propagate,
 *  the order STAYS 'received', and reconciliation (activation, belief
 *  repair, ledger recovery) re-drives it. Only 'unreadable' carries a cause. */
export class DelegationAuthorityFenceError extends Error {
  constructor(
    message: string,
    readonly kind: 'unreadable' | 'not_yet_owner' | 'epoch_behind',
    readonly currentEpoch?: number,
    readonly cause?: unknown
  ) {
    super(message);
    this.name = 'DelegationAuthorityFenceError';
  }
}

/**
 * The port the composition wires over A03's HandoffStore — one line:
 * `{ sessionHandoffRecords: (tenantId, sessionRef) =>
 *     handoffStore.listByResource(tenantId, 'session', sessionRef) }`.
 * Delegation orders are session-scoped, so the resource kind is fixed here.
 */
export interface DelegationAuthorityFencePort {
  /** Handoff records for ONE session resource. Implementations MUST throw on
   *  an unreadable store — returning [] is reserved for "no handoff ever
   *  touched this session" (an affirmative fact, not a failure). */
  sessionHandoffRecords(
    tenantId: string,
    sessionRef: string
  ): Promise<readonly DelegationHandoffFenceInput[]>;
}

const SEALED_PHASES: ReadonlySet<string> = new Set(['source-sealed', 'target-active', 'completed']);
const ACTIVE_PHASES: ReadonlySet<string> = new Set(['target-active', 'completed']);

import { canonicalSeq, isCanonicalInteger } from './delegation-canonical-integers.js';

/** Newest-first, epoch descending with a deterministic transferId tiebreak —
 *  the fence reports ONE transfer even if sibling chains left several. */
const newestFirst = (a: DelegationHandoffFenceInput, b: DelegationHandoffFenceInput): number =>
  b.epoch - a.epoch || (a.transferId < b.transferId ? -1 : 1);

/**
 * THE activation predicate (EC-05c G3): shared VERBATIM by the epoch_behind
 * rule below and by storeDerivedSelf(). One expression is the honesty
 * argument — a belief that excluded a record the verdict counts would
 * manufacture a phantom epoch_behind. Deliberately NO supersededBy filter:
 * the verdict does not apply one either (rule 2's comment).
 */
const activationsOf = (
  records: readonly DelegationHandoffFenceInput[],
  nodeId: string
): readonly DelegationHandoffFenceInput[] =>
  records.filter((record) => ACTIVE_PHASES.has(record.phase) && record.target.nodeId === nodeId);

/**
 * Pure evaluation of the generation guard. Rule order is normative:
 * sealed_out dominates (a seal is permanent even if the target never
 * activated and even for a chain later superseded out of me), then
 * epoch_behind (belief contradicted by a later activation of me), then the
 * proof-of-ownership (my activation at exactly my believed epoch), then
 * not_yet_owner (sealed chain inbound, activation pending). Everything else
 * — no facts, aborts only, pre-seal chains, chains that never mention me —
 * is 'current': implicit original authority stands until a seal ends it.
 */
export function evaluateAuthorityFence(
  records: readonly DelegationHandoffFenceInput[],
  self: DelegationAuthoritySelfRef
): DelegationAuthorityVerdict {
  const live = records.filter((record) => record.phase !== 'aborted');

  const sealedOut = live
    .filter((record) => SEALED_PHASES.has(record.phase) && record.source.nodeId === self.nodeId)
    .sort(newestFirst)[0];
  if (sealedOut) return { verdict: 'sealed_out', transferId: sealedOut.transferId };

  const activationsOfMe = activationsOf(live, self.nodeId);
  const ahead = activationsOfMe.filter((record) => record.epoch > self.epoch).sort(newestFirst)[0];
  if (ahead) {
    return { verdict: 'epoch_behind', transferId: ahead.transferId, currentEpoch: ahead.epoch };
  }
  // My activation at exactly my believed epoch is the proof of ownership. It
  // cannot be superseded without my own later seal-out, which rule 1 already
  // caught — no extra supersededBy filter needed here.
  if (activationsOfMe.some((record) => record.epoch === self.epoch)) {
    return { verdict: 'current' };
  }

  const inbound = live
    .filter(
      (record) =>
        record.phase === 'source-sealed' &&
        record.target.nodeId === self.nodeId &&
        record.supersededBy === null
    )
    .sort(newestFirst)[0];
  if (inbound) return { verdict: 'not_yet_owner', transferId: inbound.transferId };

  return { verdict: 'current' };
}

/**
 * Store-derived self belief for a host with NO local epoch authority (the
 * cloud delegation target, EC-05c G3). The belief IS what the same record
 * page proves: the highest epoch at which this node was activated for the
 * session, through the SAME predicate the verdict uses; 0 (implicit original
 * ownership) until any activation exists. Read-only over records already
 * fetched and already R22-checked — not a second authority, and it cannot
 * disagree with the verdict's own inputs. `nodeIdFor` has no default on
 * purpose: the wire obligation is explicit, never guessed.
 */
export function storeDerivedSelf(
  nodeIdFor: string | ((tenantId: string) => string)
): (context: DelegationAuthorityBeliefContext) => DelegationAuthoritySelfRef {
  return (context) => {
    const nodeId = typeof nodeIdFor === 'function' ? nodeIdFor(context.tenantId) : nodeIdFor;
    let epoch = 0;
    for (const record of activationsOf(context.records, nodeId)) {
      if (record.epoch > epoch) epoch = record.epoch;
    }
    return { nodeId, epoch };
  };
}

/**
 * Port call + verdict, with the absent-port ruling: a target that never
 * enrolled in handoff cannot have handed anything away — IT is the authority
 * by construction, so an unwired fence is affirmative 'current' (legal only
 * for standalone personal targets; a cloud node in a handoff topology MUST
 * wire the port). This differs from the budget seam's fail-closed absence on
 * purpose: there, the ORDER asserts a reservation exists somewhere; here,
 * authority is ambient and unwired means "no handoff system exists".
 * Transient verdicts throw DelegationAuthorityFenceError; an unreadable
 * store throws with kind 'unreadable' — never a guess, never [] on failure.
 */
export async function fenceSessionAuthority(
  fence: DelegationAuthorityFencePort | undefined,
  self: DelegationAuthoritySelfSource,
  tenantId: string,
  sessionRef: string
): Promise<DelegationAuthorityVerdict> {
  // R22: epoch comparisons are exact only inside the safe-integer range; a
  // non-canonical STATIC belief is a deterministic local configuration error,
  // checked BEFORE the store call exactly as before (zero drift on that
  // path). A derived belief cannot be checked until its records exist.
  if (typeof self !== 'function') canonicalSeq(self.epoch, 'selfAuthority.epoch');
  // An unwired fence is affirmative 'current' and never consults a source
  // (the cloud target's belief is only meaningful against a record page).
  if (!fence) return { verdict: 'current' };
  let records: readonly DelegationHandoffFenceInput[];
  try {
    records = await fence.sessionHandoffRecords(tenantId, sessionRef);
  } catch (error) {
    throw new DelegationAuthorityFenceError(
      'authority handoff store unreadable',
      'unreadable',
      undefined,
      error
    );
  }
  // R22, store side: a record whose generations cannot be compared losslessly
  // makes the store unreadable FOR THIS VERDICT — never a guessed 'current'.
  if (
    records.some(
      (record) =>
        !isCanonicalInteger(record.epoch) ||
        !isCanonicalInteger(record.source.epoch) ||
        !isCanonicalInteger(record.target.epoch)
    )
  ) {
    throw new DelegationAuthorityFenceError(
      'authority handoff records carry non-canonical epochs',
      'unreadable'
    );
  }
  // EC-05c G3: a source is resolved against the SAME records the verdict
  // reads (the R22 store guard above makes their epochs exact). Order is
  // normative: records -> record-side canonical check -> source -> canonical
  // check -> verdict, so a non-canonical RECORD is always 'unreadable' and
  // never becomes a guessed belief. The static path keeps its original order
  // (checked before the store call) and is checked again here only so both
  // paths meet at one resolution point; the repeat is idempotent.
  const resolved = typeof self === 'function' ? self({ tenantId, sessionRef, records }) : self;
  canonicalSeq(resolved.epoch, 'selfAuthority.epoch');
  const verdict = evaluateAuthorityFence(records, resolved);
  if (verdict.verdict === 'not_yet_owner') {
    throw new DelegationAuthorityFenceError(
      `authority in transit: transfer ${verdict.transferId} awaits this node's activation`,
      'not_yet_owner'
    );
  }
  if (verdict.verdict === 'epoch_behind') {
    throw new DelegationAuthorityFenceError(
      `authority belief is behind activation epoch ${verdict.currentEpoch}`,
      'epoch_behind',
      verdict.currentEpoch
    );
  }
  return verdict;
}
