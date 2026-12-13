/**
 * EC-05/S14 exit facts — the execution plane's half of A03's CloudExitFactsPort
 * (sync/exit-service.ts). A03's planner blocks a cloud exit on two shapes of
 * running work; this adapter answers ONLY `runningWork`, from the two durable
 * surfaces A04 owns:
 *
 *  - 'session' resources: live agent_runs bound to the session, counted at
 *    the same live-status triple admission and the debug quota use
 *    (pending/running/canceling — a run stops counting exactly when it can no
 *    longer execute). Source: RunStore.countActiveRunsBySession.
 *  - every other kind (artifact/document/model-config/memory): unreleased
 *    exclusive delegation claims on the resource (W04/R10 — an unreleased
 *    claim means a non-terminal delegation still owns the resource). Source:
 *    SessionDelegationStore.countActiveResourceClaims.
 *
 * Honesty rules this port must never break:
 *  - `null` means the ledger could not be READ (store threw, or the wired
 *    store does not implement the optional count). The exit plan then blocks
 *    with `running_work_unverified` — never read as zero.
 *  - the run ledger holds no resource→run index for non-session kinds: runs
 *    touch artifacts inside a session's execution, so per-resource execution
 *    visibility for those kinds is the claims surface above, and the resource
 *    domains may additionally pre-fill `runningWork` on their own
 *    ExitResourceInput rows (exit-service passes a defined value through
 *    without consulting this port).
 *  - claim keys are minted by FREE-FORM agent input (the tool boundary takes
 *    z.array(z.string())); the `<kind>:<id>` shape is a convention a
 *    composition may enforce at the mint, not a law this port may assume at
 *    the read. Ruling: non-session kinds are
 *    answered ONLY through an EXPLICIT `resourceKeyOf` — the join the
 *    composition asserts. Without it the answer is null (unreadable, blocks
 *    the exit), never a guessed key that folds live claims into a false zero.
 *
 * Canonical vocabulary, frozen: the join key is
 * `${kind}:${resourceId}` with kind spelled exactly as SyncResourceKind —
 * artifact | document | model-config | memory | session — no aliases, no
 * plurals, no abbreviations ('doc:' is an ordinary free-input claim key, NOT
 * an alias this port may fold: read-side folding would sink real claims into
 * a guessed key, the same false zero above). If a real product flow mints a
 * non-canonical key, the MINT normalizes before writing; that normalization
 * and any existing-data migration belong to the delegation claim owner
 * (A04: createDelegation resourceKeys → session_delegation_resources, both
 * twins). `document` is OUT of the exit enumeration this round (A01: compound
 * (owner_user_id, document_id) identity unresolved; response-level
 * 'uncovered'), so today the vocabulary binds exactly two places: future
 * compositions passing `resourceKeyOf`, and mint-side enforcement. A cloud
 * composition deliberately passing NO join (mint vocabulary unenforced) reads
 * null for non-session kinds — the expected honest `running_work_unverified`
 * block, never a defect for S14 to count.
 */
import type { RunStore } from '@keeco/agent-runtime';

/** Structural mirror of A03's SyncResourceKind (sessions sync types); kept
 * literal so this package needs no plugins dependency — A01's composite facts
 * port assigns this into CloudExitFactsPort.runningWork structurally. */
export type ExitResourceKind = 'session' | 'artifact' | 'document' | 'model-config' | 'memory';

/** The runningWork member of CloudExitFactsPort; A02's listResources completes
 *  the composite port at the composition root. */
export interface RunExitFactsPort {
  runningWork(
    tenantId: string,
    resourceKind: ExitResourceKind,
    resourceId: string
  ): Promise<number | null>;
}

export interface RunExitFactsOptions {
  /** Live-run counter. A store without countActiveRunsBySession cannot answer
   *  for sessions — that fact is UNREADABLE, not zero. */
  readonly runs: Pick<RunStore, 'countActiveRunsBySession'>;
  /** Unreleased delegation claims. Absent is the composer's assertion that no
   *  delegation substrate exists in this composition (so no claim-shaped work
   *  can either) — a literal zero. A cloud composition whose PgSessionDelegationStore
   *  holds session_delegation_resources IS a substrate: wire it (the PG twin
   *  implements countActiveResourceClaims) instead of asserting absence. */
  readonly delegations?: {
    countActiveResourceClaims(scope: { tenantId: string }, resourceKey: string): Promise<number>;
  } | null;
  /** Claim-key join for non-session kinds — the composition's ASSERTION of
   *  its mint vocabulary, in the frozen canonical spelling (e.g.
   *  `(kind, id) => \`${kind}:${id}\`` — see the header's vocabulary ruling).
   *  Required to answer non-session kinds at all: without it the claim join
   *  is unasserted and the answer is null (unreadable), never a guess. */
  readonly resourceKeyOf?: (kind: ExitResourceKind, resourceId: string) => string;
}

export function createRunExitFactsPort(options: RunExitFactsOptions): RunExitFactsPort {
  const delegations = options.delegations ?? null;
  return {
    async runningWork(tenantId, resourceKind, resourceId): Promise<number | null> {
      if (resourceKind === 'session') {
        // Unreadable ledger blocks the exit; it is never "no work running".
        if (typeof options.runs.countActiveRunsBySession !== 'function') return null;
        try {
          return await options.runs.countActiveRunsBySession(tenantId, resourceId);
        } catch {
          return null;
        }
      }
      if (!delegations) return 0;
      // Vocabulary ruling: mint-side keys are
      // free-form, so `<kind>:<id>` cannot be assumed — without the
      // composition's explicit join the claim count is UNREADABLE. A guessed
      // key here would fold live claims into a false zero and let an exit
      // plan pass over work that is still running.
      if (!options.resourceKeyOf) return null;
      try {
        return await delegations.countActiveResourceClaims(
          { tenantId },
          options.resourceKeyOf(resourceKind, resourceId)
        );
      } catch {
        return null;
      }
    }
  };
}
