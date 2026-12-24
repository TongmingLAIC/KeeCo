// Installs the Node hash default for the whole process — first, so every
// store module shares one injection point (portable hosts use ./portable and
// install their own).
import './platform-hash-node.js';
export * from './platform-hash.js';

export * from './domain.js';
export * from './ports.js';
export * from './pg.js';
export * from './session-store.js';
export * from './session-search.js';
export { withSessionCommitPolicy } from './commit-policy-pg.js';
export * from './memory.js';
export * from './admission.js';
export * from './admission-pg.js';
export * from './admission-store.js';
export * from './admission-memory.js';
export * from './service.js';
export * from './input-routes.js';
export * from './management-routes.js';
export * from './project-application-policy.js';
export * from './detail-route.js';
export * from './goal-routes.js';
export * from './reply-feedback.js';
export * from './steer-annotations.js';
export * from './run-projection.js';
export * from './events.js';
export * from './task-events.js';
export * from './items.js';
export * from './projection.js';
export * from './item-evidence.js';
export * from './context.js';
export * from './goal-continuation.js';
export { goalAdmissionFence, goalAdmissionMatches } from './goal-admission.js';
export * from './delegation.js';
export * from './delegation-pump.js';
export * from './participants.js';
export * from './policy.js';
export * from './fork.js';
export * from './title.js';
export * from './resources.js';
export * from './delivery.js';
export * from './delivery-channels.js';
export * from './mirrors.js';
export { InMemorySessionResourceStore } from './resources-memory.js';

// Stage A local persistence: SQLite adapters over the same neutral
// ports; the shared host owns the single SqliteDatabase (interfaces.md §4).
export * from './sqlite.js';
export * from './admission-local.js';
export * from './resources-store.js';
export * from './recovery/store.js';

// EC-06a durable delegation base: the target-side inbox (sole writer of
// the 'delegations' SQLite domain v1 — tables delegation_inbox_orders /
// delegation_inbox_watermarks, self-registered via database.migrate), the
// outbox twin, the remote protocol service over pluggable transports, the
// AgentRun execution binding and the initiator facade. Composition order
// (interfaces.md §10 A04#8): inbox initialize() runs before the outbox; the
// target-side process owns periodic recover/converge.
export * from './delegation-inbox.js';
export * from './delegation-inbox-store.js';
export * from './delegation-remote.js';
export * from './delegation-execution-agentrun.js';
// EC-06b cloud target anchor: resolves the
// order's `sessionRef` to a delegable subject from the TARGET tenant's own
// session facts; neutral shape, no execution-plane import.
export * from './delegation-session-anchor.js';
export * from './delegation-initiator.js';
export * from './delegation-outbox-store.js';
// PG twins of the delegation stores:
// the exported DDL constants are pinned verbatim into
// migrations/0275_delegations.sql — these adapters never create schema at
// runtime (initialize() is a fail-closed existence probe).
// Delegation usage ledger + budget reconciliation (06b/R21) and its PG twin.
export * from './delegation-usage.js';
export * from './delegation-usage-actual.js';
export * from './delegation-usage-store.js';
// R16/R24 budget seam: structural port over A03's reservation
// surfaces (no @keeco/quota import — the composition wires the real store in),
// deterministic reservation identity, target-side three-state verification and
// the initiator-side DelegationBudgetRecovery.
export * from './delegation-budget-ledger.js';
// R09 generation fence: EC-05c authority-transfer guard at the
// delegation admit path — structural mirror of A03's HandoffRecord read fields
// (zero import; real records assign directly), four-state verdict, and the
// old-owner convergence pass. Paired authorityFence+selfAuthority wiring on
// RemoteDelegationService is both-or-neither.
export * from './delegation-authority-fence.js';
// A2 real-ledger adapter: admission CAS backed by the agent-runtime tables in the same SQLite owner.
export * from './delegation-admission-run-port.js';
export * from './delegation-store.js';
// A05 read seam (A04 二十三轮): joined delegation rows for product-page
// rendering — read-only, no derivation (store list methods above carry the
// bounds; this module just joins the two durable owners).
export * from './delegation-read-view.js';

// EC-05 sync/handoff/claim (A03 sources, frozen interfaces.md §9.1): the
// module owns its own barrel; package-index wiring stays with A01.
export * from './sync/index.js';

export * from './activity.js';

export * from './plugin-lifecycle.js';

export * from './recovery/model.js';
export * from './projects-pg.js';
export type { ProjectMaterialDocument, ProjectMaterialStore } from './project-store.js';
export * from './project-files.js';
export * from './project-engine-queries.js';
export * from './project-file-store.js';
export * from './project-file-content.js';
export * from './project-file-paths.js';

export { canonicalJson } from './canonical-json.js';

export * from './projects-sqlite.js';
export * from './projects-store.js';
export { listedSessionSql } from './catalog-listing-sqlite.js';

export * from './project-files-sqlite.js';
export * from './project-files-store.js';
export * from './project-materials-store.js';

export * from './project-code-path.js';
export * from './project-git-index.js';
export * from './project-git-branches.js';
export * from './project-git-operation.js';

export * from './project-tree-transfer.js';
export * from './project-executions.js';

export * from './delegation-commands.js';

export {
  SqlSessionHandoff,
  openSqliteSessionHandoff,
  migrateSqliteSessionHandoff,
  sessionHandoffStagingTable,
  sessionHandoffSnapshot,
  type SessionHandoffDependencies,
  type SessionAuthorityHandoffPort
} from './authority-handoff.js';

export * from './peer-access-sqlite.js';
export * from './peer-access.js';
export {
  prepareProjectAdmission,
  type PreparedProjectAdmission,
  type ProjectAdmissionInput
} from './project-admission.js';

export type { ProjectTreeDirectory } from './project-file-tree.js';
export {
  appendProcessCheckpoint,
  appendProcessCheckpoints,
  createProcessPublisher,
  type ProcessCheckpointInput
} from './process-events.js';

export { sessionAutomationSignals } from './automation-signals.js';
