import { TaskDelegationManagement } from './task-delegation-management.js';
import {
  parseConnectorCapability,
  taskDraftCoversOperation,
  type TaskDraftProof,
  toolReviewApprovalPrefix
} from '@keeco/contracts';
// The one host library that still asks the plugin's rule a question instead of asking the
// plugin: whether a level asks for an effect, for an offer shown before the call and for
// the confirmation rechecked at the resource boundary.
import { modeRequiresToolApproval, toolPermissionRule } from '@keeco/plugins/permission-control';
import {
  applicationPolicyCapability,
  applicationCallDependencies,
  snapshotApplicationDependencyParent,
  snapshotApplicationMaintenanceParent,
  type ApplicationMaintenanceDependencyParent,
  type ApplicationDependencyInput,
  type ApplicationDependencyParent,
  applicationDomain,
  rememberApplicationDeclaration,
  isApplicationPermission,
  workspaceProjectPermission,
  type ApplicationWorkspaceTarget,
  isApplicationDispatch,
  type ApplicationPermissionPort
} from './application-permission-port.js';
import {
  assertSessionMaintenanceEvidenceScope,
  isSessionMaintenancePurpose,
  assertSessionMaintenanceRequestScope,
  type SessionMaintenanceEvidenceScope,
  type SessionMaintenanceSourceRequest
} from './session-maintenance-evidence.js';
import {
  personalDataOwnerId,
  personalDataOwnerRef,
  type PersonalDataOwner
} from '@keeco/identity/portable';
import {
  OfficeTaskPermissionEvidence,
  isOfficeFormat,
  officeTaskScopeSchema,
  officeTaskOperations,
  type OfficeTaskFormat,
  OFFICE_TASK_ENVELOPES,
  officeArguments,
  officeTaskOperation
} from './office-task-permission.js';
import { externalAgentNames, externalAgentProviderSchema } from '@keeco/contracts';
import type { AuthorizationBasisRef } from '@keeco/contracts';
import type { PgRunStore, ToolApprovalPolicy } from '@keeco/agent-runtime';
import {
  capabilityForBinding,
  capabilityForContexts,
  type SystemCapability,
  type SystemCapabilitySource
} from './system-capability-catalog.js';
import { workManagementIds } from '@keeco/plugins/work-management';
import { z } from 'zod';
import { parseInvocation } from '@keeco/office/portable';
import { newEntityId } from '@keeco/ids';
import type { AccountParticipationService, IdentityAuthentication } from '@keeco/identity';
import { permissionDigest, permissionSource } from '@keeco/plugin-permissions';
import { executionPolicy } from '@keeco/plugins/permission-control';
import { directoryCapabilityDefinitions } from '@keeco/plugins/directory/capabilities';
import { knowledgeCapabilityDefinitions } from '@keeco/plugins/knowledge/capabilities';
import {
  effectiveApprovalMode,
  runDeadlineAt,
  type RunRecord,
  type ExecutionPrincipal
} from '@keeco/agent-runtime/portable';
import type { Pool, PoolClient } from 'pg';
import {
  SESSION_CONVERSATION_TOOLS,
  SESSION_RESOURCE_TOOLS,
  SESSION_INTERNAL_TOOLS,
  isOfficeMetadataDiscovery
} from './session-internal-tools.js';
import { readSessionTaskLineage } from './session-task-lineage.js';
import { createSessionApprovalPolicy } from './session-tool-waivers.js';

export const ACCOUNT_CAPABILITY_EXECUTOR = 'account:agents';

const interactiveTaskSources: readonly ExecutionPrincipal['source'][] = [
  'trusted-local',
  'http-session',
  'ws-session',
  'http-device',
  'peer-device',
  'channel'
];

/** Enterprise membership is required by these operations, never by a display label. */
const isEnterpriseDirectoryCapability = (definition: { id: string }) =>
  definition.id === 'organization.people.search' || definition.id === 'organization.teams.search';

/** The canonical helpers live with the neutral builtin contracts. */
export { permissionDigest, permissionSource };

export const permissionScopeSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('resources'),
    recipient: z
      .strictObject({
        kind: z.enum(['agent', 'skill']),
        id: z.string(),
        revision: z.string(),
        inputDigest: z.string().regex(/^[a-f0-9]{64}$/),
        expiresAt: z.iso.datetime()
      })
      .optional(),
    taskRead: z
      .strictObject({
        resourceId: z.string().min(1),
        authorityDigest: z.string().regex(/^[a-f0-9]{64}$/),
        expiresAt: z.string().datetime()
      })
      .optional(),
    resourceGrantIds: z.array(z.uuidv7()).max(200).optional(),
    officeTask: officeTaskScopeSchema.optional(),
    browserPublicOpen: z.strictObject({ expiresAt: z.iso.datetime() }).optional(),
    /** Previewing catalogue themes does not authorize reading a document. */
    officeThemePreview: z.literal(true).optional(),
    contractDigests: z
      .array(z.string().regex(/^[a-f0-9]{64}$/))
      .max(200)
      .optional(),
    definitionDigest: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
    contextIds: z
      .array(z.string().min(1).max(200))
      .min(1)
      .max(200)
      .transform((ids) => [...new Set(ids)].sort())
  }),
  z.strictObject({
    kind: z.literal('call'),
    sessionId: z.string().min(1),
    argumentsDigest: z.string().regex(/^[a-f0-9]{64}$/),
    definitionDigest: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
    contextId: z.string().optional()
  })
]);
export type PermissionScope = z.infer<typeof permissionScopeSchema>;
export const capabilityDefinitions = [
  {
    id: 'external.registered.run',
    title: '委托已接入的智能体执行任务',
    description: '将本次会话中明确选定的文本任务提交给已登记的 A2A 或 ACP 智能体。',
    domain: '外部智能体',
    delegated: false
  },
  {
    id: 'external.codex.reconcile',
    title: '核对 Codex 任务状态',
    description: '查询本会话已绑定的外部任务，保留无法确认的结果，不重新执行。',
    domain: '外部智能体',
    delegated: false
  },
  {
    id: 'external.codex.status',
    title: '检查 Codex 连接',
    description: '检查桌面配置的 Codex 连接状态，不启动任务。',
    domain: '外部智能体',
    delegated: false
  },
  {
    id: 'external.codex.run',
    title: '委托 Codex 执行任务',
    description:
      '向 Codex 发送任务材料并使用其沙箱；不覆盖其全部本地读取权限，可能产生外部模型费用。',
    domain: '外部智能体',
    delegated: false
  },
  {
    id: 'external.claude-code.status',
    title: '检查 Claude Code 连接',
    description: '检查桌面 Claude Code 的安装、配置及支持范围，不启动任务。',
    domain: '外部智能体',
    delegated: false
  },
  {
    id: 'external.claude-code.run',
    title: '委托 Claude Code 执行任务',
    description:
      '发送明确的任务材料，允许独立任务目录内的读取及配置许可的文件编辑；命令执行关闭，可能产生外部模型费用。',
    domain: '外部智能体',
    delegated: false
  },
  {
    id: 'external.claude-code.reconcile',
    title: '检查 Claude Code 未知任务',
    description: '检查本会话的未知任务记录；不能确认的终态保持未知，不重新执行。',
    domain: '外部智能体',
    delegated: false
  },
  {
    id: 'external.opencode.status',
    title: '检查 OpenCode 连接',
    description: '检查桌面 OpenCode 安装、模型配置与隔离能力，不启动任务。',
    domain: '外部智能体',
    delegated: false
  },
  {
    id: 'external.opencode.run',
    title: '委托 OpenCode 执行任务',
    description: '通过 ACP 发送任务材料，在宿主隔离范围内执行；模型请求可能产生费用。',
    domain: '外部智能体',
    delegated: false
  },
  {
    id: 'external.opencode.reconcile',
    title: '检查 OpenCode 未知任务',
    description: '检查本会话未知任务记录，不把恢复会话当作终态查询，不重新执行。',
    domain: '外部智能体',
    delegated: false
  },
  {
    id: 'external.zcode.status',
    title: '检查连接 ZCode',
    description: '检查安装、模型配置和宿主隔离能力，不启动任务。',
    domain: '外部智能体',
    delegated: false
  },
  {
    id: 'external.zcode.run',
    title: '委托执行任务 ZCode',
    description:
      '在独立任务目录处理材料、写文件及修改代码；文件变更由 KeeCo 逐次审批，命令与越界访问不开放。模型请求可能产生费用。',
    domain: '外部智能体',
    delegated: false
  },
  {
    id: 'external.zcode.reconcile',
    title: '检查未知任务 ZCode',
    description: '只检查本会话未知任务记录，不重新执行。',
    domain: '外部智能体',
    delegated: false
  },
  {
    id: 'external.workbuddy.status',
    title: '检查连接 WorkBuddy',
    description: '检查安装、模型配置和宿主隔离能力，不启动任务。',
    domain: '外部智能体',
    delegated: false
  },
  {
    id: 'external.workbuddy.run',
    title: '委托执行任务 WorkBuddy',
    description:
      '通过 A2A 在独立任务目录写文件及修改代码；文件变更由 KeeCo 逐次审批，命令与越界访问不开放。模型请求可能产生费用。',
    domain: '外部智能体',
    delegated: false
  },
  {
    id: 'external.workbuddy.reconcile',
    title: '检查未知任务 WorkBuddy',
    description: '只检查本会话未知任务记录，不重新执行。',
    domain: '外部智能体',
    delegated: false
  },
  ...knowledgeCapabilityDefinitions,
  ...directoryCapabilityDefinitions,
  {
    id: 'workspace.files.write',
    title: '保存工作区文件',
    description: '在任务绑定的工作区中创建或保存文件，遵守文件访问权限与版本检查。',
    domain: '文件',
    delegated: false
  },
  {
    id: 'workspace.files.edit',
    title: '修改工作区文件',
    description: '修改任务绑定的工作区文件，遵守文件访问权限与版本检查。',
    domain: '文件',
    delegated: false
  },
  {
    id: 'project.process.run',
    title: '执行项目命令',
    description: '在任务绑定的项目环境中执行命令，遵守项目沙箱限制。',
    domain: '命令',
    delegated: false
  },
  {
    id: 'project.environment.prepare',
    title: '准备项目依赖',
    description:
      '按项目锁文件从公共 npm registry 下载并校验依赖包；不执行安装脚本，不上传项目源码。',
    domain: '命令',
    delegated: false
  }
] as const;
export type CapabilityId = (typeof capabilityDefinitions)[number]['id'];
export function capabilityDefinition(id: string) {
  return capabilityDefinitions.find((entry) => entry.id === id);
}
/** Historical system-wide executor key, also used to select all callers in audit views. */
export const SYSTEM_PERMISSION_KEY = 'system:keeco';
const RESOURCE_ACCESS_EXECUTOR = 'resource:access';
function permissionExecutorForAgent(capability: string) {
  const provider = /^external\.([^.]+)\./.exec(capability)?.[1];
  return provider && externalAgentProviderSchema.safeParse(provider).success ? provider : undefined;
}

function hasResourceAccessSetting(capability: string) {
  if (capability === 'computer.open') return true;
  const provider = permissionExecutorForAgent(capability);
  return !!provider && capability === `external.${provider}.run`;
}

export function permissionExecutor(run: RunRecord, capability?: string): string {
  const external = permissionExecutorForAgent(capability ?? '');
  if (external) return 'external:' + external;
  if (run.binding?.agentDebug)
    return `debug:${run.binding.agentDebug.agentId}:${run.binding.agentDebug.behaviorDigest}`;
  if (run.binding?.agent)
    return `agent:${run.binding.agent.agentId}:${run.binding.agent.installationId}`;
  return 'builtin:assistant';
}
function scopedTaskCapability(offer: PermissionOffer): string | undefined {
  if (offer.scope.kind !== 'resources') return undefined;
  if (offer.scope.recipient) return 'task.consult.' + permissionDigest(offer.scope.recipient);
  if (offer.scope.taskRead) return 'task.read.' + offer.scope.taskRead.authorityDigest;
  return undefined;
}

export function taskGrantCapability(offer: PermissionOffer): string {
  if (offer.scope.kind === 'resources' && offer.scope.officeTask) return 'office.create';
  return scopedTaskCapability(offer) ?? offer.capability;
}

function refusalSettingsRevision(offer: PermissionOffer, scopedCapability?: string): number {
  // A folder scope already incorporates the policy revisions of all member operations.
  return scopedCapability && offer.scope.kind === 'resources' && offer.scope.taskRead
    ? 0
    : (offer.settingsRevision ?? 0);
}
export function scopeCovers(grant: PermissionScope, wanted: PermissionScope): boolean {
  if (grant.kind === 'resources' && wanted.kind === 'resources')
    return (
      !grant.officeTask &&
      permissionDigest(grant.resourceGrantIds ?? []) ===
        permissionDigest(wanted.resourceGrantIds ?? []) &&
      permissionDigest(grant.recipient ?? null) === permissionDigest(wanted.recipient ?? null) &&
      (!grant.recipient || Date.parse(grant.recipient.expiresAt) > Date.now()) &&
      (!grant.browserPublicOpen ||
        (!!wanted.browserPublicOpen &&
          Date.parse(grant.browserPublicOpen.expiresAt) > Date.now())) &&
      !!grant.officeThemePreview === !!wanted.officeThemePreview &&
      (!wanted.contractDigests ||
        wanted.contractDigests.every((digest) => grant.contractDigests?.includes(digest))) &&
      (grant.taskRead || wanted.taskRead
        ? !!grant.taskRead &&
          !!wanted.taskRead &&
          grant.taskRead.resourceId === wanted.taskRead.resourceId &&
          grant.taskRead.authorityDigest === wanted.taskRead.authorityDigest &&
          grant.taskRead.expiresAt === wanted.taskRead.expiresAt &&
          Date.parse(grant.taskRead.expiresAt) > Date.now()
        : grant.definitionDigest === wanted.definitionDigest) &&
      wanted.contextIds.every((id) => grant.contextIds.includes(id))
    );
  return (
    grant.kind === 'call' &&
    wanted.kind === 'call' &&
    grant.sessionId === wanted.sessionId &&
    grant.argumentsDigest === wanted.argumentsDigest &&
    grant.definitionDigest === wanted.definitionDigest &&
    grant.contextId === wanted.contextId
  );
}

function taskScopeExpiry(run: RunRecord): string | undefined {
  const expiresAt = Math.min(runDeadlineAt(run) ?? Infinity, run.createdAt.getTime() + 86400000);
  return expiresAt > Date.now() ? new Date(expiresAt).toISOString() : undefined;
}

export interface CapabilityAuthorization {
  id: string;
  executorKey: string;
  capability: string;
  scope: PermissionScope;
  revision: number;
  revokedAt: string | null;
  createdAt: string;
  sourceRunId: string | null;
}
export interface PermissionOffer {
  capability: string;
  title: string;
  executorKey: string;
  scope: PermissionScope;
  scopeLabel: string;
  /** Retained in the offer digest used by existing approval records. */
  canRemember: boolean;
  canAllowTask?: boolean;
  taskScope?: { title: string; expiresAt: string };
  confirmationRequired?: boolean;
  requiresConfirmation?: boolean;
  settingsRevision?: number;
  /** Current top-level registration supplies this operation. */
  providerEnabled?: boolean;
}

export interface CapabilityAuthorizationScope {
  contextIds: string[];
  definitionDigest?: string;
  contractDigests?: string[];
}
function instanceContractDigest(
  instance: NonNullable<SystemCapability['instances']>[number]
): string {
  const { scope, schema } = instance;
  return permissionDigest({
    tenantId: scope.tenantId,
    contextId: scope.principal?.subjectId,
    schema
  });
}

/** Owners may materialize schema defaults before revalidating a call. Compare
 * the two inputs under the same registered schema, never ignore supplied keys. */
function permissionArguments(value: unknown, schema: unknown, depth = 0): unknown {
  if (depth > 32 || !schema || typeof schema !== 'object' || Array.isArray(schema)) return value;
  const shape = schema as Record<string, unknown>;
  if (value === undefined && Object.hasOwn(shape, 'default')) return shape.default;
  if (Array.isArray(value))
    return value.map((entry) => permissionArguments(entry, shape.items, depth + 1));
  if (!value || typeof value !== 'object') return value;
  const output = { ...(value as Record<string, unknown>) };
  if (shape.properties && typeof shape.properties === 'object' && !Array.isArray(shape.properties))
    for (const [key, child] of Object.entries(shape.properties)) {
      const normalized = permissionArguments(output[key], child, depth + 1);
      if (normalized !== undefined) output[key] = normalized;
    }
  return output;
}
/** An offer applies only to the current registered contracts. */
export function authorizationCoversDefinition(
  scope:
    | { contractDigests?: string[] | undefined; definitionDigest?: string | undefined }
    | null
    | undefined,
  definition: { schema?: unknown; instances?: SystemCapability['instances'] }
): boolean {
  if (!scope) return false;
  if (definition.instances?.length && scope.contractDigests)
    return definition.instances.every((instance) =>
      scope.contractDigests!.includes(instanceContractDigest(instance))
    );
  return (
    !('schema' in definition) || scope.definitionDigest === permissionDigest(definition.schema)
  );
}

export type CapabilitySettingMode = 'unset' | 'allow' | 'deny';

export interface ToolPermissionDecision {
  id: string;
  runId: string;
  sessionId: string | null;
  callId: string;
  capability: string;
  executorKey: string;
  mode: import('@keeco/contracts').ToolApprovalMode;
  rule: import('@keeco/harness/runtime/tools').ToolDecisionRule;
  decision: 'allow' | 'ask' | 'deny';
  createdAt: string;
}

export interface CapabilityAuthorizationRecord {
  id: string;
  runId: string;
  callId: string;
  capability: string;
  executorKey: string;
  basis: 'task-full-access';
  revision: number;
  createdAt: string;
}

export interface CapabilityRefusal {
  id: string;
  runId: string;
  executorKey: string;
  capability: string;
  settingsRevision: number;
  policyRevision: number;
  callId: string;
}
export interface CapabilityRejectionInput {
  run: RunRecord;
  callId: string;
  digest: string;
  principal: ExecutionPrincipal;
  refusal: (
    run: RunRecord,
    tool: string,
    args: Record<string, unknown>
  ) => Promise<CapabilityRefusal | null>;
}

/** Persistence boundary shared by personal-local and managed authorization. */
type SessionFolderActor = { tenantId: string; userId: string };
export interface CapabilityPermissionStorage {
  sessionFolder?:
    ((actor: SessionFolderActor, sessionId: string) => Promise<string | null>) | undefined;
  officeTasks?: OfficeTaskPermissionEvidence;
  /** Trusted host adapter for other private draft resource owners. */
  taskDraftProof?(
    run: RunRecord,
    capability: string,
    args: Record<string, unknown>,
    completion?: import('./office-task-permission.js').OfficeTaskCompletion
  ): Promise<TaskDraftProof | null>;
  taskDelegations?: TaskDelegationManagement;
  sessionTaskLineage?(run: RunRecord): Promise<RunRecord[]>;
  reject?(input: CapabilityRejectionInput): Promise<void>;
  automationConsent?(run: RunRecord): Promise<{ input: unknown; prepared: unknown } | null>;
  recordToolDecision?(
    owner: string,
    evidence: string,
    decision: ToolPermissionDecision
  ): Promise<void>;
  toolDecisions?(
    owner: string,
    executor: string | null,
    before?: string,
    sessionId?: string
  ): Promise<ToolPermissionDecision[]>;
  recordBasis?(subjectId: string, record: CapabilityAuthorizationRecord): Promise<void>;
  records?(subjectId: string, executorKey: string): Promise<CapabilityAuthorizationRecord[]>;
  refused?(
    runId: string,
    executorKey: string,
    capability: string,
    settingsRevision: number
  ): Promise<boolean>;
  refuse?(input: {
    id: string;
    runId: string;
    executorKey: string;
    capability: string;
    settingsRevision: number;
    policyRevision: number;
    callId: string;
  }): Promise<void>;
  approveTask?(input: {
    run: RunRecord;
    callId: string;
    digest: string;
    principal: ExecutionPrincipal;
    offerDigest: string;
    offer: (
      run: RunRecord,
      tool: string,
      args: Record<string, unknown>
    ) => Promise<PermissionOffer | null>;
  }): Promise<{ id: string; revision: number }>;
  taskGrant?(
    runId: string,
    executorKey: string,
    capability: string
  ): Promise<{
    scope: PermissionScope;
    settingsRevision: number;
    policyRevision: number;
  } | null>;
  grantDecision?(runId: string, callId: string): Promise<boolean>;
  approvedCall?(
    runId: string,
    callId: string
  ): Promise<{
    tool: string;
    args: Record<string, unknown>;
    decidedBy: string | null;
    /** A run-store call approval; only the run's own principal counts, never a tool review. */
    ledger?: 'call';
  } | null>;
  identity(
    source: IdentityAuthentication
  ): Promise<PersonalDataOwner & { contexts: import('@keeco/identity').AccountWorkContext[] }>;
  settings(
    subjectId: string,
    ids: string[],
    executorKey?: string
  ): Promise<
    {
      capability: string;
      enabled: boolean;
      mode?: CapabilitySettingMode | null;
      revision: number;
      authorization_scope: CapabilityAuthorizationScope | null;
      migrated_from?: string | null;
    }[]
  >;
  resourceAccess(
    ids: string[],
    tenants: string[],
    accountId: string,
    run?: RunRecord
  ): Promise<
    { capability: string; tenantId: string; grantId?: string; requiresConfirmation?: boolean }[]
  >;
  updateSettings(
    subjectId: string,
    updates: { capability: string; revision: number; scope: CapabilityAuthorizationScope | null }[],
    enabled: boolean,
    verify: () => void | Promise<void>,
    mode?: CapabilitySettingMode,
    executorKey?: string
  ): Promise<{ changes: { capability: string; enabled: boolean; revision: number }[] }>;
  executors(tenants: string[]): Promise<{ key: string; name: string }[]>;
  list(subjectId: string): Promise<CapabilityAuthorization[]>;
  getRun(id: string): Promise<RunRecord | null>;
}

/** One account authority for proactive grants, runtime checks and remembered approvals.
 * Existing resource owners and call approval ledgers retain their responsibilities. */
export interface ManagedCapabilityAuthority {
  taskDraftProof?(
    pool: Pool,
    run: RunRecord,
    capability: string,
    args: Record<string, unknown>,
    completion?: import('./office-task-permission.js').OfficeTaskCompletion
  ): Promise<TaskDraftProof | null>;
  sessionOwnership?(pool: Pool): ToolApprovalPolicy;
  sessionFolder?(pool: Pool, actor: SessionFolderActor, sessionId: string): Promise<string | null>;
  isWebApplicationTool?: (capability: string) => boolean;
  webApplicationMode?: typeof import('./web-application-call.js').webApplicationMode;
  webApplicationCall?: typeof import('./web-application-call.js').webApplicationCall;
  participation(pool: Pool): AccountParticipationService;
  /** The account host's permission records, on the same connection or transaction as `pool`. */
  storage(pool: Pool): CapabilityPermissionStorage;
  runs(pool: Pool): PgRunStore;
  /** The transaction client the run store holds the Run in, or null outside one. */
  transactionClient?(pool: Pool): PoolClient | null;
}

export interface CapabilityAvailabilitySource {
  refresh(capabilities?: readonly string[]): Promise<void>;
}

function resourceScope(contexts: { id: string; grantId?: string | undefined }[]) {
  const resourceGrantIds = contexts.flatMap((c) => (c.grantId ? [c.grantId] : [])).sort();
  return {
    contextIds: contexts.map((c) => c.id).sort(),
    ...(resourceGrantIds.length ? { resourceGrantIds } : {})
  };
}

function contextGrantAuthority(
  context: Awaited<ReturnType<CapabilityPermissions['contexts']>>['contexts'][number]
) {
  return {
    id: context.id,
    tenantId: context.tenantId,
    kind: context.kind,
    ...(context.grantId ? { grantId: context.grantId } : {}),
    canRemember: context.canRemember,
    requiresConfirmation: context.requiresConfirmation
  };
}

export function retiredApplicationCall(capability: string, run?: RunRecord | null) {
  if (isApplicationDispatch(capability)) return true;
  const pin = run?.binding?.tools?.find((tool) => tool.capability === capability);
  return !!(pin?.application || pin?.applicationAgent);
}

const defaultSessionToolWaivers = createSessionApprovalPolicy({});

export class CapabilityPermissions {
  private localSessionOwnership?: ToolApprovalPolicy;
  private applications?: ApplicationPermissionPort;
  private applicationSettings?: Pick<ApplicationPermissionPort, 'policyFor' | 'policyKey'>;

  bindSessionOwnership(policy: ToolApprovalPolicy) {
    if (this.localSessionOwnership) throw new Error('session_ownership_already_bound');
    this.localSessionOwnership = policy;
  }
  attachApplicationSettings(settings: Pick<ApplicationPermissionPort, 'policyFor' | 'policyKey'>) {
    if (this.applicationSettings) throw new Error('application_settings_already_attached');
    this.applicationSettings = settings;
  }
  applicationPolicyKey(capability: string) {
    return this.applicationSettings?.policyKey?.(capability);
  }
  applicationPolicyCapability(capability: string, args?: Record<string, unknown>) {
    return this.applicationPolicyKey(capability)
      ? applicationPolicyCapability(capability, args)
      : capability;
  }
  private isApplicationCapability(capability: string) {
    if (workspaceProjectPermission(capability)) return true;
    return (
      isApplicationPermission(capability) &&
      (!['documents', 'meeting', 'sessions', 'computer'].includes(
        applicationDomain(capability) ?? ''
      ) ||
        !!this.applicationPolicyKey(capability))
    );
  }
  usesProviderAvailability(capability: string, run?: RunRecord) {
    // Connector preparation and dispatch authorize the account and operation.
    // The shared approval policy still checks the operation's effect.
    if (parseConnectorCapability(capability)) return true;
    const definition = this.definition(capability, run);
    const operation = definition && 'operation' in definition ? definition.operation : undefined;
    const pin = run?.binding?.tools.find(
      (tool) =>
        tool.capability === definition?.capability &&
        (!operation || tool.operations.includes(operation))
    );
    return Boolean(
      pin?.plugin ||
      pin?.component ||
      pin?.cordis ||
      this.applicationPolicyKey(capability) ||
      (this.managedPool && this.managed?.isWebApplicationTool?.(capability)) ||
      (this.managedPool &&
        ['computer.open', 'computer.observe', 'computer.act', 'computer.close'].includes(
          capability
        )) ||
      permissionExecutorForAgent(capability) ||
      definition?.instances?.length ||
      (definition &&
        'provider' in definition &&
        definition.provider?.kind === 'plugin' &&
        (!run || !!pin))
    );
  }

  async applicationPolicy(source: IdentityAuthentication, itemId: string) {
    const identity = await this.identity(source);
    const policy = this.applicationSettings?.policyFor?.(identity.subjectId, itemId);
    if (!policy) throw new Error('application_policy_unavailable');
    return policy;
  }
  /** External effects cannot be rolled back with a DB transaction. The host must
   * compare this original policy snapshot again immediately before submit and publication. */
  async assertApplicationPolicy(source: IdentityAuthentication, capability: string) {
    capability = this.applicationPolicyCapability(capability);
    const key = this.applicationPolicyKey(capability);
    if (!key) throw new Error('application_policy_unavailable');
    const { subjectId } = await this.identity(source);
    return { subjectId, key };
  }
  async withApplicationPolicy<T>(
    source: IdentityAuthentication,
    capability: string,
    task: () => Promise<T>
  ): Promise<T> {
    capability = this.applicationPolicyCapability(capability);
    const key = this.applicationPolicyKey(capability);
    if (!key) throw new Error('application_policy_unavailable');
    await this.identity(source);
    return task();
  }
  /** The domain owns BEGIN/COMMIT/ROLLBACK and must write through this same client.
   * This only fences application policy; resource admission remains the domain's responsibility. */
  async withApplicationPolicyOn<T>(
    source: IdentityAuthentication,
    capability: string,
    client: PoolClient,
    task: (client: PoolClient) => Promise<T>,
    // Web catalog identities are account-scoped; resolve them from the trusted source per request.
    accountApplication?: { accountId: string; itemId: string }
  ): Promise<T> {
    if (!this.managedPool) throw new Error('managed_authorization_storage_required');
    if (
      accountApplication &&
      (typeof source === 'string' || source.accountId !== accountApplication.accountId)
    )
      throw new Error('application_policy_owner_changed');
    capability = this.applicationPolicyCapability(capability);
    const resolveKey = () => {
      const attached = this.applicationPolicyKey(capability);
      if (!accountApplication) return attached;
      const accountKey = `application:${accountApplication.itemId}`;
      if (attached && attached !== accountKey) throw new Error('application_policy_changed');
      return accountKey;
    };
    const key = resolveKey();
    if (!key) throw new Error('application_policy_unavailable');
    const view = this.transactionView(client);
    // The original account/session authority is locked on the domain client.
    // Never borrow another connection while it holds authorization locks.
    await view.participation.lockAuthorizationContexts(source, [], client);
    await view.identity(source);
    return task(client);
  }
  attachApplications(authority: ApplicationPermissionPort) {
    if (this.applications) throw new Error('application_authority_already_attached');
    this.attachApplicationSettings(authority);
    this.applications = authority;
  }
  private applicationDependencies(
    run: RunRecord,
    capability: string,
    args: Record<string, unknown>
  ) {
    return (
      this.applications?.dependencies?.(run, capability, args) ??
      Promise.resolve(applicationCallDependencies(capability, args))
    );
  }
  /** Original source read interval, separate from model IO and usage settlement. */
  async withApplicationCallDependencies<T>(
    run: RunRecord,
    parent: ApplicationDependencyParent,
    task: () => Promise<T>
  ): Promise<T> {
    const historical = parent.origin.kind === 'historical';
    if (historical) {
      run = structuredClone(run);
      parent = snapshotApplicationDependencyParent(parent);
    }
    const definition = this.definition(parent.capability, run);
    const offer = await this.offer(run, parent.capability, parent.arguments);
    if (
      !definition?.registered ||
      !('schema' in definition) ||
      !offer ||
      !this.applications?.withDependencies
    )
      throw new Error('application_dependency_declaration_required');
    return this.applications.withDependencies(
      run,
      parent,
      definition as SystemCapability,
      offer,
      async () => {
        const check = async () => {
          for (const dependency of await this.applicationDependencies(
            run,
            parent.capability,
            parent.arguments
          ))
            await this.assertApplicationDependency(
              run,
              parent,
              dependency.capability,
              dependency.arguments
            );
        };
        await check();
        const value = await task();
        // Historical bytes are disclosed under today's dependency grants,
        // including changes while the original resource owner was reading.
        if (historical) await check();
        return value;
      }
    );
  }
  /** Maintenance resolves the current provider and resource scope before accessing retained sources. */
  private async explicitMaintenancePermission(
    request: SessionMaintenanceSourceRequest,
    capability: string,
    args: Record<string, unknown>
  ): Promise<ApplicationDependencyInput> {
    const principal = request.principal;
    if (
      !isSessionMaintenancePurpose(request.purpose) ||
      principal.subject.kind !== 'user' ||
      principal.peerAccess ||
      !this.isApplicationCapability(capability)
    )
      throw new Error('application_maintenance_permission_required');
    await this.refreshAvailability([capability]);
    const definition = this.definition(capability);
    if (
      !definition?.registered ||
      !('schema' in definition) ||
      definition.instances ||
      (definition.tenantId && definition.tenantId !== principal.tenantId)
    )
      throw new Error('application_maintenance_permission_required');
    const source = permissionSource(principal);
    const context = await this.contexts(
      source,
      capability,
      'builtin:assistant',
      undefined,
      !this.usesProviderAvailability(capability)
    );
    const relevant = definition.delegated
      ? context.contexts.filter(
          (c) => !isEnterpriseDirectoryCapability(definition) || c.kind !== 'personal'
        )
      : context.contexts.filter((c) => c.tenantId === principal.tenantId);
    if (!relevant.length || relevant.some((c) => c.requiresConfirmation))
      throw new Error('application_maintenance_permission_required');
    const offer: PermissionOffer = {
      capability,
      title: definition.title,
      executorKey: 'builtin:assistant',
      scope: {
        kind: 'resources',
        ...resourceScope(relevant),
        definitionDigest: permissionDigest(definition.schema)
      },
      scopeLabel: relevant.map((c) => c.name).join('、'),
      canRemember: false,
      requiresConfirmation: false,
      settingsRevision: context.settingsRevision
    };
    if (!(await this.allowsCurrent(source, offer, undefined, args, undefined, true)))
      throw new Error('application_maintenance_permission_required');
    return { definition: definition as SystemCapability, arguments: args, offer };
  }

  /** Source enumeration checks explicit current access before the original
   * declaration owner bounds the selected paths. This does not declare or execute a call. */
  async assertApplicationMaintenanceSourcePermission(
    request: SessionMaintenanceSourceRequest,
    sourceScope: SessionMaintenanceEvidenceScope,
    capability: string,
    args: Record<string, unknown>
  ): Promise<PermissionOffer> {
    request = structuredClone(request);
    args = structuredClone(args);
    assertSessionMaintenanceRequestScope(sourceScope, request);
    const result = await this.explicitMaintenancePermission(request, capability, args);
    if (
      this.usesProviderAvailability(capability) &&
      !(await this.applications?.maintenanceProviderEnabled?.(request, capability))
    )
      throw new Error('application_maintenance_permission_required');
    assertSessionMaintenanceRequestScope(sourceScope, request);
    return structuredClone(result.offer);
  }

  async withApplicationMaintenanceDependencies<T>(
    request: SessionMaintenanceSourceRequest,
    parent: ApplicationMaintenanceDependencyParent,
    task: () => Promise<T>
  ): Promise<T> {
    request = structuredClone(request);
    parent = snapshotApplicationMaintenanceParent(parent);
    const scope = () =>
      assertSessionMaintenanceEvidenceScope(parent.sourceScope, request, parent.source);
    scope();
    if (
      !this.applications?.withMaintenanceDependencies ||
      !this.applications.maintenanceDependencies
    )
      throw new Error('application_maintenance_declaration_required');
    const current = await this.explicitMaintenancePermission(
      request,
      parent.capability,
      parent.arguments
    );
    scope();
    const checked: ApplicationDependencyInput[] = [current];
    const value = await this.applications.withMaintenanceDependencies(
      structuredClone(request),
      snapshotApplicationMaintenanceParent(parent),
      structuredClone(current.definition),
      structuredClone(current.offer),
      async () => {
        scope();
        for (const dependency of await this.applications!.maintenanceDependencies!(
          request,
          parent
        )) {
          await this.assertApplicationMaintenanceDependency(
            request,
            parent,
            dependency.capability,
            dependency.arguments
          );
          checked.push(
            await this.explicitMaintenancePermission(
              request,
              dependency.capability,
              dependency.arguments
            )
          );
        }
        scope();
        return task();
      }
    );
    // The original store closes the consumer lifetime before these asynchronous
    // tail checks. Detached reads cannot inherit the final permission-validation interval.
    for (const previous of checked) {
      const fresh = await this.explicitMaintenancePermission(
        request,
        previous.definition.id,
        previous.arguments
      );
      if (permissionDigest(fresh) !== permissionDigest(previous))
        throw new Error('application_maintenance_permission_required');
    }
    scope();
    return value;
  }

  async assertApplicationMaintenanceDependency(
    request: SessionMaintenanceSourceRequest,
    parent: ApplicationMaintenanceDependencyParent,
    capability: string,
    args: Record<string, unknown>
  ): Promise<PermissionOffer> {
    request = structuredClone(request);
    parent = snapshotApplicationMaintenanceParent(parent);
    args = structuredClone(args);
    const scope = () =>
      assertSessionMaintenanceEvidenceScope(parent.sourceScope, request, parent.source);
    scope();
    const expected = await this.applications?.maintenanceDependencies?.(request, parent);
    if (
      !expected?.some(
        (d) =>
          d.capability === capability && permissionDigest(d.arguments) === permissionDigest(args)
      )
    )
      throw new Error('application_maintenance_declaration_required');
    const current = await this.explicitMaintenancePermission(
      request,
      parent.capability,
      parent.arguments
    );
    const dependency = await this.explicitMaintenancePermission(request, capability, args);
    if (
      !(await this.applications?.matchesMaintenanceDependency?.(
        request,
        parent,
        current.definition,
        current.offer,
        dependency
      ))
    )
      throw new Error('application_maintenance_declaration_required');
    scope();
    return dependency.offer;
  }

  async declareApplicationCall(
    reference: import('@keeco/contracts').NativeToolPreparationReference | undefined,
    run: RunRecord,
    capability: string,
    args: Record<string, unknown>,
    offer: PermissionOffer
  ) {
    if (retiredApplicationCall(capability, run)) throw new Error('retired_application_binding');
    if (!this.isApplicationCapability(capability)) return;
    const definition = this.definition(capability, run);
    if (
      !this.applications &&
      reference &&
      this.managedPool &&
      (await this.managed?.webApplicationCall?.(this.managedPool, {
        run,
        capability,
        args,
        preparation: reference
      }))
    )
      return;
    if (!reference || !this.applications || !definition || !('schema' in definition))
      throw new Error('application_call_declaration_required');
    const dependencies: ApplicationDependencyInput[] = [];
    for (const dependency of await this.applicationDependencies(run, capability, args)) {
      dependencies.push(
        await this.explicitApplicationDependency(run, dependency.capability, dependency.arguments)
      );
    }
    const declaration = await this.applications.declare(
      reference,
      run,
      definition as SystemCapability,
      args,
      offer,
      dependencies
    );
    rememberApplicationDeclaration(reference, declaration);
  }

  private async explicitApplicationDependency(
    run: RunRecord,
    capability: string,
    args: Record<string, unknown>
  ): Promise<ApplicationDependencyInput> {
    // A caller's RunRecord may predate a task authorization revocation.
    const stored = this.storage ? await this.storage.getRun(run.id) : null;
    const live = this.storage
      ? stored
      : (
          await this.pool.query(
            'SELECT status,barrier,input,approval_policy AS "approvalPolicy" FROM agent_runs WHERE id=$1',
            [run.id]
          )
        ).rows[0];
    if (!live || live.status !== 'running' || live.barrier.active)
      throw new Error('application_dependency_permission_required');
    run = { ...run, input: live.input, approvalPolicy: live.approvalPolicy ?? undefined };
    const definition = this.definition(capability, run);
    const offer = await this.offer(run, capability, args);
    if (
      !definition?.registered ||
      !('schema' in definition) ||
      !offer ||
      offer.requiresConfirmation ||
      !run.input.principal ||
      !(await this.allowsCurrent(
        permissionSource(run.input.principal),
        offer,
        run,
        args,
        undefined,
        true
      ))
    )
      throw new Error('application_dependency_permission_required');
    return { definition: definition as SystemCapability, arguments: args, offer };
  }

  /** A dependency is authorized through its original parent call, never a synthetic tool call. */
  async assertApplicationDependency(
    run: RunRecord,
    parent: ApplicationDependencyParent,
    capability: string,
    args: Record<string, unknown>
  ): Promise<PermissionOffer> {
    const expected = await this.applicationDependencies(run, parent.capability, parent.arguments);
    if (
      !expected.some(
        (d) =>
          d.capability === capability && permissionDigest(d.arguments) === permissionDigest(args)
      )
    )
      throw new Error('application_dependency_declaration_required');
    const definition = this.definition(parent.capability, run);
    const offer = await this.offer(run, parent.capability, parent.arguments);
    const dependency = await this.explicitApplicationDependency(run, capability, args);
    if (
      !definition?.registered ||
      !('schema' in definition) ||
      !offer ||
      !(await this.applications?.matchesDependency?.(
        run,
        parent,
        definition as SystemCapability,
        offer,
        dependency
      ))
    )
      throw new Error('application_dependency_declaration_required');
    return dependency.offer;
  }

  private readonly managedPool?: Pool;
  private readonly storage?: CapabilityPermissionStorage;
  private readonly managedParticipation?: AccountParticipationService;
  private readonly managedStorage?: CapabilityPermissionStorage;
  private get recordStore(): CapabilityPermissionStorage {
    const records = this.storage ?? this.managedStorage;
    if (!records) throw new Error('managed_authorization_storage_required');
    return records;
  }
  get participation(): AccountParticipationService {
    if (!this.managedParticipation) throw new Error('managed_authorization_storage_required');
    return this.managedParticipation;
  }
  get pool(): Pool {
    if (!this.managedPool) throw new Error('managed_authorization_storage_required');
    return this.managedPool;
  }
  constructor(
    storage: Pool | CapabilityPermissionStorage,
    readonly catalog?: SystemCapabilitySource,
    private readonly managed?: ManagedCapabilityAuthority,
    private readonly availability?: CapabilityAvailabilitySource
  ) {
    if ('identity' in storage) this.storage = storage;
    else {
      this.managedPool = storage;
      if (!managed) throw new Error('managed_authorization_storage_required');
      this.managedParticipation = managed.participation(storage);
      this.managedStorage = managed.storage(storage);
    }
  }

  private async verifyPolicyEvents(
    client: PoolClient,
    subjectId: string,
    executorKey: string,
    events: readonly { id: string; capability: string; basis: readonly AuthorizationBasisRef[] }[]
  ) {
    const stored = await client.query(
      'SELECT id,capability,policy_basis FROM account_capability_setting_events WHERE owner_id=$1 AND executor_key=$2 AND id=ANY($3::text[])',
      [subjectId, executorKey, events.map((event) => event.id)]
    );
    if (
      stored.rows.length !== events.length ||
      events.some((event) => {
        const row = stored.rows.find((value) => value.id === event.id);
        return (
          !row ||
          row.capability !== event.capability ||
          permissionDigest(row.policy_basis) !== permissionDigest(event.basis)
        );
      })
    )
      throw new Error('policy_evidence_changed');
  }

  private taskDelegations() {
    return this.storage
      ? this.storage.taskDelegations
      : new TaskDelegationManagement((sql, params) => this.pool.query(sql, params));
  }
  async revokeTaskDelegation(source: IdentityAuthentication, id: string, sourceCallId: string) {
    const management = this.taskDelegations();
    if (!management) throw new Error('task_authorization_unavailable');
    return management.revoke((await this.identity(source)).contexts, id, sourceCallId);
  }

  private officeTasks() {
    return this.storage
      ? this.storage.officeTasks
      : new OfficeTaskPermissionEvidence(
          (sql, params) => this.pool.query(sql, params),
          this.managed!.runs(this.pool)
        );
  }

  async revokeOfficeTask(source: IdentityAuthentication, id: string) {
    const evidence = this.officeTasks();
    if (!evidence) throw new Error('task_authorization_unavailable');
    await evidence.revoke(id, (await this.identity(source)).contexts);
  }

  async officeTaskConfirmations(source: IdentityAuthentication, executorKey: string) {
    const grants =
      (await this.officeTasks()?.list(
        (await this.identity(source)).contexts,
        executorKey === SYSTEM_PERMISSION_KEY ? null : executorKey
      )) ?? [];
    return grants.map((grant) => ({
      id: grant.id,
      runId: grant.runId,
      title: grant.scope.officeTask!.title,
      format: grant.scope.officeTask!.format ?? 'pptx',
      expiresAt: grant.scope.officeTask!.expiresAt,
      revokedAt: grant.scope.officeTask!.revokedAt
    }));
  }

  /** All entry points use this task-scope decision after current resource authorization. */
  async taskCoversOperation(
    run: RunRecord,
    offer: PermissionOffer,
    args: Record<string, unknown>,
    completion?: import('./office-task-permission.js').OfficeTaskCompletion
  ): Promise<boolean> {
    if (
      parseConnectorCapability(offer.capability) ||
      offer.requiresConfirmation ||
      run.status !== 'running' ||
      run.barrier.active ||
      !['on_demand', 'on_risk'].includes(effectiveApprovalMode(run) ?? '')
    )
      return false;
    if (await this.matchesTaskGrant(run, offer, args)) return true;
    if (await this.officeTaskAllows(run, offer.capability, args, completion)) return true;
    const proof =
      (await (this.storage
        ? this.storage.taskDraftProof?.(run, offer.capability, args, completion)
        : this.managed?.taskDraftProof?.(this.pool, run, offer.capability, args, completion))) ??
      (await this.officeTasks()?.draftProof(run, offer.capability, args, completion));
    return !!proof && taskDraftCoversOperation(proof);
  }

  async officeTaskAllows(
    run: RunRecord,
    capability: string,
    args: Record<string, unknown>,
    completion?: import('./office-task-permission.js').OfficeTaskCompletion
  ): Promise<boolean> {
    const operation = officeTaskOperation(capability, args),
      evidence = this.officeTasks();
    if (
      !operation ||
      operation === 'create' ||
      !['on_demand', 'on_risk'].includes(effectiveApprovalMode(run) ?? '') ||
      !evidence
    )
      return false;
    const documentId = officeArguments(args).documentId;
    if (operation !== 'open' && typeof documentId !== 'string') return false;
    const lineage = await evidence.lineage(run),
      executor = permissionExecutor(run, capability);
    if (
      !lineage.length ||
      lineage.some((prior) => permissionExecutor(prior, capability) !== executor)
    )
      return false;
    for (const prior of lineage)
      for (const grant of await evidence.grants(prior.id, executor)) {
        const scope = grant.scope.officeTask;
        if (
          !scope ||
          scope.revokedAt ||
          Date.parse(scope.expiresAt) <= Date.now() ||
          !Number.isFinite(Date.parse(scope.expiresAt))
        )
          continue;
        // Recheck the current resource policy and tool contracts before using a document grant.
        const format = scope.format ?? 'pptx';
        if (!(officeTaskOperations(format, scope.version) as readonly string[]).includes(operation))
          continue;
        const current = await this.officeTaskActions(run, format, scope.version);
        if (!current || permissionDigest(current) !== permissionDigest(scope.actions)) continue;
        const target =
          operation === 'open'
            ? await evidence.importedDocument(grant, run, officeArguments(args).attachmentId)
            : documentId;
        if (typeof target !== 'string') continue;
        if (operation === 'open' && completion) {
          const value = completion.result.value ?? completion.result;
          const result =
            value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
          const head = await evidence.documentHead(run, target);
          if (
            completion.runId !== run.id ||
            completion.capability !== capability ||
            !head ||
            result.documentId !== target ||
            result.format !== format ||
            result.version !== head.version ||
            typeof result.digest !== 'string' ||
            result.digest.replace(/^sha256:/, '') !== head.digest.replace(/^sha256:/, '')
          )
            continue;
        }
        if (
          await evidence.documentCovered(
            grant,
            lineage,
            target,
            operation === 'open' ? undefined : completion
          )
        )
          return true;
      }
    return false;
  }

  private async officeTaskActions(run: RunRecord, format: OfficeTaskFormat, version = 2) {
    const principal = run.input.principal;
    if (!principal) return null;
    const ids = [
      ...officeTaskOperations(format, version).map((operation) => `office.${operation}`),
      ...OFFICE_TASK_ENVELOPES.filter((id) => this.definition(id, run)?.registered)
    ];
    await this.refreshAvailability(ids);
    const contexts = await this.contextsFor(
      permissionSource(principal),
      ids,
      permissionExecutor(run),
      run
    );
    const actions: import('./office-task-permission.js').OfficeTaskScope['actions'] = {};
    for (const id of ids) {
      const context = contexts.capabilities.get(id)!;
      const offer = this.offerFromContext(run, id, {}, context);
      if (!offer || offer.requiresConfirmation) return null;
      actions[id] = {
        settingsRevision: offer.settingsRevision ?? 0,
        scopeDigest: permissionDigest(offer.scope),
        policyDigest: permissionDigest(
          context.contexts.map((c) => ({
            id: c.id,
            tenantId: c.tenantId,
            requiresConfirmation: c.requiresConfirmation,
            canRemember: c.canRemember
          }))
        )
      };
    }
    return actions;
  }

  async refreshAvailability(capabilities?: readonly string[]): Promise<void> {
    await this.availability?.refresh(capabilities);
  }

  async recordDelegation(
    run: RunRecord,
    offer: PermissionOffer,
    callId: string,
    args?: Record<string, unknown>
  ) {
    if (
      !run.input.principal ||
      offer.providerEnabled ||
      offer.requiresConfirmation ||
      effectiveApprovalMode(run) !== 'full_access' ||
      !(await this.allowsTaskDelegation(
        run,
        offer,
        args,
        callId.startsWith('tool:') ? callId : `tool:${callId}`
      ))
    )
      return;
    const { subjectId } = await this.identity(permissionSource(run.input.principal));
    const record: CapabilityAuthorizationRecord = {
      id: newEntityId(),
      runId: run.id,
      callId,
      capability: offer.capability,
      executorKey: offer.executorKey,
      basis: 'task-full-access',
      revision: run.approvalPolicy?.revision ?? 0,
      createdAt: new Date().toISOString()
    };
    await this.recordStore.recordBasis?.(subjectId, record);
  }

  async recordToolDecision(
    run: RunRecord,
    callId: string,
    capability: string,
    rule: ToolPermissionDecision['rule'],
    decision: ToolPermissionDecision['decision'],
    authority: string
  ) {
    const principal = run.input.principal;
    if (!principal || principal.subject.kind !== 'user') return;
    const { subjectId } = await this.identity(permissionSource(principal));
    const row: ToolPermissionDecision = {
      id: newEntityId(),
      runId: run.id,
      sessionId: run.input.sessionContext?.sessionId ?? null,
      callId,
      capability,
      executorKey: permissionExecutor(run, capability),
      mode: effectiveApprovalMode(run) ?? 'on_demand',
      rule,
      decision,
      createdAt: new Date().toISOString()
    };
    // Dispatch rechecks may observe identical facts several times for one call.
    const evidence = permissionDigest([
      run.leaseGeneration,
      capability,
      row.mode,
      rule,
      decision,
      authority
    ]);
    return this.recordStore.recordToolDecision?.(subjectId, evidence, row);
  }

  async decisionHistory(source: IdentityAuthentication, before?: string, sessionId?: string) {
    const { subjectId } = await this.identity(source);
    const rows = await this.toolDecisions(subjectId, null, before, sessionId);
    return { rows, nextCursor: rows.length === 100 ? rows.at(-1)!.id : null };
  }

  private async toolDecisions(
    owner: string,
    executor: string | null,
    before?: string,
    sessionId?: string
  ): Promise<ToolPermissionDecision[]> {
    return (await this.recordStore.toolDecisions?.(owner, executor, before, sessionId)) ?? [];
  }

  async records(
    source: IdentityAuthentication,
    executorKey = 'builtin:assistant'
  ): Promise<CapabilityAuthorizationRecord[]> {
    const { subjectId } = await this.identity(source);
    return (await this.recordStore.records?.(subjectId, executorKey)) ?? [];
  }

  definitions(id?: string) {
    if (!this.catalog)
      return capabilityDefinitions
        .filter((d) => id === undefined || d.id === id)
        .map((d) => ({
          ...d,
          registered: true,
          capability: d.id,
          instances: undefined as SystemCapability['instances'],
          tenantId: undefined as string | undefined
        }));
    return this.catalog(id)
      .filter(
        (tool) =>
          !isApplicationDispatch(tool.id) &&
          !isApplicationDispatch(tool.capability) &&
          (id === undefined || tool.id === id)
      )
      .map((tool) => ({
        ...tool,
        delegated: workManagementIds.has(tool.id),
        ...capabilityDefinition(tool.id)
      }));
  }

  async snapshot(actor: IdentityAuthentication, executorKey = 'builtin:assistant') {
    await this.refreshAvailability();
    const definitions = this.definitions();
    const snapshot = await this.contextsFor(
      actor,
      definitions.map((d) => d.id),
      executorKey,
      undefined,
      false
    );
    const identity = snapshot.identity;
    const capabilities = this.definitionsFor(identity.contexts, definitions)
      .filter((d) => !d.tenantId || identity.contexts.some((c) => c.tenantId === d.tenantId))
      .map((d) => {
        const current = snapshot.capabilities.get(d.id)!;
        return {
          ...d,
          enterpriseProvided: enterpriseCapabilityProvided(d, current.contexts),
          definitionDigest: permissionDigest(d),
          configured: current.configured,
          migratedFrom: current.migratedFrom,
          mode: current.mode,
          defaultAllowed:
            d.registered &&
            d.id === d.capability &&
            SESSION_INTERNAL_TOOLS.has(d.id) &&
            current.contexts.some(
              (c) =>
                (!d.tenantId || d.tenantId === c.tenantId) &&
                (!isEnterpriseDirectoryCapability(d) || c.kind !== 'personal')
            ),
          enabled:
            current.enabled &&
            d.registered &&
            authorizationCoversDefinition(current.authorizationScope, d) &&
            current.contexts.some(
              (c) =>
                c.canRemember &&
                current.authorizationScope?.contextIds.includes(c.id) &&
                (!isEnterpriseDirectoryCapability(d) || c.kind !== 'personal') &&
                (!d.tenantId || d.tenantId === c.tenantId)
            ),
          canAuthorize: false,
          authorizationContextIds: current.authorizationScope?.contextIds ?? [],
          settingsRevision: current.settingsRevision,
          contexts: current.contexts.filter(
            (c) => !isEnterpriseDirectoryCapability(d) || c.kind !== 'personal'
          )
        };
      });
    const executors = await this.executors(actor);
    return {
      ...personalDataOwnerRef(identity),
      executorKey,
      capabilities,
      records: [
        ...(await this.records(actor, executorKey)),
        ...(
          (await this.applications?.list(
            identity.subjectId,
            executorKey === SYSTEM_PERMISSION_KEY ? null : executorKey
          )) ?? []
        ).map((record) => ({ ...record, basis: 'application-declaration' as const, revision: 0 }))
      ],
      taskDelegations: (
        (await this.taskDelegations()?.list(
          identity.contexts,
          executorKey === SYSTEM_PERMISSION_KEY ? null : executorKey
        )) ?? []
      ).filter((grant) => !parseConnectorCapability(grant.capability)),
      taskConfirmations: await this.officeTaskConfirmations(actor, executorKey),
      grants: [] as CapabilityAuthorization[],
      executorNames: {
        ...Object.fromEntries(executors.map((e) => [e.key, e.name])),
        [SYSTEM_PERMISSION_KEY]: 'KeeCo 系统'
      },
      executors: executors.map((e) => e.key)
    };
  }

  definition(id: string, run?: RunRecord) {
    if (retiredApplicationCall(id, run)) return undefined;
    const definition = this.definitions(id).find((d) => d.id === id);
    if (definition && retiredApplicationCall(definition.capability, run)) return undefined;
    return definition && run ? capabilityForBinding(definition, run.binding) : definition;
  }

  definitionsFor(
    contexts: readonly { id: string; tenantId: string }[],
    definitions = this.definitions()
  ) {
    return definitions.flatMap((d) => {
      const visible = capabilityForContexts(d, contexts);
      return visible ? [visible] : [];
    });
  }

  async identity(source: IdentityAuthentication) {
    const result = this.storage
      ? await this.storage.identity(source)
      : await this.participation!.list(source);
    return {
      ...personalDataOwnerRef(result),
      subjectId: personalDataOwnerId(result),
      contexts: result.contexts.filter(
        (c) => c.state === 'active' && !c.requiresEnterpriseAuthentication && c.kind !== 'platform'
      )
    };
  }

  private isBoundSessionTool(run: RunRecord, id: string) {
    if (!run.input.sessionContext?.sessionId || !run.binding) return false;
    if (!SESSION_CONVERSATION_TOOLS.has(id) && !SESSION_RESOURCE_TOOLS.has(id)) return false;
    const candidates = run.binding.catalogCandidates;
    if (id === 'catalog.consult' && !candidates?.length) return false;
    if (
      id === 'skill.read' &&
      !run.binding.skills?.length &&
      !candidates?.some((c) => c.kind === 'skill')
    )
      return false;
    const definition = this.definition(id, run);
    const pin = run.binding?.tools.find((tool) => tool.capability === id);
    return (
      definition?.registered &&
      'provider' in definition &&
      definition.provider?.kind === 'builtin' &&
      definition.capability === id &&
      pin?.plugin === null &&
      !pin.application &&
      !pin.applicationAgent &&
      !pin.component &&
      !pin.cordis &&
      !pin.sessionPlugin &&
      !pin.workflow &&
      !pin.connector &&
      !this.usesProviderAvailability(id, run)
    );
  }

  /** Reuse reads only within this operation. Never cache account or policy authority
   * across requests: revocation must be visible on the next runtime check. */
  async contextsFor(
    source: IdentityAuthentication,
    capabilities: string[],
    executorKey = 'builtin:assistant',
    run?: RunRecord,
    includeResourceSetting = true
  ) {
    const identity = await this.identity(source);
    const ids = [...new Set(capabilities)];
    const tenants = identity.contexts.filter((c) => c.kind !== 'personal').map((c) => c.tenantId);
    const access = tenants.length
      ? await this.recordStore.resourceAccess(ids, tenants, identity.subjectId, run)
      : [];
    const settingIds =
      includeResourceSetting && executorKey === RESOURCE_ACCESS_EXECUTOR
        ? ids.filter(hasResourceAccessSetting)
        : [];
    const settings = !settingIds.length
      ? { rows: [] }
      : {
          rows: await this.recordStore.settings(identity.subjectId, settingIds, executorKey)
        };
    const settingsById = new Map(settings.rows.map((r) => [r.capability, r]));
    const byCapability = new Map<string, Map<string, (typeof access)[number]>>();
    for (const grant of access) {
      const tenants = byCapability.get(grant.capability) ?? new Map();
      tenants.set(grant.tenantId, grant);
      byCapability.set(grant.capability, tenants);
    }
    return {
      identity,
      capabilities: new Map(
        ids.map((id) => {
          const setting = settingsById.get(id);
          const grants = byCapability.get(id);
          const sessionTool = run && this.isBoundSessionTool(run, id);
          return [
            id,
            {
              enabled: setting?.enabled === true && !!setting.authorization_scope,
              configured: setting !== undefined,
              settingsExecutorKey: executorKey,
              mode: setting
                ? (setting.mode ?? (setting.enabled ? 'allow' : 'deny'))
                : ('unset' as CapabilitySettingMode),
              authorizationScope: setting?.authorization_scope,
              settingsRevision: setting?.revision ?? 0,
              migratedFrom: setting?.migrated_from ?? null,
              subjectId: identity.subjectId,
              contexts: identity.contexts
                .filter(
                  (c) =>
                    c.kind === 'personal' ||
                    grants?.has(c.tenantId) ||
                    (sessionTool &&
                      c.tenantId === run.tenantId &&
                      c.id === run.input.principal?.subject.id)
                )
                .map((c) => ({
                  ...c,
                  grantId: grants?.get(c.tenantId)?.grantId,
                  requiresConfirmation: grants?.get(c.tenantId)?.requiresConfirmation === true,
                  canRemember: c.kind === 'personal'
                }))
            }
          ];
        })
      )
    };
  }

  async contexts(
    source: IdentityAuthentication,
    capability: string,
    executorKey = 'builtin:assistant',
    run?: RunRecord,
    includeResourceSetting = true
  ) {
    return (
      await this.contextsFor(source, [capability], executorKey, run, includeResourceSetting)
    ).capabilities.get(capability)!;
  }

  async resourceAccessSetting(source: IdentityAuthentication, capability: string) {
    if (!hasResourceAccessSetting(capability)) throw new Error('resource_access_setting_invalid');
    return this.contexts(source, capability, RESOURCE_ACCESS_EXECUTOR);
  }

  async setResourceAccess(
    source: IdentityAuthentication,
    capability: string,
    enabled: boolean,
    revision: number
  ) {
    if (!hasResourceAccessSetting(capability)) throw new Error('resource_access_setting_invalid');
    source = structuredClone(source);
    const executorKey = RESOURCE_ACCESS_EXECUTOR;
    const mode = enabled ? 'allow' : 'deny';
    const inspect = async (view: CapabilityPermissions) => {
      const { identity, capabilities } = await view.contextsFor(source, [capability], executorKey);
      const definition = view.definitionsFor(identity.contexts, view.definitions(capability))[0];
      if (
        !definition ||
        (definition.tenantId && !identity.contexts.some((c) => c.tenantId === definition.tenantId))
      )
        throw new Error('capability_unavailable');
      const contexts = capabilities
        .get(capability)!
        .contexts.filter(
          (c) => c.canRemember && (!definition.tenantId || c.tenantId === definition.tenantId)
        );
      if (enabled && (!definition.registered || !contexts.length))
        throw new Error('capability_authorization_unavailable');
      return { subjectId: identity.subjectId, definition, contexts };
    };
    const { subjectId, definition, contexts } = await inspect(this);
    const contextIds = enabled ? contexts.map((entry) => entry.id).sort() : [];
    const scope: CapabilityAuthorizationScope | null = enabled
      ? {
          contextIds,
          ...('schema' in definition
            ? { definitionDigest: permissionDigest(definition.schema) }
            : {})
        }
      : null;
    const authority = (entries: typeof contexts) =>
      entries.map(contextGrantAuthority).sort((a, b) => a.id.localeCompare(b.id));
    const expected = permissionDigest([definition, enabled ? authority(contexts) : []]);
    const verify = async (view: CapabilityPermissions) => {
      const latest = await inspect(view);
      if (
        latest.subjectId !== subjectId ||
        permissionDigest([latest.definition, enabled ? authority(latest.contexts) : []]) !==
          expected
      )
        throw new Error('permission_scope_changed');
    };
    if (this.storage) {
      await this.storage.updateSettings(
        subjectId,
        [{ capability, revision, scope }],
        enabled,
        () => verify(this),
        mode,
        executorKey
      );
      return { enabled, revision: revision + 1 };
    }

    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await this.participation.lockAuthorizationContexts(source, contextIds, client);
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
        `${subjectId}:${executorKey}:${capability}`
      ]);
      const view = this.transactionView(client);
      await verify(view);
      // Resource access settings may only remember personal contexts.
      const basis: AuthorizationBasisRef[] = [];
      const result = await client.query(
        `INSERT INTO account_capability_settings(owner_id,executor_key,capability,enabled,revision,authorization_scope,mode)
         SELECT $1,$2,$3,$4,$5::integer+1,$6::jsonb,$7
         WHERE $5=0 OR EXISTS(
           SELECT 1 FROM account_capability_settings WHERE owner_id=$1 AND executor_key=$2 AND capability=$3 AND revision=$5
         )
         ON CONFLICT(owner_id,executor_key,capability) DO UPDATE SET
           enabled=EXCLUDED.enabled,authorization_scope=EXCLUDED.authorization_scope,mode=EXCLUDED.mode,
           revision=EXCLUDED.revision,updated_at=now()
         WHERE account_capability_settings.revision=EXCLUDED.revision-1 RETURNING revision`,
        [subjectId, executorKey, capability, enabled, revision, scope, mode]
      );
      if (!result.rowCount) throw new Error('capability_setting_conflict');
      const id = newEntityId();
      await client.query(
        `INSERT INTO account_capability_setting_events
         (id,owner_id,executor_key,capability,enabled,revision,authorization_scope,mode,policy_basis)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb)`,
        [
          id,
          subjectId,
          executorKey,
          capability,
          enabled,
          revision + 1,
          scope,
          mode,
          JSON.stringify(basis)
        ]
      );
      await verify(view);
      await this.verifyPolicyEvents(client, subjectId, executorKey, [{ id, capability, basis }]);
      await client.query('COMMIT');
      return { enabled, revision: revision + 1 };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  private trustedReadScope(run: RunRecord, id: string) {
    const pin = run.binding?.tools.find((tool) => tool.capability === id);
    const def = this.definition(id, run);
    if (
      !pin ||
      pin.plugin ||
      pin.cordis ||
      pin.component ||
      pin.connector ||
      pin.application ||
      !def?.registered ||
      !('taskReadScope' in def) ||
      def.provider?.kind !== 'builtin' ||
      def.id !== def.capability ||
      def.sideEffect !== 'none'
    )
      return undefined;
    return def.taskReadScope;
  }

  private async folderReadScope(run: RunRecord, offer: PermissionOffer) {
    const session = run.input.sessionContext,
      principal = run.input.principal;
    if (
      !principal ||
      !session ||
      !run.binding ||
      offer.scope.kind !== 'resources' ||
      principal.delegatedBy ||
      offer.requiresConfirmation ||
      !['on_demand', 'on_risk'].includes(effectiveApprovalMode(run) ?? '') ||
      this.trustedReadScope(run, offer.capability) !== 'session-folder'
    )
      return;
    const actor = { tenantId: run.tenantId, userId: principal.subject.id };
    const resourceId = this.storage
      ? await this.storage.sessionFolder?.(actor, session.sessionId)
      : this.managedPool &&
        (await this.managed?.sessionFolder?.(this.managedPool, actor, session.sessionId));
    if (!resourceId) return;
    const members = this.definitions()
      .filter((def) => 'taskReadScope' in def && def.taskReadScope === 'session-folder')
      .map((def) => def.id)
      .filter(
        (id) =>
          this.trustedReadScope(run, id) === 'session-folder' &&
          !this.usesProviderAvailability(id, run)
      )
      .sort();
    const policy = await this.contextsFor(
      permissionSource(principal),
      members,
      offer.executorKey,
      run
    );
    const contracts = members.flatMap((id) => {
      const current = policy.capabilities.get(id),
        definition = this.definition(id, run);
      if (
        !current ||
        !definition ||
        !('schema' in definition) ||
        current.contexts.some((c) => c.requiresConfirmation)
      )
        return [];
      return [
        {
          id,
          schema: definition.schema,
          settings: current.settingsRevision,
          contexts: current.contexts
            .map(contextGrantAuthority)
            .sort((a, b) => a.id.localeCompare(b.id))
        }
      ];
    });
    if (!contracts.some((c) => c.id === offer.capability)) return;
    const expiresAt = taskScopeExpiry(run);
    if (!expiresAt) return;
    const authorityDigest = permissionDigest({
      effect: 'read',
      destination: 'current-session',
      session: session.sessionId,
      run: run.id,
      actor,
      executor: offer.executorKey,
      resourceId,
      contracts
    });
    offer.scope.taskRead = { resourceId, authorityDigest, expiresAt };
    offer.taskScope = { title: '读取当前工作目录', expiresAt };
    offer.scopeLabel = '本任务中列举、搜索和读取当前工作目录，结果仅返回本会话。';
    offer.canAllowTask = true;
  }

  private consultationScope(run: RunRecord, offer: PermissionOffer, args: Record<string, unknown>) {
    const expiresAt = taskScopeExpiry(run);
    const candidate = run.binding?.catalogCandidates?.find(
      (c) => c.kind === args.kind && c.id === args.id
    );
    if (
      offer.scope.kind !== 'resources' ||
      !candidate ||
      !expiresAt ||
      typeof args.task !== 'string' ||
      run.parentRunId ||
      run.binding?.agent ||
      run.binding?.agentDebug
    )
      return false;
    offer.scope.recipient = {
      kind: candidate.kind,
      id: candidate.id,
      revision: candidate.digest,
      inputDigest: permissionDigest(args.task),
      expiresAt
    };
    if (
      !offer.requiresConfirmation &&
      ['on_demand', 'on_risk'].includes(effectiveApprovalMode(run) ?? '')
    ) {
      offer.taskScope = { title: '使用所选能力处理这部分任务', expiresAt };
      offer.canAllowTask = true;
    }
    offer.scopeLabel =
      '将本次调用中的任务内容交给所选' +
      (candidate.kind === 'agent' ? '智能体' : '技能') +
      '，在当前模型中处理。';
    return true;
  }

  async offer(
    run: RunRecord,
    capability: string,
    args: Record<string, unknown>
  ): Promise<PermissionOffer | null> {
    const principal = run.input.principal;
    if (!principal || principal.subject.kind !== 'user') return null;
    await this.refreshAvailability([capability]);
    const definition = this.definition(capability, run);
    if (!definition?.registered || (definition.tenantId && definition.tenantId !== run.tenantId))
      return null;
    const executorKey = permissionExecutor(run, capability);
    const provider = this.usesProviderAvailability(capability, run);
    const context = await this.contexts(
      permissionSource(principal),
      capability,
      executorKey,
      run,
      !provider
    );
    if (provider) {
      const mode =
        this.managedPool &&
        (await this.managed?.webApplicationMode?.(this.managedPool, run, capability));
      if (mode === 'deny') return null;
      return this.offerFromContext(run, capability, args, context);
    }
    const offer = this.offerFromContext(run, capability, args, context);
    if (!offer) return null;
    const mode = effectiveApprovalMode(run) ?? 'on_demand';
    if (
      !this.isSessionInternal(definition, args) &&
      (mode === 'full_access'
        ? !(await this.liveFullAccessChain(run, capability))
        : principal.source === 'automation' &&
          !(await this.automationHasCurrentAuthority(run, capability, mode)))
    ) {
      offer.requiresConfirmation = true;
      offer.confirmationRequired = true;
    }
    await this.folderReadScope(run, offer);
    if (capability === 'catalog.consult' && !this.consultationScope(run, offer, args)) return null;
    const scopedCapability = scopedTaskCapability(offer);
    if (scopedCapability && (await this.refusedFor(run, offer, scopedCapability))) return null;
    if (
      offer?.scope.kind === 'resources' &&
      !offer.requiresConfirmation &&
      ['on_demand', 'on_risk'].includes(effectiveApprovalMode(run) ?? '') &&
      (capability === 'office.render' || capability === 'office.use') &&
      (capability !== 'office.use' || args.operation === 'render')
    ) {
      try {
        const preview = parseInvocation('render', JSON.stringify(officeArguments(args))).args;
        if (preview.theme && !preview.documentId) {
          offer.scope.officeThemePreview = true;
          offer.taskScope = {
            title: '浏览 Office 主题',
            expiresAt: new Date(run.createdAt.getTime() + 24 * 60 * 60 * 1000).toISOString()
          };
          offer.scopeLabel =
            '本次执行中预览主题封面；不含读取或修改已有文档、保存模板或修改默认主题。';
          offer.canAllowTask = true;
        }
      } catch {
        // Malformed calls never acquire a broader approval scope.
      }
    }
    if (
      offer &&
      officeTaskOperation(capability, args) &&
      ['on_demand', 'on_risk'].includes(effectiveApprovalMode(run) ?? '') &&
      run.input.sessionContext &&
      !run.input.sessionContext.parentRunId &&
      !run.input.context &&
      !principal.delegatedBy &&
      this.officeTasks()
    ) {
      const operation = officeTaskOperation(capability, args);
      const inner = officeArguments(args);
      const head =
        operation !== 'create' && operation !== 'open' && typeof inner.documentId === 'string'
          ? await this.officeTasks()!.documentHead(run, inner.documentId)
          : null;
      const attachment =
        operation === 'open' && typeof inner.attachmentId === 'string'
          ? await this.officeTasks()!.attachment(run, inner.attachmentId)
          : null;
      const format =
        operation === 'create' && typeof inner.format === 'string' && isOfficeFormat(inner.format)
          ? inner.format
          : (head?.format ?? attachment?.format);
      if (!format || !operation || !officeTaskOperations(format).includes(operation)) return offer;
      const actions = await this.officeTaskActions(run, format);
      const expiresAt = new Date(
        Math.min(
          run.createdAt.getTime() + 24 * 60 * 60 * 1000,
          run.input.sessionContext.budgetDeadlineAt ?? Infinity
        )
      ).toISOString();
      if (actions && Date.parse(expiresAt) > Date.now() && offer.scope.kind === 'resources') {
        const title =
          head?.title ??
          attachment?.title ??
          (typeof inner.title === 'string' ? inner.title : '新建文档');
        offer.scope.officeTask = {
          version: 2,
          format,
          title,
          expiresAt,
          revokedAt: null,
          actions,
          ...(head
            ? {
                document: {
                  documentId: head.documentId,
                  version: head.version,
                  digest: head.digest
                }
              }
            : { entry: operation as 'create' | 'open' }),
          ...(attachment ? { attachment: { id: attachment.id, digest: attachment.digest } } : {})
        };
        offer.taskScope = { title, expiresAt };
        const resource = head
          ? '这份文档'
          : attachment
            ? '此附件导入后的文档'
            : '本任务新建的 1 份文档';
        offer.scopeLabel =
          resource + '：编辑、检查、预览和生成会话内下载文件；不含发送、共享或覆盖外部文件。';
        offer.canAllowTask = !offer.requiresConfirmation;
      }
    }
    return offer;
  }

  private async refusedFor(run: RunRecord, offer: PermissionOffer, capability: string) {
    const revision = refusalSettingsRevision(offer, capability);
    return this.recordStore.refused?.(run.id, offer.executorKey, capability, revision);
  }

  async denialReason(run: RunRecord, capability: string, args: Record<string, unknown>) {
    const definition = this.definition(capability, run);
    if (!definition?.registered)
      return { code: 'CAPABILITY_UNAVAILABLE', message: '此能力当前不可用。' };
    if (!run.input.principal)
      return { code: 'CAPABILITY_IDENTITY_REQUIRED', message: '当前执行身份无法使用此能力。' };
    const { identity, capabilities } = await this.contextsFor(
      permissionSource(run.input.principal),
      [capability],
      permissionExecutor(run, capability),
      run
    );
    const context = capabilities.get(capability)!;
    if (
      this.usesProviderAvailability(capability, run) &&
      context.contexts.some((c) => c.tenantId === run.tenantId)
    )
      return { code: 'CAPABILITY_UNAVAILABLE', message: '当前插件或所需资源不可用。' };
    const offer = this.offerFromContext(run, capability, args, context);
    if (offer) {
      await this.folderReadScope(run, offer);
      if (capability === 'catalog.consult') this.consultationScope(run, offer, args);
      const scopedCapability = scopedTaskCapability(offer);
      if (scopedCapability && (await this.refusedFor(run, offer, scopedCapability)))
        return {
          code: 'CAPABILITY_TASK_REFUSED',
          message: `你已拒绝本任务使用「${definition.title}」。`
        };
    }
    if (definition.tenantId && definition.tenantId !== run.tenantId)
      return {
        code: 'CAPABILITY_RESOURCE_SCOPE_DENIED',
        boundary: permissionDigest(['tenant', run.tenantId, definition.tenantId]),
        message: '当前任务无权使用此资源范围内的能力。'
      };
    return {
      code: 'CAPABILITY_POLICY_DENIED',
      message: identity.contexts.some((c) => c.tenantId === run.tenantId && c.kind !== 'personal')
        ? '当前账号无权使用此资源。请联系管理员在「安全与审计 → 资源授权」中检查授权范围。'
        : '当前账号无权使用此资源。请检查资源访问权限。'
    };
  }

  /** Remember refusals for the selected resource or recipient within this task. */
  private async refusalFor(
    run: RunRecord,
    capability: string,
    args: Record<string, unknown>,
    callId: string
  ) {
    const offer = await this.offer(run, capability, args);
    if (!offer || !run.input.principal) return null;
    const scopedCapability = scopedTaskCapability(offer);
    if (!scopedCapability) return null;
    return {
      id: newEntityId(),
      runId: run.id,
      executorKey: offer.executorKey,
      capability: scopedCapability,
      settingsRevision: refusalSettingsRevision(offer, scopedCapability),
      policyRevision: run.approvalPolicy?.revision ?? 0,
      callId
    };
  }

  async recordRefusal(
    run: RunRecord,
    capability: string,
    args: Record<string, unknown>,
    callId: string
  ) {
    const input = await this.refusalFor(run, capability, args, callId);
    if (!input) return;
    await this.recordStore.refuse?.(input);
  }

  /** Persist the denial and the no-repeat marker in the same approval transaction. */
  async reject(run: RunRecord, callId: string, digest: string, principal: ExecutionPrincipal) {
    await this.identity(permissionSource(principal));
    if (
      run.input.principal?.subject.id !== principal.subject.id ||
      run.tenantId !== principal.tenantId ||
      run.workspaceId !== principal.workspaceId
    )
      throw new Error('permission_owner_required');
    const refusal = (current: RunRecord, tool: string, args: Record<string, unknown>) =>
      this.refusalFor(current, tool, args, callId);
    const records = this.recordStore;
    if (!records.reject) throw new Error('permission_rejection_unavailable');
    return records.reject({ run, callId, digest, principal, refusal });
  }

  /** Host readiness and account/policy availability. Execution rechecks concrete resources. */
  async discoverable(
    run: RunRecord,
    capabilities: readonly string[]
  ): Promise<ReadonlySet<string>> {
    const principal = run.input.principal;
    if (!principal || principal.subject.kind !== 'user') return new Set();
    const ids = [...new Set(capabilities)];
    await this.refreshAvailability(ids);
    const grouped = new Map<string, string[]>();
    for (const id of ids) {
      const key = permissionExecutor(run, id);
      grouped.set(key, [...(grouped.get(key) ?? []), id]);
    }
    const visible = new Set<string>();
    for (const [executorKey, group] of grouped) {
      const current = await this.contextsFor(permissionSource(principal), group, executorKey, run);
      for (const id of group)
        if (this.offerFromContext(run, id, {}, current.capabilities.get(id)!)) visible.add(id);
    }
    return visible;
  }

  private offerFromContext(
    run: RunRecord,
    capability: string,
    args: Record<string, unknown>,
    context: Awaited<ReturnType<CapabilityPermissions['contexts']>>
  ): PermissionOffer | null {
    const definition = this.definition(capability, run),
      principal = run.input.principal;
    if (!definition?.registered || !principal || principal.subject.kind !== 'user') return null;
    if (definition.tenantId && definition.tenantId !== run.tenantId) return null;
    const { contexts } = context;
    const providerEnabled = this.usesProviderAvailability(capability, run);
    const relevant = definition.delegated
      ? contexts.filter(
          (c) => !isEnterpriseDirectoryCapability(definition) || c.kind !== 'personal'
        )
      : contexts.filter((c) => c.tenantId === run.tenantId);
    if (!relevant.length) return null;
    const approvalMode = effectiveApprovalMode(run);
    const network = 'effects' in definition ? definition.effects?.network : undefined;
    const requiresConfirmation =
      relevant.some((context) => context.requiresConfirmation) ||
      (network !== undefined && executionPolicy.confirmsNetwork(args[network]));
    const sideEffect = 'sideEffect' in definition ? definition.sideEffect : 'external-unknown';
    const sessionId = run.input.sessionContext?.sessionId ?? run.id;
    if (!definition.delegated && !sessionId) return null;
    const scope: PermissionScope = {
      kind: 'resources',
      ...resourceScope(relevant),
      ...(definition.instances?.length
        ? { contractDigests: definition.instances.map(instanceContractDigest).sort() }
        : {}),
      ...('schema' in definition ? { definitionDigest: permissionDigest(definition.schema) } : {})
    };
    return {
      capability,
      title: definition.title,
      executorKey: permissionExecutor(run, capability),
      scope,
      scopeLabel: definition.delegated
        ? relevant.map((c) => c.name).join('、') + '中当前有权读取的资源'
        : '当前智能体在所列资源范围内使用这项能力。',
      ...(providerEnabled ? { providerEnabled: true } : {}),
      canRemember: false,
      canAllowTask: false,
      requiresConfirmation,
      settingsRevision: context.settingsRevision,
      confirmationRequired:
        requiresConfirmation ||
        (!this.isSessionInternal(definition, args) &&
          modeRequiresToolApproval(approvalMode, sideEffect, this.registeredTool(definition)))
    };
  }

  private registeredTool(definition: { id: string; capability: string }) {
    return !this.isApplicationCapability(definition.id) && definition.id === definition.capability
      ? definition.id
      : undefined;
  }

  private isSessionInternal(
    definition: { id: string; capability: string },
    args?: Record<string, unknown>
  ) {
    return (
      !this.isApplicationCapability(definition.id) &&
      definition.id === definition.capability &&
      (SESSION_INTERNAL_TOOLS.has(definition.id) || isOfficeMetadataDiscovery(definition.id, args))
    );
  }

  async executors(source: IdentityAuthentication) {
    const { contexts } = await this.identity(source);
    const external = externalAgentProviderSchema.options
      .filter((provider) => this.definition('external.' + provider + '.run')?.registered)
      .map((provider) => ({ key: 'external:' + provider, name: externalAgentNames[provider] }));
    return [
      { key: 'builtin:assistant', name: 'KeeCo 内置助手' },
      ...external,
      ...(await this.recordStore.executors(contexts.map((c) => c.tenantId)))
    ];
  }

  async list(source: IdentityAuthentication): Promise<CapabilityAuthorization[]> {
    const { subjectId } = await this.identity(source);
    return this.recordStore.list(subjectId);
  }

  async allows(
    source: IdentityAuthentication,
    offer: PermissionOffer,
    run?: RunRecord,
    args?: Record<string, unknown>,
    completion?: import('./office-task-permission.js').OfficeTaskCompletion,
    callId?: string
  ): Promise<boolean> {
    return this.allowsCurrent(source, offer, run, args, completion, false, callId);
  }

  async matchesTaskGrant(
    run: RunRecord,
    offer: PermissionOffer,
    _args?: Record<string, unknown>
  ): Promise<boolean> {
    if (
      offer.scope.kind !== 'resources' ||
      !(scopedTaskCapability(offer) || offer.scope.officeThemePreview)
    )
      return false;
    const origins =
      offer.scope.kind === 'resources' &&
      offer.scope.officeThemePreview &&
      !offer.requiresConfirmation &&
      ['on_demand', 'on_risk'].includes(effectiveApprovalMode(run) ?? '')
        ? ((await this.officeTasks()?.lineage(run)) ?? [run])
        : [run];
    for (const origin of origins) {
      const grant = await this.recordStore.taskGrant?.(
        origin.id,
        offer.executorKey,
        taskGrantCapability(offer)
      );
      if (
        grant &&
        !(
          grant.scope.kind === 'resources' &&
          grant.scope.officeThemePreview &&
          Date.now() >= origin.createdAt.getTime() + 24 * 60 * 60 * 1000
        ) &&
        scopeCovers(grant.scope, offer.scope)
      )
        return true;
    }
    return false;
  }

  private async allowsCurrent(
    source: IdentityAuthentication,
    offer: PermissionOffer,
    run?: RunRecord,
    args?: Record<string, unknown>,
    _completion?: import('./office-task-permission.js').OfficeTaskCompletion,
    explicitOnly = false,
    callId?: string
  ): Promise<boolean> {
    const context = await this.contexts(source, offer.capability, offer.executorKey, run);
    const definition = this.definition(offer.capability, run);
    const scopeIds =
      offer.scope.kind === 'resources' ? offer.scope.contextIds : [offer.scope.contextId];
    if (
      !definition?.registered ||
      (offer.scope.kind === 'resources' &&
        !authorizationCoversDefinition(offer.scope, definition)) ||
      !scopeIds.length ||
      scopeIds.some(
        (id) =>
          !id ||
          !context.contexts.some(
            (c) => c.id === id && (!definition.tenantId || c.tenantId === definition.tenantId)
          )
      )
    )
      return false;
    if (offer.scope.kind === 'resources') {
      const live = context.contexts
        .flatMap((c) => (scopeIds.includes(c.id) && c.grantId ? [c.grantId] : []))
        .sort();
      if (permissionDigest(live) !== permissionDigest(offer.scope.resourceGrantIds ?? []))
        return false;
    }
    if (run && (run.status !== 'running' || run.barrier.active)) return false;
    if (this.usesProviderAvailability(offer.capability, run)) {
      if (run && offer.executorKey !== permissionExecutor(run, offer.capability)) return false;
      if (
        run &&
        this.managedPool &&
        (await this.managed?.webApplicationMode?.(this.managedPool, run, offer.capability)) ===
          'deny'
      )
        return false;
      if (parseConnectorCapability(offer.capability))
        return (
          run?.binding?.tools.some(
            (tool) => tool.capability === definition.capability && !!tool.connector
          ) ?? false
        );
      const external = permissionExecutorForAgent(offer.capability);
      if (external) {
        const parent = await this.resourceAccessSetting(source, `external.${external}.run`);
        return (
          parent.enabled &&
          scopeIds.every((id) => !!id && parent.authorizationScope?.contextIds.includes(id))
        );
      }
      if (this.managedPool && offer.capability.startsWith('computer.')) {
        const parent = await this.resourceAccessSetting(source, 'computer.open');
        return (
          parent.enabled &&
          scopeIds.every((id) => !!id && parent.authorizationScope?.contextIds.includes(id))
        );
      }
      return true;
    }
    if (explicitOnly || !run || offer.executorKey !== permissionExecutor(run, offer.capability))
      return false;
    if (this.isSessionInternal(definition, args))
      return context.contexts.some((entry) => entry.tenantId === run.tenantId);

    // The inventory is sealed at admission. The resource owner still checks the
    // actual files, destination or record when the operation is dispatched.
    const { binding } = run;
    const principal = run.input.principal;
    const operation = 'operation' in definition ? definition.operation : undefined;
    if (
      !binding ||
      !principal ||
      binding.principal.subject.kind !== 'user' ||
      principal.subject.kind !== 'user' ||
      binding.principal.subject.id !== principal.subject.id ||
      binding.principal.tenantId !== run.tenantId ||
      binding.principal.workspaceId !== run.workspaceId ||
      !binding.tools.some(
        (tool) =>
          tool.capability === definition.capability &&
          (!operation || tool.operations.includes(operation))
      )
    )
      return false;

    if (offer.scope.kind !== 'resources') return false;
    if (offer.scope.taskRead) {
      const current = this.offerFromContext(run, offer.capability, args ?? {}, context);
      if (!current) return false;
      await this.folderReadScope(run, current);
      return scopeCovers(offer.scope, current.scope);
    }
    if (!offer.scope.recipient) return true;
    if (!args) return false;
    const live = await this.offer(run, offer.capability, args);
    return (
      !!live &&
      scopeCovers(offer.scope, live.scope) &&
      ((await this.matchesTaskGrant(run, live)) ||
        (!!callId && (await this.hasApprovedCall(run, offer.capability, args, callId))))
    );
  }

  /** Full access delegates only within the live task and its live parent chain. */
  async allowsTaskDelegation(
    run: RunRecord,
    offer: PermissionOffer,
    args?: Record<string, unknown>,
    callId?: string
  ): Promise<boolean> {
    if (parseConnectorCapability(offer.capability) || retiredApplicationCall(offer.capability, run))
      return false;
    if (
      this.isApplicationCapability(offer.capability) &&
      (!args || !(await this.applications?.matches(run, offer.capability, args, offer, callId)))
    )
      return false;
    if (offer.executorKey !== permissionExecutor(run, offer.capability)) return false;
    return this.liveFullAccessChain(run, offer.capability);
  }

  private async liveFullAccessChain(run: RunRecord, capability: string) {
    const seen = new Set<string>();
    let current: RunRecord | null = run;
    while (current) {
      if (
        seen.has(current.id) ||
        seen.size >= 64 ||
        current.status !== 'running' ||
        current.barrier.active ||
        effectiveApprovalMode(current) !== 'full_access'
      )
        return false;
      if (
        current.input.principal?.source === 'automation' &&
        !(await this.automationHasCurrentAuthority(current, capability, 'full_access'))
      )
        return false;
      seen.add(current.id);
      const parentId: string | null | undefined =
        current.parentRunId ?? current.input.sessionContext?.parentRunId;
      if (!parentId) return true;
      current = this.storage
        ? await this.storage.getRun(parentId)
        : await this.managed!.runs(this.pool).getRun(parentId);
      if (
        !current ||
        current.tenantId !== run.tenantId ||
        current.workspaceId !== run.workspaceId ||
        current.input.principal?.subject.id !== run.input.principal?.subject.id
      )
        return false;
      const principal = current.input.principal;
      if (
        !principal ||
        !this.offerFromContext(
          current,
          capability,
          {},
          await this.contexts(permissionSource(principal), capability)
        )
      )
        return false;
    }
    return false;
  }

  private async automationHasCurrentAuthority(
    run: RunRecord,
    capability: string,
    mode: import('@keeco/contracts').ToolApprovalMode
  ) {
    const fragment = run.binding?.graph?.fragment;
    const session = run.input.sessionContext;
    // Session plan admission seals these read-only operations under the live parent.
    if (
      (capability === 'session.resource.read' || capability === 'session.member.result') &&
      fragment?.version === 'session-fragment/v1' &&
      fragment.parentRunId === (run.parentRunId ?? session?.parentRunId) &&
      session?.sessionId
    ) {
      const parent = this.storage
        ? await this.storage.getRun(fragment.parentRunId)
        : await this.managed!.runs(this.pool).getRun(fragment.parentRunId);
      return (
        !!parent &&
        parent.status === 'running' &&
        !parent.barrier.active &&
        parent.tenantId === run.tenantId &&
        parent.workspaceId === run.workspaceId &&
        parent.input.principal?.subject.id === run.input.principal?.subject.id &&
        parent.input.sessionContext?.sessionId === session.sessionId &&
        (mode === 'always_ask' || effectiveApprovalMode(parent) !== 'always_ask') &&
        parent.binding?.tools.some((tool) => tool.capability === 'agent.executePlan') === true
      );
    }
    return (
      (await this.questionContinuesUserTask(run, capability, mode)) ||
      (await this.automationDelegates(run, capability))
    );
  }

  private async questionContinuesUserTask(
    run: RunRecord,
    capability: string,
    mode: import('@keeco/contracts').ToolApprovalMode
  ): Promise<boolean> {
    if (!run.input.sessionContext?.continuationRunId || run.parentRunId) return false;
    const lineage = this.storage
      ? await this.storage.sessionTaskLineage?.(run)
      : await readSessionTaskLineage(run, this.managed!.runs(this.pool), (sql, params) =>
          this.pool.query(sql, params)
        );
    const origin = lineage?.at(-1)?.input.principal;
    if (
      !lineage ||
      lineage.length < 2 ||
      !origin ||
      !interactiveTaskSources.includes(origin.source)
    )
      return false;
    // Answers execute in the automation lane on behalf of the original user.
    // Only lane provenance changes. Keep the original credentials and executor.
    const principalDigest = permissionDigest({ ...origin, source: 'automation' });
    const executor = permissionExecutor(run, capability);
    let ownerSelectedMode = false;
    for (const step of lineage) {
      if (
        step.parentRunId ||
        permissionExecutor(step, capability) !== executor ||
        permissionDigest({ ...step.input.principal, source: 'automation' }) !== principalDigest ||
        (!ownerSelectedMode && effectiveApprovalMode(step) !== mode)
      )
        return false;
      // A later owner decision supersedes the mode inherited from earlier turns.
      if (step.approvalPolicy?.updatedBy === origin.subject.id) ownerSelectedMode = true;
    }
    return true;
  }

  private async automationDelegates(run: RunRecord, capability: string): Promise<boolean> {
    // The occurrence's frozen consent and prepared binding are trusted admission
    // facts. The model cannot supply them in a tool argument or approval mode.
    const consent = await this.recordStore.automationConsent?.(run);
    if (!consent || !run.binding) return false;
    const input = consent.input as {
      permission?: string;
      researchConsent?: { htmlReports?: boolean };
    } | null;
    const prepared = consent.prepared as { binding?: { closureDigest?: string } } | null;
    return (
      input?.permission === 'scoped_research' &&
      !!input.researchConsent &&
      prepared?.binding?.closureDigest === run.binding.closureDigest &&
      run.binding.tools.every((tool) =>
        ['research.fetch', 'report.html'].includes(tool.capability)
      ) &&
      (capability === 'research.fetch' ||
        (capability === 'report.html' && input.researchConsent.htmlReports === true))
    );
  }

  /** Read through the already checked-out transaction. Taking another pool slot
   * while competitors hold row locks can exhaust a bounded pool and deadlock. */
  protected transactionView(client: PoolClient) {
    const view = new CapabilityPermissions(
      client as unknown as Pool,
      this.catalog,
      this.managed,
      this.availability
    );
    if (this.applications) view.attachApplications(this.applications);
    else if (this.applicationSettings) view.attachApplicationSettings(this.applicationSettings);
    return view;
  }

  /** Saves a resource-scoped task approval in the current call's transaction. */
  async approveTask(
    run: RunRecord,
    callId: string,
    digest: string,
    principal: ExecutionPrincipal,
    offerDigest: string
  ) {
    const source = permissionSource(principal);
    await this.identity(source);
    if (
      run.input.principal?.subject.id !== principal.subject.id ||
      run.tenantId !== principal.tenantId ||
      run.workspaceId !== principal.workspaceId
    )
      throw new Error('permission_owner_required');
    const records = this.recordStore;
    if (!records.approveTask) throw new Error('task_authorization_unavailable');
    return records.approveTask({
      run,
      callId,
      digest,
      principal,
      offerDigest,
      offer: (current, tool, args) => {
        const client = this.storage ? null : this.managed?.transactionClient?.(this.pool);
        return (client ? this.transactionView(client) : this).offer(current, tool, args);
      }
    });
  }

  /** New device adapters require application policy; legacy desktop grants are not a fallback. */
  async assertApplicationCall(
    run: RunRecord,
    capability: string,
    args: Record<string, unknown>,
    callId: string
  ) {
    if (!isApplicationPermission(capability) || !this.applicationPolicyKey(capability))
      throw new Error('application_policy_unavailable');
    return this.assertCall(run, capability, args, callId);
  }

  /** Defense at the actual business handler, including explicit allow-once. */
  async assertCall(
    run: RunRecord,
    capability: string,
    args: Record<string, unknown>,
    callId?: string,
    trustedResult?: Record<string, unknown>,
    workspace?: ApplicationWorkspaceTarget
  ) {
    const currentRun = this.storage
      ? await this.storage.getRun(run.id)
      : await this.managed!.runs(this.pool).getRun(run.id);
    if (!currentRun || currentRun.status !== 'running' || currentRun.barrier.active)
      throw new Error('permission_request_stale');
    const officeTaskDecision = callId
      ? await this.originalOfficeTaskDecision(currentRun, capability, args, callId, trustedResult)
      : undefined;
    if (officeTaskDecision === false) throw new Error('capability_permission_denied');
    const offer = await this.offer(currentRun, capability, args);
    const definition = this.definition(capability, currentRun);
    if (definition && !definition.registered)
      throw new Error(
        `capability_unavailable: ${'unavailableReason' in definition ? (definition.unavailableReason ?? '') : ''}`
      );
    if (!offer || !currentRun.input.principal) throw new Error('capability_permission_denied');
    if (
      this.isApplicationCapability(capability) &&
      (!callId ||
        !(this.applications
          ? await this.applications.matches(
              currentRun,
              capability,
              args,
              offer,
              callId.startsWith('tool:') ? callId : `tool:${callId}`,
              workspace
            )
          : !workspace &&
            this.managedPool &&
            (await this.managed?.webApplicationCall?.(this.managedPool, {
              run: currentRun,
              capability,
              args,
              callId
            }))))
    )
      throw new Error('application_call_declaration_required');
    const completion =
      trustedResult &&
      callId &&
      [
        'open',
        'startgeneration',
        'updateoutline',
        'generatepage',
        'transact',
        'compose',
        'undo',
        'redo'
      ].includes(officeTaskOperation(capability, args) ?? '')
        ? { runId: run.id, callId, capability, result: trustedResult }
        : undefined;
    const confirmation = await this.dispatchConfirmation(
      currentRun,
      offer,
      args,
      definition && 'sideEffect' in definition ? definition.sideEffect : 'external-unknown',
      definition ? this.registeredTool(definition) : undefined,
      completion
    );
    const validOfficeTaskApproval =
      confirmation === 'operation' &&
      officeTaskDecision === true &&
      ['on_demand', 'on_risk'].includes(effectiveApprovalMode(currentRun) ?? '');
    if (
      confirmation &&
      !(
        callId &&
        (await this.hasApprovedCall(currentRun, capability, args, callId, {
          riskReview: confirmation === 'operation',
          officeTask: validOfficeTaskApproval
        }))
      )
    )
      throw new Error('capability_permission_denied');
    if (
      !(await this.allows(
        permissionSource(currentRun.input.principal),
        offer,
        currentRun,
        args,
        completion,
        callId
      ))
    )
      throw new Error('capability_permission_denied');
    return offer;
  }

  /** Recheck the same run policy at the resource boundary while still requiring
   * the exact approval record for actions that the shared rule asks about. */
  private async dispatchConfirmation(
    run: RunRecord,
    offer: PermissionOffer,
    args: Record<string, unknown>,
    sideEffect: 'none' | 'idempotent' | 'external-unknown',
    tool: string | undefined,
    completion?: import('./office-task-permission.js').OfficeTaskCompletion
  ): Promise<'mandatory' | 'operation' | null> {
    if (offer.requiresConfirmation) return 'mandatory';
    const mode = effectiveApprovalMode(run) ?? 'on_demand';
    const waiver = await (
      this.localSessionOwnership ??
      (this.managedPool && this.managed?.sessionOwnership?.(this.managedPool)) ??
      defaultSessionToolWaivers
    ).waiver({
      runId: run.id,
      tenantId: run.tenantId,
      mode,
      capabilityId: offer.capability,
      arguments: args
    });
    const rule = toolPermissionRule({
      mode,
      sideEffect,
      tool,
      mandatory: waiver === 'confirmation-required',
      sessionOwned: waiver === 'session-owned' || isOfficeMetadataDiscovery(offer.capability, args),
      taskCoversOperation: await this.taskCoversOperation(run, offer, args, completion)
    });
    if (rule === 'mandatory') return 'mandatory';
    return rule === 'ask' || rule === 'review' ? 'operation' : null;
  }

  private async originalOfficeTaskDecision(
    run: RunRecord,
    capability: string,
    args: Record<string, unknown>,
    callId: string,
    trustedResult?: Record<string, unknown>
  ) {
    if (officeTaskOperation(capability, args)) {
      for (const grant of (await this.officeTasks()?.grants(
        run.id,
        permissionExecutor(run, capability)
      )) ?? []) {
        const scope = grant.scope.officeTask;
        if (grant.callId !== callId || !scope) continue;
        const evidence = this.officeTasks()!;
        if (
          scope.attachment &&
          (await evidence.attachment(run, scope.attachment.id))?.digest !== scope.attachment.digest
        )
          return false;
        if (
          scope.document &&
          !(await evidence.documentCovered(
            grant,
            await evidence.lineage(run),
            scope.document.documentId,
            trustedResult &&
              [
                'transact',
                'compose',
                'undo',
                'redo',
                'startgeneration',
                'updateoutline',
                'generatepage'
              ].includes(officeTaskOperation(capability, args) ?? '')
              ? { runId: run.id, callId, capability, result: trustedResult }
              : undefined
          ))
        )
          return false;
        if (
          scope.revokedAt ||
          !Number.isFinite(Date.parse(scope.expiresAt)) ||
          Date.parse(scope.expiresAt) <= Date.now() ||
          permissionDigest(scope.actions) !==
            permissionDigest(
              await this.officeTaskActions(run, scope.format ?? 'pptx', scope.version)
            )
        )
          return false;
        return true;
      }
    }
    return undefined;
  }

  /** True only for the person's own approval of this exact call. A tool review, a reusable
   * grant and a mode that never asked are not that. */
  async approvedByPerson(
    run: RunRecord,
    capability: string,
    args: Record<string, unknown>,
    callId: string
  ) {
    const subject = run.input.principal?.subject;
    if (subject?.kind !== 'user' || (await this.recordStore.grantDecision?.(run.id, callId)))
      return false;
    const row = await this.recordStore.approvedCall?.(run.id, callId);
    const definition = this.definition(capability, run);
    const schema = definition && 'schema' in definition ? definition.schema : undefined;
    return (
      !!row &&
      row.tool === capability &&
      row.decidedBy === subject.id &&
      permissionDigest(permissionArguments(row.args ?? {}, schema)) ===
        permissionDigest(permissionArguments(args, schema))
    );
  }

  private async hasApprovedCall(
    run: RunRecord,
    capability: string,
    args: Record<string, unknown>,
    callId: string,
    accepted: { riskReview?: boolean; officeTask?: boolean } = {}
  ) {
    // Reusable grant receipts can authorize only a validated scoped Office action.
    const granted = await this.recordStore.grantDecision?.(run.id, callId);
    if (granted && !accepted.officeTask) return false;
    const definition = this.definition(capability, run);
    const schema = definition && 'schema' in definition ? definition.schema : undefined;
    const matches = (approved: Record<string, unknown>) =>
      permissionDigest(permissionArguments(approved, schema)) ===
      permissionDigest(permissionArguments(args, schema));
    const row = await this.recordStore.approvedCall?.(run.id, callId);
    if (row) {
      const offer =
        accepted.riskReview && effectiveApprovalMode(run) === 'on_risk'
          ? await this.offer(run, capability, args)
          : null;
      const reviewed =
        row.ledger !== 'call' &&
        offer &&
        !offer.requiresConfirmation &&
        row.decidedBy?.startsWith(
          toolReviewApprovalPrefix(run.approvalPolicy?.revision ?? 0, permissionDigest(offer))
        );
      return (
        row.tool === capability &&
        (row.decidedBy === run.input.principal?.subject.id || !!reviewed) &&
        matches(row.args ?? {})
      );
    }
    return false;
  }
}

export function enterpriseCapabilityProvided(
  definition: {
    id: string;
    domain: string;
    tenantId?: string | undefined;
    instances?: readonly { scope: { tenantId: string } }[] | undefined;
  },
  contexts: readonly { tenantId: string; kind: string }[]
): boolean {
  const enterpriseTenants = new Set(
    contexts.filter((context) => context.kind === 'organization').map((context) => context.tenantId)
  );
  if (definition.instances)
    return definition.instances.some((instance) => enterpriseTenants.has(instance.scope.tenantId));
  if (definition.tenantId) return enterpriseTenants.has(definition.tenantId);
  // Personal contacts share the directory label but are not enterprise-provided resources.
  return isEnterpriseDirectoryCapability(definition) && enterpriseTenants.size > 0;
}

/**
 * The owner's permission directory. A capability governed by an application
 * policy is managed in that application's detail, so it is left out here.
 */
export async function permissionActivity(
  permissions: CapabilityPermissions,
  actor: IdentityAuthentication,
  query: { readonly executorKey?: string | undefined; readonly scope?: 'all' | undefined }
) {
  const snapshot = await permissions.snapshot(
    actor,
    query.scope === 'all' ? SYSTEM_PERMISSION_KEY : query.executorKey
  );
  return {
    ...snapshot,
    capabilities: snapshot.capabilities.filter((item) => !permissions.applicationPolicyKey(item.id))
  };
}
