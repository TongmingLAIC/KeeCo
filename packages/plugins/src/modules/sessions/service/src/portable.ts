/**
 * Portable subpath entry (`@keeco/session/portable`, phase 5b 2026-10-23).
 *
 * The durable session slice a non-Node trusted runtime (the mobile
 * trusted-engine bundle) may load: the SAME `SqliteSessionStore` (store +
 * projection + goal owner, constructor `(database, runs)`), the SAME
 * `SqliteRunBindingPort` and `SqliteProjects` the desktop personal-local
 * composition mounts, plus the hash port. No `pg`, no Node builtins in the
 * closure. Installs NO hash default: a portable host must call
 * `setDefaultSessionsHash` before first use. The Node barrel (`.`) exports
 * these same classes AND keeps the Node default installed, so existing
 * consumers are unchanged.
 */
export { SqliteSessionStore } from './sqlite.js';
export type {
  SessionSqlValue,
  SessionSqlStatement,
  SessionSqlResult,
  SessionSqliteDatabase,
  SessionRunBindingRequest,
  SessionRunBindingResult,
  SessionRunBindingPort
} from './sqlite.js';
export { SqliteRunBindingPort } from './delegation-run-binding-port-sqlite.js';
export { SqliteProjects } from './projects-sqlite.js';
export {
  ProjectError,
  ProjectFilePreconditionError,
  ProjectGitPreconditionError
} from './project-errors.js';
export {
  setDefaultSessionsHash,
  requireDefaultSessionsHash,
  type SessionsHashPort
} from './platform-hash.js';
// Phase 5d chat admission slice: the REAL application service and the REAL
// SQLite admission store (same classes the desktop personal-local composition
// mounts), plus the real-ledger admission run port over the agent_runtime
// tables. Their former Node seams (node:crypto digests, Buffer cursor and
// byte-length) are ported to the shared hash port / portable codec — no Node
// builtin remains in this closure, and Node behavior is byte-identical
// (parity pinned by the existing sqlite suites).
export { SqliteAdmissionRunPort } from './delegation-admission-run-port-sqlite.js';
export { SqliteSessionAdmission } from './admission-sqlite.js';
export type {
  SessionAdmissionStore,
  SessionActorRef,
  SessionControlIntent,
  SessionControlReceipt,
  AcceptSubmissionInput,
  AcceptSubmissionResult,
  SubmissionReceipt,
  SubmissionStatusView,
  SessionInputRecord
} from './admission.js';
export { SessionService } from './service.js';
export type {
  SessionExecutionPort,
  SessionServiceOptions,
  SubmitBody,
  ServiceSubmitResult,
  ControlBody,
  ControlResult
} from './service.js';
export type { SessionStore } from './ports.js';
export { encodeBase64UrlText, encodeBase64UrlBytes } from './codec.js';
// Phase 5d execution lane: the context service (context snapshots/digests),
// the durable event reader + transient preview hub, item/run projections,
// policy positions, domain roles, steer annotations, goal admission/continuation
// and titles — the modules SessionAdvance/SessionScheduler and the
// session-run-port lane compose. All Node-free (their former node:crypto /
// Buffer seams are ported to the shared hash port / codec).
export { SessionContextService } from './context.js';
export { SessionEventReader, SessionPreviewHub } from './events.js';
export type { SessionEventAccess } from './events.js';
export { SessionItemProjection } from './projection.js';
export type { SessionProjectionStore } from './projection.js';
export { SessionRunProjection } from './run-projection.js';
export type { RunSettlementFacts } from './run-projection.js';
export {
  readingPositionOf,
  contentVisible,
  contentSourceInputSeq,
  type ReadingPosition
} from './policy.js';
export { effectiveRole, roleAllows, SessionError, type PrincipalType } from './domain.js';
export { canonicalJson } from './canonical-json.js';
export { steerTextOf, validateSteerAnnotations } from './steer-annotations.js';
export { goalAdmissionFence, goalAdmissionMatches } from './goal-admission.js';
export { isGoalContinuationActor, answerContinuationOf } from './admission.js';
export { isCompanionGreetingActor } from './companion-greeting.js';
export {
  DEFAULT_SESSION_TITLE,
  SessionTitles,
  type SessionTitleResult,
  type SessionTitlesOptions
} from './title.js';
export { inputExcerptOf } from './admission.js';
export {
  goalWakeText,
  recordGoalRound,
  settleNaturalGoalAfterTurn,
  isNaturalGoal,
  goalRefusalReason,
  NATURAL_GOAL_DELEGATION_WAIT_MS,
  type SessionGoalStore
} from './goal-continuation.js';
export type { SessionDelegationStore } from './delegation.js';
export { SessionResources } from './resources.js';
export type { SessionTenantScope } from './ports.js';
export { SqliteSessionDelegationStore } from './delegation-sqlite.js';
export { SqliteSessionResourceStore } from './resources-sqlite.js';

export * from './peer-access-sqlite.js';

export { derivationSourceAllowed, privateCalendarOwner } from './policy.js';
export { sessionItemEvidence, type SessionItemEvidence } from './item-evidence.js';
