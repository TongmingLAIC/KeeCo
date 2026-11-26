import { ApiError } from './errors';
import type { PluginCombinationView, StartCollaborationRunRequest } from './types';

export interface EntryPlanRef {
  planId: string;
  planRevision: number;
  digest: string;
}

export interface EntryPlanConfirmation {
  accepted: true;
  created: boolean;
  ref: EntryPlanRef;
  collaborationId: string;
  runId: string;
  mainThreadId: string;
  state: string;
}

export function parseEntryPlanConfirmation(
  value: unknown,
  expected: EntryPlanRef,
  collaborationId?: string
): EntryPlanConfirmation {
  const identity = (id: unknown): id is string =>
    typeof id === 'string' &&
    id.length > 0 &&
    id.length <= 64 &&
    id.trim() === id &&
    !id.includes('\u0000');
  if (
    !record(value) ||
    value.accepted !== true ||
    typeof value.created !== 'boolean' ||
    !planRef(value.ref) ||
    !identity(value.collaborationId) ||
    !identity(value.runId) ||
    value.mainThreadId !== `${value.collaborationId}:main` ||
    typeof value.state !== 'string' ||
    !value.state ||
    (collaborationId && value.collaborationId !== collaborationId)
  ) {
    throw new ApiError(502, '计划确认回执无效');
  }
  const ref = value.ref as EntryPlanRef;
  if (
    ref.planId !== expected.planId ||
    ref.planRevision !== expected.planRevision ||
    ref.digest !== expected.digest
  ) {
    throw new ApiError(502, '计划确认版本不匹配');
  }
  return {
    accepted: true,
    created: value.created,
    ref: { ...ref },
    collaborationId: value.collaborationId,
    runId: value.runId,
    mainThreadId: `${value.collaborationId}:main`,
    state: value.state
  };
}

export interface EntryCapabilityRef {
  id: string;
  revision: string;
  digest: string;
}

export interface DraftEntryPlanRequest {
  requestKey: string;
  expected?: EntryPlanRef;
  collaborationId?: string;
  goal: string;
  contextPolicy?: 'smart' | 'isolated' | 'explicit';
  agentIds?: string[];
  plugins?: PluginCombinationView;
  runtimeMode?: StartCollaborationRunRequest['runtimeMode'];
  knowledgeGrants?: Record<string, unknown>[];
  attachmentIds?: string[];
  permissionMode?: StartCollaborationRunRequest['permissionMode'];
  modelPreference?: string;
  thinkingEffort?: StartCollaborationRunRequest['thinkingEffort'];
  speedPreference?: StartCollaborationRunRequest['speedPreference'];
  completeMissing?: boolean;
}

export interface EntryPlan {
  ref: EntryPlanRef;
  supersedes: EntryPlanRef | null;
  createdAt: string;
  content: {
    goal: string;
    collaborationId: string;
    contextPolicy: 'smart' | 'isolated' | 'explicit';
    participants: Array<{ capability: EntryCapabilityRef; role: string; rationale: string }>;
    plugins: PluginCombinationView;
    pluginCapabilities: EntryCapabilityRef[];
    knowledgeGrants: Record<string, unknown>[];
    runtimeMode: EntryCapabilityRef | null;
    permissionMode: NonNullable<StartCollaborationRunRequest['permissionMode']>;
    attachmentIds: string[];
    rationale: string[];
    degradationReason: string;
    artifacts: Array<{
      kind: 'matter' | 'automation';
      payload: Record<string, unknown>;
      rationale: string;
    }>;
    preferences: Required<
      Pick<
        DraftEntryPlanRequest,
        'permissionMode' | 'modelPreference' | 'thinkingEffort' | 'speedPreference'
      >
    >;
    compilationModelId: string;
  };
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function strings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function choice(value: unknown, allowed: string[]): boolean {
  return typeof value === 'string' && allowed.includes(value);
}

function capabilityRef(value: unknown): boolean {
  return (
    record(value) &&
    typeof value.id === 'string' &&
    value.id.length > 0 &&
    typeof value.revision === 'string' &&
    value.revision.length > 0 &&
    typeof value.digest === 'string' &&
    /^sha256:[0-9a-f]{64}$/.test(value.digest)
  );
}

function planRef(value: unknown): boolean {
  return (
    record(value) &&
    typeof value.planId === 'string' &&
    value.planId.length > 0 &&
    Number.isSafeInteger(value.planRevision) &&
    Number(value.planRevision) >= 1 &&
    Number(value.planRevision) <= 1000000 &&
    typeof value.digest === 'string' &&
    /^sha256:[0-9a-f]{64}$/.test(value.digest)
  );
}

export function parseEntryPlanRef(value: unknown): EntryPlanRef {
  if (!planRef(value)) throw new ApiError(400, '计划引用格式无效');
  const ref = value as EntryPlanRef;
  return { planId: ref.planId, planRevision: ref.planRevision, digest: ref.digest };
}

export function parseEntryPlan(value: unknown): EntryPlan {
  const invalid = () => new ApiError(502, '入口计划格式无效');
  if (
    !record(value) ||
    !planRef(value.ref) ||
    (value.supersedes !== null && !planRef(value.supersedes)) ||
    typeof value.createdAt !== 'string' ||
    !Number.isFinite(Date.parse(value.createdAt)) ||
    !record(value.content)
  )
    throw invalid();
  const ref = value.ref as unknown as EntryPlanRef;
  const supersedes = value.supersedes as unknown as EntryPlanRef | null;
  if (
    (ref.planRevision === 1 && supersedes !== null) ||
    (ref.planRevision > 1 &&
      (supersedes === null ||
        supersedes.planId !== ref.planId ||
        supersedes.planRevision !== ref.planRevision - 1 ||
        supersedes.digest === ref.digest))
  )
    throw invalid();
  const content = value.content;
  if (
    typeof content.goal !== 'string' ||
    !content.goal ||
    typeof content.collaborationId !== 'string' ||
    !choice(content.contextPolicy, ['smart', 'isolated', 'explicit']) ||
    !choice(content.permissionMode, ['always_ask', 'on_demand', 'on_risk', 'full_access']) ||
    !Array.isArray(content.participants) ||
    !content.participants.every(
      (item) =>
        record(item) &&
        capabilityRef(item.capability) &&
        typeof item.role === 'string' &&
        typeof item.rationale === 'string'
    ) ||
    !record(content.plugins) ||
    !strings(content.plugins.collaborationPluginIds) ||
    !Array.isArray(content.plugins.agentOverrides) ||
    !content.plugins.agentOverrides.every(
      (item) =>
        record(item) &&
        typeof item.agentId === 'string' &&
        strings(item.addPluginIds) &&
        strings(item.excludePluginIds)
    ) ||
    !Array.isArray(content.pluginCapabilities) ||
    !content.pluginCapabilities.every(capabilityRef) ||
    !Array.isArray(content.knowledgeGrants) ||
    !content.knowledgeGrants.every(record) ||
    (content.runtimeMode !== null && !capabilityRef(content.runtimeMode)) ||
    !strings(content.attachmentIds) ||
    !strings(content.rationale) ||
    typeof content.degradationReason !== 'string' ||
    !Array.isArray(content.artifacts) ||
    !content.artifacts.every(
      (item) =>
        record(item) &&
        choice(item.kind, ['matter', 'automation']) &&
        record(item.payload) &&
        typeof item.rationale === 'string'
    ) ||
    !record(content.preferences) ||
    content.preferences.permissionMode !== content.permissionMode ||
    typeof content.preferences.modelPreference !== 'string' ||
    !choice(content.preferences.thinkingEffort, ['low', 'standard', 'high']) ||
    !choice(content.preferences.speedPreference, ['fast', 'balanced', 'stable']) ||
    typeof content.compilationModelId !== 'string'
  )
    throw invalid();
  return value as unknown as EntryPlan;
}
