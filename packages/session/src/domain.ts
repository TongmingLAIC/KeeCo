/**
 * Unified neutral Session domain (docs/runtime/UNIFIED-SESSION-CONTRACTS.md §2/§3).
 *
 * The product Session is the single stable identity above conversation,
 * long-horizon work and on-demand collaboration. It has NO mode: title,
 * participants, capabilities and execution strategy are facts carried by
 * inputs, runs and events — never identity. The run ledger stays the only
 * execution authority; this module owns identity, membership, admission
 * sequencing and lifecycle rules only.
 */

export type SessionLifecycle = 'open' | 'archived' | 'tombstoned';
export type SessionMemberRole = 'owner' | 'editor' | 'reviewer' | 'viewer';
export type PrincipalType = 'human' | 'agent' | 'service';
export type SessionRunRole = 'root' | 'child' | 'continuation';
export type SealedExecutionStrategy = 'agent' | 'graph';

/**
 * Root kinds that can alias a unified session: the two legacy migration
 * sources, plus 'channel' — the US11 channel entry's stable conversation key,
 * 'agent-execution' — the native-execution entry's runtime-conversation key,
 * 'a2a' — the inbound peer-protocol entry's conversation key, 'acp' — the
 * ACP stdio entry's per-connection conversation key, and 'workflow' — the
 * workflow graph lane's per-execution key (source key namespaces
 * stay independent per US11 item 1; one alias row maps to exactly one
 * session, never a title-similarity merge).
 */
export type SessionAliasSourceKind =
  | 'assistant'
  | 'collaboration'
  | 'channel'
  | 'agent-execution'
  | 'a2a'
  | 'acp'
  | 'workflow'
  | 'personal-companion';

/** Old product aliases, including a retired personal companion, can only be resolved; current writers cannot mint them. */
export type CurrentSessionAliasSourceKind = Exclude<
  SessionAliasSourceKind,
  'assistant' | 'personal-companion'
>;

export interface SessionRecord {
  agentDraftTarget?: { agentId: string; version: number };
  importOrigin?: import('@keeco/contracts').SessionImportOrigin | null;
  conversationRecovery?: import('./recovery/model.js').ConversationRecovery;
  forkOrigin?: {
    sourceSessionId: string;
    throughSeq: number;
    requestTitle: string;
    contextRef: string | null;
    context: readonly {
      summarySource?: import('@keeco/agent-protocol').SessionSummarySource;
      role: 'input' | 'agent' | 'summary' | 'notice';
      text: string;
      inputId: string | null;
    }[];
  } | null;
  id: string;
  tenantId: string;
  workspaceId: string;
  ownerType: PrincipalType;
  ownerId: string;
  lifecycle: SessionLifecycle;
  title: string;
  /** Durable provenance, including a manual choice identical to a default title. */
  titleSource?: 'manual' | 'requested' | 'auto' | 'delegated' | null;
  /** Optimistic concurrency for product edits (rename/archive). */
  revision: number;
  /** Control-surface revision: stop/continue/cancel-queued CAS. */
  controlRevision: number;
  /** Bumped on membership/grant changes; invalidates cursors/streams. */
  policyRevision: number;
  /** Monotonic stop epoch; dispatch admission re-checks at one point. */
  stopEpoch: number;
  /** Explicit stop freezes queued work and automatic continuation. */
  dispatchPaused?: boolean;
  mainRunId: string | null;
  nextInputSeq: number;
  nextEventSeq: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface SessionAliasRecord {
  tenantId: string;
  sourceKind: SessionAliasSourceKind;
  sourceId: string;
  sessionId: string;
  createdAt: Date;
}

export function sameForkOrigin(
  a: NonNullable<SessionRecord['forkOrigin']>,
  b: NonNullable<SessionRecord['forkOrigin']>
): boolean {
  return (
    a.sourceSessionId === b.sourceSessionId &&
    a.throughSeq === b.throughSeq &&
    a.requestTitle === b.requestTitle &&
    a.contextRef === b.contextRef &&
    JSON.stringify(a.context.map((s) => [s.role, s.text, s.inputId])) ===
      JSON.stringify(b.context.map((s) => [s.role, s.text, s.inputId]))
  );
}

export interface SessionMembershipRecord {
  id: string;
  sessionId: string;
  tenantId: string;
  principalType: PrincipalType;
  principalId: string;
  role: SessionMemberRole;
  historyGrant: boolean;
  /** First input seq visible under the grant; null = full history. */
  historyFromInputSeq: number | null;
  status: 'active' | 'invited' | 'removed';
  policyRevision: number;
  createdAt: Date;
  updatedAt: Date;
}

// ---- Lifecycle --------------------------------------------------------------------------

const LIFECYCLE_TRANSITIONS: Record<SessionLifecycle, readonly SessionLifecycle[]> = {
  open: ['archived', 'tombstoned'],
  archived: ['open', 'tombstoned'],
  tombstoned: []
};

export function canTransitionSessionLifecycle(
  from: SessionLifecycle,
  to: SessionLifecycle
): boolean {
  return LIFECYCLE_TRANSITIONS[from].includes(to);
}

/** A writable session accepts inputs and control commands. */
export function sessionIsWritable(lifecycle: SessionLifecycle): boolean {
  return lifecycle === 'open';
}

/** Archived sessions stay readable (history) but reject new work. */
export function sessionIsReadable(lifecycle: SessionLifecycle): boolean {
  return lifecycle !== 'tombstoned';
}

// ---- Membership and role gating (contract §6) --------------------------------------------

export type SessionAction =
  | 'session.read'
  | 'session.rename'
  | 'session.archive'
  | 'input.submit'
  | 'input.withdraw'
  | 'interaction.respond'
  | 'control.stop'
  | 'control.continue'
  | 'member.manage'
  | 'resource.bind'
  | 'surface.act'
  | 'delivery.approve';

const ROLE_ACTIONS: Record<SessionMemberRole, readonly SessionAction[]> = {
  owner: [
    'session.read',
    'session.rename',
    'session.archive',
    'input.submit',
    'input.withdraw',
    'interaction.respond',
    'control.stop',
    'control.continue',
    'member.manage',
    'resource.bind',
    'surface.act',
    'delivery.approve'
  ],
  editor: [
    'session.read',
    'input.submit',
    'input.withdraw',
    'interaction.respond',
    'control.stop',
    'control.continue',
    'resource.bind',
    'surface.act'
  ],
  reviewer: ['session.read', 'interaction.respond', 'delivery.approve'],
  viewer: ['session.read']
};

export function roleAllows(role: SessionMemberRole, action: SessionAction): boolean {
  return ROLE_ACTIONS[role].includes(action);
}

/** Effective role for a principal: owner membership wins, else highest role. */
export function effectiveRole(
  memberships: readonly SessionMembershipRecord[],
  principalType: PrincipalType,
  principalId: string
): SessionMemberRole | null {
  let best: SessionMemberRole | null = null;
  for (const m of memberships) {
    if (m.status !== 'active') continue;
    if (m.principalType !== principalType || m.principalId !== principalId) continue;
    if (m.role === 'owner') return 'owner';
    if (best === null || rankOf(m.role) > rankOf(best)) best = m.role;
  }
  return best;
}

const ROLE_RANK: Record<SessionMemberRole, number> = {
  viewer: 0,
  reviewer: 1,
  editor: 2,
  owner: 3
};
function rankOf(role: SessionMemberRole): number {
  return ROLE_RANK[role];
}

/**
 * History visibility under a grant: full history, or inputs at/after the
 * granted seq (S12 — later members see history only from their grant).
 */
export function historyVisibleFrom(membership: SessionMembershipRecord): number {
  if (!membership.historyGrant) return 0;
  return membership.historyFromInputSeq ?? 0;
}

// ---- Run binding (contract §2: one non-terminal root per session) -------------------------

export interface RunBindingInput {
  inputId?: string;
  sessionId: string;
  runId: string;
  runRole: SessionRunRole;
  parentRunId?: string | null;
  sealedStrategy?: SealedExecutionStrategy | null;
  stopEpoch?: number | null;
}

/**
 * Root AND continuation bindings compete for the single live-root slot — a
 * continuation is the next mainline run (UX §6). Children never compete.
 */
export function bindingCompetesForLiveRoot(input: RunBindingInput): boolean {
  return (input.runRole === 'root' || input.runRole === 'continuation') && !input.parentRunId;
}

// ---- Stop epoch ----------------------------------------------------------------------

/**
 * A stop command targets the current epoch: `expectedStopEpoch` must equal
 * the session's stopEpoch (start-epoch semantics — 0 means "stop whatever is
 * live now"). Continue bumps the epoch, so a stale stop can never kill the
 * next working turn (UX §6 / R09).
 */
export function stopEpochMatches(expected: number | null | undefined, current: number): boolean {
  return (expected ?? current) === current;
}

// ---- Input sequencing ---------------------------------------------------------------------

export type SessionInputKind = 'advance' | 'steer' | 'queue' | 'context';

export type SessionInputStatus =
  | 'accepted'
  | 'queued'
  | 'attached'
  | 'runtime_received'
  | 'applied'
  | 'processed'
  | 'failed'
  | 'canceled'
  | 'rejected'
  | 'withdrawn'
  | 'blocked';

const INPUT_TRANSITIONS: Record<SessionInputStatus, readonly SessionInputStatus[]> = {
  accepted: ['queued', 'attached', 'rejected', 'withdrawn'],
  queued: ['attached', 'withdrawn', 'rejected'],
  attached: ['runtime_received', 'rejected', 'blocked'],
  runtime_received: ['applied', 'queued', 'failed', 'canceled', 'rejected', 'blocked'],
  applied: ['processed', 'failed', 'canceled', 'blocked'],
  processed: [],
  failed: [],
  canceled: [],
  rejected: [],
  withdrawn: [],
  blocked: ['attached', 'rejected']
};

export function canTransitionInputStatus(
  from: SessionInputStatus,
  to: SessionInputStatus
): boolean {
  return INPUT_TRANSITIONS[from].includes(to);
}

/** Inputs still eligible to be claimed into a live run. */
export function inputIsClaimable(status: SessionInputStatus): boolean {
  return status === 'queued' || status === 'blocked';
}

/** The evidence chain a client can render per input. */
export const INPUT_EVIDENCE_STATUSES: readonly SessionInputStatus[] = [
  'accepted',
  'queued',
  'attached',
  'runtime_received',
  'applied',
  'processed',
  'failed',
  'canceled'
];

// ---- Error taxonomy ------------------------------------------------------------------------

export type SessionErrorCode =
  | 'event_identity_conflict'
  | 'session_not_found'
  | 'session_not_writable'
  | 'session_not_readable'
  | 'revision_conflict'
  | 'control_revision_conflict'
  | 'stop_epoch_conflict'
  | 'alias_conflict'
  | 'alias_not_found'
  | 'cursor_invalid'
  | 'live_root_exists'
  | 'run_not_bound'
  | 'run_already_bound'
  | 'member_exists'
  | 'member_not_found'
  | 'owner_required'
  | 'last_owner'
  | 'lifecycle_invalid'
  | 'fork_identity_conflict'
  | 'draft_expired'
  | 'permission_denied'
  | 'invalid_request'
  | 'delegation_identity_conflict'
  | 'question_identity_conflict'
  | 'question_authorization_required'
  | 'goal_not_found'
  | 'goal_revision_conflict'
  | 'goal_authorization_required'
  | 'question_not_found'
  | 'retired_alias_source'
  | 'recovery_busy';

export class SessionError extends Error {
  readonly code: SessionErrorCode;
  constructor(code: SessionErrorCode, message: string) {
    super(message);
    this.name = 'SessionError';
    this.code = code;
  }
}
