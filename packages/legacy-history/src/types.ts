export class MatterError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'MatterError';
    this.code = code;
  }
}

export const MATTER_INVALID = 'matter_invalid';

export const MATTER_UNAVAILABLE = 'matter_unavailable';

export function matterInvalid(message = '事项请求无效。'): MatterError {
  return new MatterError(MATTER_INVALID, message);
}

export function matterUnavailable(message = '事项服务暂不可用。'): MatterError {
  return new MatterError(MATTER_UNAVAILABLE, message);
}

const IDENTITY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:+-]{0,255}$/;

export function validIdentity(value: string): boolean {
  return value === value.trim() && IDENTITY_PATTERN.test(value);
}

export function validTrimmedText(
  value: string,
  maximumRunes: number,
  allowEmpty: boolean
): boolean {
  if (value !== value.trim() || Array.from(value).length > maximumRunes) return false;
  return allowEmpty || value !== '';
}

export const MAX_MATTER_TITLE_RUNES = 160;

export const MAX_MATTER_DESCRIPTION_RUNES = 4096;

export const MAX_MATTER_REFERENCES = 64;

export type BusinessPrincipalType = 'human' | 'agent' | 'workflow' | 'service';

export interface BusinessPrincipal {
  type: BusinessPrincipalType;
  id: string;
}

export function businessPrincipalValid(principal: BusinessPrincipal): boolean {
  return (
    ['human', 'agent', 'workflow', 'service'].includes(principal.type) &&
    validIdentity(principal.id)
  );
}

export type MatterState = 'draft' | 'active' | 'blocked' | 'completed' | 'cancelled';

export function matterStateValid(state: MatterState): boolean {
  return ['draft', 'active', 'blocked', 'completed', 'cancelled'].includes(state);
}

export interface Matter {
  id: string;
  tenantId: string;
  kind: string;
  title: string;
  description: string;
  factRevision: number;
  accountableOwner: BusinessPrincipal;
  businessObjectRefs: string[];
  policyRefs: string[];
  closurePolicyRef: string;
  state: MatterState;
  createdAt: Date;
  updatedAt: Date;
  rowVersion: number;
}

function validUniqueIdentityRefs(refs: string[], maximum: number): boolean {
  if (refs.length > maximum) return false;
  const seen = new Set<string>();
  for (const ref of refs) {
    if (!validIdentity(ref)) return false;
    const key = ref.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
  }
  return true;
}

export function validateMatter(item: Matter): boolean {
  return (
    validIdentity(item.id) &&
    validIdentity(item.tenantId) &&
    validIdentity(item.kind) &&
    validIdentity(item.closurePolicyRef) &&
    validTrimmedText(item.title, MAX_MATTER_TITLE_RUNES, false) &&
    validTrimmedText(item.description, MAX_MATTER_DESCRIPTION_RUNES, true) &&
    item.factRevision >= 1 &&
    businessPrincipalValid(item.accountableOwner) &&
    item.accountableOwner.type === 'human' &&
    matterStateValid(item.state) &&
    !Number.isNaN(item.createdAt.getTime()) &&
    !Number.isNaN(item.updatedAt.getTime()) &&
    item.updatedAt.getTime() >= item.createdAt.getTime() &&
    item.rowVersion >= 1 &&
    validUniqueIdentityRefs(item.businessObjectRefs, MAX_MATTER_REFERENCES) &&
    validUniqueIdentityRefs(item.policyRefs, MAX_MATTER_REFERENCES)
  );
}

export type MatterPriority = 'low' | 'normal' | 'high' | 'urgent';

export type MatterStageState = 'pending' | 'active' | 'completed';

export interface MatterStage {
  key: string;
  label: string;
  state: MatterStageState;
}

export interface MatterWorkspaceFields {
  priority: MatterPriority;
  external: boolean;
  tags: string[];
  dueAt: Date | null;
  stages: MatterStage[];
  stageKey: string;
}

export function defaultMatterWorkspaceFields(): MatterWorkspaceFields {
  return { priority: 'normal', external: false, tags: [], dueAt: null, stages: [], stageKey: '' };
}

export type MatterMemberRole = 'owner' | 'contributor' | 'reviewer' | 'observer';

export interface MatterMemberRecord {
  matterId: string;
  principal: BusinessPrincipal;
  role: MatterMemberRole;
  status: string;
  addedBy: BusinessPrincipal;
  joinedAt: Date;
  leftAt: Date | null;
  rowVersion: number;
}

export interface MatterEvent {
  id: string;
  matterId: string;
  type: string;
  sequence: number;
  actor: BusinessPrincipal;
  /** Legacy json.RawMessage: the payload is kept as raw JSON text. */
  payload: string;
  createdAt: Date;
}

export interface CollaborationMatterBinding {
  id: string;
  tenantId: string;
  collaborationId: string;
  matterId: string;
  createdBy: BusinessPrincipal;
  createdAt: Date;
}

export function validateCollaborationMatterBinding(binding: CollaborationMatterBinding): boolean {
  return (
    validIdentity(binding.id) &&
    validIdentity(binding.tenantId) &&
    validIdentity(binding.collaborationId) &&
    validIdentity(binding.matterId) &&
    businessPrincipalValid(binding.createdBy) &&
    !Number.isNaN(binding.createdAt.getTime())
  );
}

export interface MatterMemorySnapshot {
  matterId: string;
  text: string;
  revision: number;
  updatedBy: string;
  updatedAt: Date;
}

export interface MatterMemoryView {
  memory: MatterMemorySnapshot;
  canEdit: boolean;
}

export interface MatterProgressEntry {
  type: string;
  actorName: string;
  summary: string;
  at: Date;
}

export interface MatterMemberBrief {
  id: string;
  displayName: string;
  role: string;
}

export interface MatterAggregates {
  discussionCount: number;
  openTodoCount: number;
  pendingDecisionCount: number;
  memberCount: number;
  members: MatterMemberBrief[];
  latestProgress: MatterProgressEntry | null;
}

export interface MatterStats {
  needsAction: number;
  inProgress: number;
  waiting: number;
  completedRecent: number;
}

export interface MatterSummary {
  matter: Matter;
  ownerDisplayName: string;
  workspace: MatterWorkspaceFields;
  aggregates: MatterAggregates;
}

export interface MatterListRequest {
  limit: number;
  relationship: string;
  state: MatterState | '';
  keyword: string;
  cursor: string;
}

export interface MatterListPage {
  items: MatterSummary[];
  nextCursor: string;
}

export interface MatterQueryFilter {
  limit: number;
  relationship: string;
  state: MatterState | '';
  keyword: string;
  after: MatterQueryPosition | null;
}

export interface MatterQueryPosition {
  updatedAt: Date;
  id: string;
}

export type MatterPurposeReadiness = 'exploratory' | 'needs_goal' | 'ready' | 'not_applicable';

export type CollaborationMatterContextMode = 'free' | 'matter_selected' | 'multiple_matters';

export interface MatterContextRecord {
  matter: Matter;
  binding: CollaborationMatterBinding;
  activeGoalBindings: number;
  /** Display-only; never becomes a versioned Matter fact. */
  ownerDisplayName: string;
  workspace: MatterWorkspaceFields;
  aggregates: MatterAggregates;
}

export interface MatterContextItem {
  matter: Matter;
  binding: CollaborationMatterBinding;
  purposeReadiness: MatterPurposeReadiness;
  ownerDisplayName: string;
  workspace: MatterWorkspaceFields;
  aggregates: MatterAggregates;
}

export interface CollaborationMatterContext {
  collaborationId: string;
  mode: CollaborationMatterContextMode;
  matters: MatterContextItem[];
}

export function matterPurposeReadiness(
  item: Matter,
  activeGoalBindings: number
): MatterPurposeReadiness {
  if (item.state === 'completed' || item.state === 'cancelled') return 'not_applicable';
  if (activeGoalBindings > 0) return 'ready';
  if (item.state === 'draft') return 'exploratory';
  return 'needs_goal';
}

export interface MatterActor {
  tenantId: string;
  userId: string;
}
