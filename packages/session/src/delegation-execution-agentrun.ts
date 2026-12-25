/**
 * Personal-local binding of RemoteDelegationExecutionPort — the "submitRun
 * 之上" seam's REAL implementation for an A2 target (06a): AgentRunService
 * over SqliteRunStore, both from @keeco/agent-runtime (my T08/T09 slice).
 *
 * The mapping discipline (everything the facade promises must survive this
 * binding — no semantic invented here):
 *
 *  - R01 same key ⇒ same run: the order key IS the RunSubmit idempotency key.
 *    AgentRunService.digest covers prompt/tools/budget/principal, so the
 *    same order replays `duplicate` (⇒ submitted, same runId) while a
 *    divergent payload under the same key replays `conflict` (⇒ refused
 *    order_conflict — R07 at the execution boundary; the inbox's own digest
 *    guard normally catches divergence first, this is the second wall).
 *  - Hard deadline: mapped to the run budget's runDeadlineMs (≥ the schema
 *    minimum of 1s — the facade has already rejected past-deadline orders
 *    before submit, so the clamp only guards schema validity, never admits
 *    a late order).
 *  - Budget: budgetReference is never converted into a reservation here.
 *    With a `budget` ledger wired, a referenced order is verified against
 *    it before submit; without one (personal-local has no cross-service
 *    ledger) the binding never refuses budget_unprepared.
 *  - Materials (05a): the order carries the inline envelope from the
 *    durable inbox row. This binding does NOT fold it into the RunSubmit
 *    prompt — run-context assembly belongs to the composition's model
 *    context (and EC-06b renewal/takeover reads the envelope via
 *    inbox.getOrder). The envelope's integrity already rode the order
 *    digest; leaving the prompt unchanged keeps the run's idempotency
 *    digest independent of envelope encoding.
 *  - Authority: every SubmissionRefusal the local admission can raise
 *    (model/route/binding/credential/account/capability facts) maps to
 *    authority_ceiling — "this target will not execute this order under its
 *    current authority facts"; the granular code stays diagnosable through
 *    the service's observation channel. missing_service (composition not
 *    ready) is an admission that cannot answer ⇒ unavailable.
 *  - Cancel: store.cancelRun drives the ledger's own cancellation
 *    convergence; version-conflict retries a bounded number of times
 *    because a lost optimistic write is not a cancelled-or-terminal fact.
 *  - loadResult: the run's `output` — parsed JSON when it parses, the raw
 *    text otherwise (model output may be plain prose). Only a succeeded run
 *    answers; the retention window itself is enforced by the facade.
 *  - R08 budget extension (十四轮): exposed ONLY when the store implements
 *    RunStore.extendRunBudget (absent = the 06b ruling stands — this
 *    binding then simply has no extendBudget for the facade to call). The
 *    derivation repeats submit's anchor discipline: max(1000, the row's
 *    effective deadline − durable receivedAt), never now(), so re-asserts
 *    are stable and idempotent. run-missing/terminal are affirmative
 *    run_terminal facts; a lost version race retries boundedly like cancel
 *    and then reports unavailable for the next pass to re-assert.
 */
import type { RunSubmit } from '@keeco/contracts';
import type {
  AgentRunService,
  ExecutionPrincipal,
  RunRecord,
  RunStore
} from '@keeco/agent-runtime';
import type { RemoteDelegationExecutionPort } from './delegation-remote.js';
import { correlationDigest } from './delegation-remote.js';
import {
  verifyDelegationBudget,
  type DelegationBudgetLedgerPort
} from './delegation-budget-ledger.js';

/** SubmissionRefusal families that mean "cannot answer right now". */
const UNAVAILABLE_REFUSALS: ReadonlySet<string> = new Set(['missing_service']);

/**
 * EC-06b subject source (cloud/PG target). The run principal for one inbound
 * order must be the TARGET's own authenticated fact — a paired device
 * credential's owner, or the host session — never something derived from the
 * wire: the order carries no identity (only a tenant), so a composition that
 * cannot prove one answers `null`.
 *
 * The two negative answers are different facts and never collapse:
 *  - `null`: no provable subject EXISTS for this order → the facade durably
 *    refuses it (`authority_ceiling`); executing under another identity
 *    would forge the run's provenance.
 *  - throw: the subject authority cannot ANSWER right now → `unavailable`;
 *    the order stays `received` and recovery re-drives.
 */
export type DelegationExecutionPrincipalSource = (order: {
  readonly orderKey: string;
  readonly tenantId: string;
  readonly sessionRef: string;
  readonly delegationRef: string;
  readonly authorityCeiling: unknown;
}) => Promise<ExecutionPrincipal | null>;

export interface AgentRunDelegationExecutionOptions {
  /** The target's run service (personal-local: composed over SqliteRunStore). */
  readonly service: Pick<AgentRunService, 'submit'>;
  /** extendRunBudget is optional here exactly as on RunStore: a store
   *  without it composes fine, it just cannot offer R08 extension. */
  readonly store: Pick<RunStore, 'getRun' | 'cancelRun' | 'extendRunBudget'>;
  readonly now?: () => Date;
  /**
   * Fire-and-forget wake after a run lands in the ledger (created OR
   * duplicate — a duplicate replay after a crash must re-kick too, since the
   * original submit's kick may have been lost with the process). The
   * personal-local composition wires this to its execution pump's kick(): a
   * delegated admit submits the run, and the pump's claim pass turns the
   * durable model-call intents into dispatches. Never awaited, never throws
   * into the admit path.
   */
  readonly onSubmitted?: (runId: string) => void;
  /**
   * EC-06b cloud subject source. ABSENT = the personal binding's behaviour
   * unchanged: submit carries no principal and the host-scoped run service
   * (principalScope=false) keeps its configured scope. PRESENT ⇒ every order
   * executes under the resolved principal (the run's tenant/workspace and
   * idempotency identity come from it), and an unprovable subject is a
   * durable refusal, never a host-default run.
   */
  readonly principalFor?: DelegationExecutionPrincipalSource;
  /**
   * The quota ledger the initiator reserved against. A multi-tenant target
   * must wire it: an order naming a reservation the target cannot verify
   * would otherwise run unfunded.
   */
  readonly budget?: DelegationBudgetLedgerPort;
  /** Bounded retries when cancelRun loses an optimistic-version race. */
  /** Trusted composition prepares admitted context and budgets, never wire-supplied RunSubmit. */
  readonly prepare?: (
    order: Parameters<RemoteDelegationExecutionPort['submit']>[0],
    input: RunSubmit
  ) => Promise<
    | (RunSubmit & {
        materialParts?: readonly import('@keeco/agent-protocol').ModelContentPart[];
        materialProvenance?: import('@keeco/agent-protocol').MaterialInputProvenance;
      })
    | null
  >;
  readonly cancelRetries?: number;
  /** Bounded retries when extendRunBudget loses an optimistic-version race. */
  readonly extendRetries?: number;
}

export function createAgentRunDelegationExecution(
  options: AgentRunDelegationExecutionOptions
): RemoteDelegationExecutionPort {
  const now = options.now ?? (() => new Date());
  const cancelRetries = Math.max(0, options.cancelRetries ?? 3);
  const extendRetries = Math.max(0, options.extendRetries ?? 3);

  const port: RemoteDelegationExecutionPort = {
    async submit(order) {
      if (options.budget && order.budgetReference !== null) {
        let verification: 'funded' | 'unprepared';
        try {
          verification = await verifyDelegationBudget(
            options.budget,
            order.tenantId,
            order.budgetReference
          );
        } catch {
          // Unknown is transient: the order stays `received` for recovery.
          return { outcome: 'unavailable' };
        }
        if (verification === 'unprepared')
          return { outcome: 'refused', reason: 'budget_unprepared' };
      }
      // EC-06b: a cloud target executes tenant work under a PROVEN subject,
      // never the host's default scope. Resolved before any ledger write so
      // an unprovable order leaves no row.
      let principal: ExecutionPrincipal | null = null;
      if (options.principalFor) {
        try {
          principal = await options.principalFor({
            orderKey: order.orderKey,
            tenantId: order.tenantId,
            sessionRef: order.sessionRef,
            delegationRef: order.delegationRef,
            authorityCeiling: order.authorityCeiling
          });
        } catch {
          // Cannot answer now — transient, recovery re-drives.
          return { outcome: 'unavailable' };
        }
        // Affirmative refusal: no provable subject exists for this order.
        if (!principal) return { outcome: 'refused', reason: 'authority_ceiling' };
        // The run lands in the order's tenant or not at all.
        if (principal.tenantId !== order.tenantId)
          return { outcome: 'refused', reason: 'authority_ceiling' };
      }
      // Anchor the deadline budget to the ORDER's durable receive time, not
      // to now(): the budget is inside AgentRunService's idempotency digest,
      // so a wall-clock-derived value would flip a same-order replay from
      // duplicate to conflict and break R01.
      const remaining = order.hardDeadline - order.receivedAt;
      let input: RunSubmit = {
        // The delegation order's key is the run's idempotency key: R01's
        // "原键查回同 Run" is the ledger's own duplicate/conflict split.
        idempotencyKey: order.orderKey,
        prompt: order.taskPrompt,
        tools: [],
        budget: { runDeadlineMs: Math.max(1000, remaining) }
      };
      let materialParts: readonly import('@keeco/agent-protocol').ModelContentPart[] | undefined;
      let materialProvenance: import('@keeco/agent-protocol').MaterialInputProvenance | undefined;
      if (options.prepare) {
        const prepared = await options.prepare(order, input);
        if (!prepared) return { outcome: 'refused', reason: 'materials_missing' };
        const { materialParts: parts, materialProvenance: provenance, ...wire } = prepared;
        materialProvenance = provenance;
        materialParts = parts;
        input = wire;
      }
      // The original delegated selection is a ceiling, including an empty list.
      // General conversation discovery must not add unrequested external tools.
      let outcome;
      try {
        outcome =
          principal === null && !materialParts?.length && !materialProvenance
            ? await options.service.submit(input, {
                principal: null,
                includeConnectionTools: false
              })
            : await options.service.submit(input, {
                includeConnectionTools: false,
                principal,
                ...(materialParts?.length ? { materialParts } : {}),
                ...(materialProvenance ? { materialProvenance } : {})
              });
      } catch {
        // The ledger cannot answer — never guess, never queue.
        return { outcome: 'unavailable' };
      }
      if (outcome.outcome === 'created' || outcome.outcome === 'duplicate') {
        try {
          options.onSubmitted?.(outcome.run.id);
        } catch {
          // Best-effort wake: a broken hook must never turn an admitted
          // order into an error the facade would classify as unreachable.
        }
        return { outcome: 'submitted', runId: outcome.run.id };
      }
      if (outcome.outcome === 'conflict') {
        return { outcome: 'refused', reason: 'order_conflict' };
      }
      if (UNAVAILABLE_REFUSALS.has(outcome.reason)) {
        return { outcome: 'unavailable' };
      }
      return { outcome: 'refused', reason: 'authority_ceiling' };
    },

    async cancel(runId) {
      for (let attempt = 0; ; attempt += 1) {
        let result;
        try {
          result = await options.store.cancelRun(runId, now());
        } catch {
          // Ledger cannot answer: surface as terminal 'unknown' rather than
          // pretending the request landed. Convergence re-checks via inspect.
          return { outcome: 'terminal', status: 'unknown' };
        }
        if (result.outcome === 'canceled') return { outcome: 'terminal', status: 'canceled' };
        if (result.outcome === 'canceling') return { outcome: 'requested' };
        if (result.outcome === 'rejected') {
          if (result.reason === 'version-conflict' && attempt < cancelRetries) continue;
          if (result.reason === 'run-missing') return { outcome: 'terminal', status: 'missing' };
          const run = await options.store.getRun(runId);
          return { outcome: 'terminal', status: run ? run.status : 'unknown' };
        }
      }
    },

    async inspect(runId) {
      let run: RunRecord | null;
      try {
        run = await options.store.getRun(runId);
      } catch {
        return null;
      }
      if (!run) return null;
      if (run.status === 'pending' || run.status === 'running' || run.status === 'canceling') {
        return { status: 'live', phase: run.status };
      }
      if (run.status === 'succeeded') {
        return { status: 'succeeded', outputDigest: correlationDigest(run.output) };
      }
      return {
        status: run.status === 'canceled' ? 'canceled' : 'failed',
        failureDigest: correlationDigest(run.failure?.message ?? null)
      };
    },

    async loadResult(runId) {
      let run: RunRecord | null;
      try {
        run = await options.store.getRun(runId);
      } catch {
        return null;
      }
      if (!run || run.status !== 'succeeded' || run.output === null) return null;
      try {
        return JSON.parse(run.output) as unknown;
      } catch {
        return run.output;
      }
    }
  };

  // R08 (十四轮): the capability exists only when the store provides the
  // optional RunStore method — a composed store without it leaves the port
  // without extendBudget, and the facade keeps the 06b ruling by absence.
  // The reference is BOUND to the store: SqliteRunStore's implementation
  // takes the per-run lock through `this`, so an unbound call throws into the
  // catch below, reports `unavailable` forever and silently never lands the
  // extension (T′ C10 finding, 附则 #7 repair).
  const extendRunBudget = options.store.extendRunBudget?.bind(options.store);
  if (extendRunBudget) {
    port.extendBudget = async (input) => {
      // Same clamp and anchor discipline as submit: the deadline budget is
      // derived from the ORDER's durable anchors, never from now(), so every
      // re-assert computes the same target and the store's monotonic ensure
      // collapses the repeats.
      const target = Math.max(1000, input.effectiveDeadline - input.receivedAt);
      for (let attempt = 0; ; attempt += 1) {
        let result;
        try {
          result = await extendRunBudget(input.runId, target, now());
        } catch {
          // Ledger cannot answer — surfaced for the next pass to re-assert.
          return { outcome: 'unavailable' };
        }
        if (result.outcome === 'extended') return { outcome: 'extended' };
        // run-missing is an AFFIRMATIVE ledger answer: no live run exists to
        // extend, which for the order is exactly the run_terminal report.
        if (result.reason === 'run-missing' || result.reason === 'terminal') {
          return { outcome: 'run_terminal' };
        }
        if (attempt < extendRetries) continue;
        return { outcome: 'unavailable' };
      }
    };
  }

  return port;
}
