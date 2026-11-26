import { TaskDelegationManagement } from './task-delegation-management.js';
import { modeRequiresToolApproval, toolReviewApprovalPrefix } from '@keeco/contracts';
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
  officeTaskResourceKey,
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
import type { PgRunStore } from '@keeco/agent-runtime';
import {
  capabilityForBinding,
  capabilityForContexts,
  type SystemCapability,
  type SystemCapabilitySource
} from './system-capability-catalog.js';
import { automationCreatorTools } from '@keeco/automation/creator';
import { workManagementIds } from '@keeco/plugins/work-management';
import { z } from 'zod';
import { parseInvocation } from '@keeco/office/portable';
import { newEntityId } from '@keeco/ids';
import type { AccountParticipationService, IdentityAuthentication } from '@keeco/identity';
import { permissionDigest, permissionSource } from '@keeco/plugin-permissions';
import { directoryCapabilityDefinitions } from '@keeco/plugins/directory/capabilities';
import { knowledgeCapabilityDefinitions } from '@keeco/plugins/knowledge/capabilities';
import {
  toolUserArguments,
  effectiveApprovalMode,
  runDeadlineAt,
  type RunRecord,
  type ExecutionPrincipal
} from '@keeco/agent-runtime/portable';
import type { Pool, PoolClient } from 'pg';
import { SESSION_INTERNAL_TOOLS, isOfficeMetadataDiscovery } from './session-internal-tools.js';
import { readSessionTaskLineage } from './session-task-lineage.js';

export const ACCOUNT_CAPABILITY_EXECUTOR = 'account:agents';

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
    officeTask: officeTaskScopeSchema.optional(),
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
    id: 'project.files.write',
    title: '保存项目文件',
    description: '在任务绑定的项目中创建或保存文件，遵守文件访问权限与版本检查。',
    domain: '文件',
    delegated: false
  },
  {
    id: 'project.files.edit',
    title: '修改项目文件',
    description: '修改任务绑定的项目文件，遵守文件访问权限与版本检查。',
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
/** User-owned permission for KeeCo as a system, distinct from the actual caller in audit. */
export const SYSTEM_PERMISSION_KEY = 'system:keeco';
export const taskPermissionKey = (executor: string, settingsKey?: string) =>
  settingsKey === SYSTEM_PERMISSION_KEY ? `${SYSTEM_PERMISSION_KEY}/${executor}` : executor;
function permissionExecutorForAgent(capability: string) {
  const provider = /^external\.([^.]+)\./.exec(capability)?.[1];
  return provider && externalAgentProviderSchema.safeParse(provider).success ? provider : undefined;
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
      permissionDigest(grant.recipient ?? null) === permissionDigest(wanted.recipient ?? null) &&
      (!grant.recipient || Date.parse(grant.recipient.expiresAt) > Date.now()) &&
      (!grant.officeThemePreview || wanted.officeThemePreview === true) &&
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
  /** Historical attribution only; legacy grants no longer authorize execution. */
  legacyExecutorKey?: string;
  scope: PermissionScope;
  scopeLabel: string;
  canRemember: boolean;
  canAllowTask?: boolean;
  taskScope?: { title: string; expiresAt: string };
  confirmationRequired?: boolean;
  requiresConfirmation?: boolean;
  settingsRevision?: number;
  /** Included in the approval digest so legacy and system revisions cannot be substituted. */
  settingsPolicyKey?: string;
  accountAuthorized?: boolean;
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
/** Saved grants remain tied to the contracts the user could actually authorize.
 * Equivalent contracts share the first-level operation grant. Installation and
 * resource access remain the MCP owner's responsibility. */
export function authorizationCoversDefinition(
  scope: CapabilityAuthorizationScope | null | undefined,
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
  rule: import('@keeco/plugins/permission-control').PermissionRule;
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
  remember?(input: {
    run: RunRecord;
    callId: string;
    digest: string;
    principal: ExecutionPrincipal;
    offerDigest: string;
    taskOnly: boolean;
    settingsTarget: (
      tool: string,
      args: Record<string, unknown>
    ) => Promise<{
      executorKey: string | undefined;
      capability: string;
    }>;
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
  policies(
    ids: string[],
    tenants: string[]
  ): Promise<
    {
      capability: string;
      tenant_id: string;
      allow_use: boolean;
      allow_delegation: boolean;
      allow_persistent: boolean;
      require_confirmation?: boolean;
      revision?: number;
    }[]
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
  sessionFolder?(pool: Pool, actor: SessionFolderActor, sessionId: string): Promise<string | null>;
  isWebApplicationTool?: (capability: string) => boolean;
  webApplicationMode?: typeof import('./web-application-call.js').webApplicationMode;
  webApplicationCall?: typeof import('./web-application-call.js').webApplicationCall;
  participation(pool: Pool): AccountParticipationService;
  runs(pool: Pool): PgRunStore;
  policyBasis?(
    pool: Pool,
    tenantId: string,
    capability: string
  ): Promise<AuthorizationBasisRef | null>;
}

export interface CapabilityAvailabilitySource {
  refresh(capabilities?: readonly string[]): Promise<void>;
}

function contextGrantAuthority(
  context: Awaited<ReturnType<CapabilityPermissions['contexts']>>['contexts'][number]
) {
  return {
    id: context.id,
    tenantId: context.tenantId,
    kind: context.kind,
    canRemember: context.canRemember,
    requiresConfirmation: context.requiresConfirmation,
    policyRevision: context.policyRevision
  };
}

export function retiredApplicationCall(capability: string, run?: RunRecord | null) {
  if (isApplicationDispatch(capability)) return true;
  const pin = run?.binding?.tools?.find((tool) => tool.capability === capability);
  return !!(pin?.application || pin?.applicationAgent);
}

export class CapabilityPermissions {
  private applications?: ApplicationPermissionPort;
  private applicationSettings?: Pick<ApplicationPermissionPort, 'policyFor' | 'policyKey'>;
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
    return (
      isApplicationPermission(capability) &&
      (!['documents', 'meeting', 'sessions', 'computer'].includes(
        applicationDomain(capability) ?? ''
      ) ||
        !!this.applicationPolicyKey(capability))
    );
  }
  private applicationPolicyDefinition(
    capability: string,
    definition: NonNullable<ReturnType<CapabilityPermissions['definition']>>,
    run?: RunRecord,
    args?: Record<string, unknown>
  ) {
    return this.definition(this.applicationPolicyCapability(capability, args), run) ?? definition;
  }
  usesProviderAvailability(capability: string, run?: RunRecord) {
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
      args,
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
        contextIds: relevant.map((c) => c.id).sort(),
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
    }
  }

  private async policyBasis(
    client: PoolClient,
    capability: string,
    ids: readonly string[],
    contexts: Awaited<ReturnType<CapabilityPermissions['contexts']>>['contexts']
  ): Promise<AuthorizationBasisRef[]> {
    const refs = new Map<string, AuthorizationBasisRef>();
    for (const context of contexts) {
      if (context.kind === 'personal' || !ids.includes(context.id)) continue;
      const basis = await this.managed?.policyBasis?.(
        client as unknown as Pool,
        context.tenantId,
        capability
      );
      if (
        !basis ||
        basis.revision !== String(context.policyRevision) ||
        basis.authority !== 'account' ||
        basis.domain !== 'capability' ||
        basis.scope.tenantId !== context.tenantId
      )
        throw new Error('policy_evidence_required');
      refs.set(basis.id, basis);
    }
    return [...refs.values()].sort((a, b) => a.id.localeCompare(b.id));
  }

  private async verifyPolicyEvents(
    client: PoolClient,
    subjectId: string,
    executorKey: string,
    events: readonly { id: string; capability: string; basis: readonly AuthorizationBasisRef[] }[]
  ) {
    const stored = await client.query(
      'SELECT id,capability,policy_basis FROM account_capability_setting_events WHERE account_id=$1 AND executor_key=$2 AND id=ANY($3::text[])',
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
        // A bundle never overrides settings, policy, registration or contract changes.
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
      permissionExecutor(run)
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
      run.input.principal &&
      (await this.allows(
        permissionSource(run.input.principal),
        offer,
        {
          ...run,
          approvalPolicy: {
            mode: 'on_demand',
            revision: run.approvalPolicy?.revision ?? 0,
            updatedAt: run.updatedAt.toISOString(),
            updatedBy: run.input.principal.subject.id
          }
        },
        args
      ))
    )
      return;
    if (
      !run.input.principal ||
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
    if (this.storage) {
      await this.storage.recordBasis?.(subjectId, record);
      return;
    }
    await this.pool.query(
      `INSERT INTO capability_authorization_records(id,account_id,run_id,call_id,capability,executor_key,basis,revision,created_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT(run_id,call_id,executor_key,revision,basis) DO NOTHING`,
      [
        record.id,
        subjectId,
        record.runId,
        record.callId,
        record.capability,
        record.executorKey,
        record.basis,
        record.revision,
        record.createdAt
      ]
    );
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
    if (this.storage) return this.storage.recordToolDecision?.(subjectId, evidence, row);
    await this.pool.query(
      `INSERT INTO tool_permission_decisions(id,owner_id,run_id,session_id,call_id,capability,executor_key,mode,rule,decision,created_at,evidence)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT(run_id,call_id,evidence) DO NOTHING`,
      [
        row.id,
        subjectId,
        row.runId,
        row.sessionId,
        callId,
        capability,
        row.executorKey,
        row.mode,
        rule,
        decision,
        row.createdAt,
        evidence
      ]
    );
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
    if (this.storage)
      return (await this.storage.toolDecisions?.(owner, executor, before, sessionId)) ?? [];
    return (
      await this.pool.query<ToolPermissionDecision>(
        `SELECT id,run_id AS "runId",session_id AS "sessionId",call_id AS "callId",capability,executor_key AS "executorKey",mode,rule,decision,created_at AS "createdAt"
       FROM tool_permission_decisions WHERE owner_id=$1 AND ($2::text IS NULL OR executor_key=$2) AND ($3::text IS NULL OR id < $3) AND ($4::text IS NULL OR session_id=$4) ORDER BY id DESC LIMIT 100`,
        [owner, executor, before ?? null, sessionId ?? null]
      )
    ).rows;
  }

  async records(
    source: IdentityAuthentication,
    executorKey = 'builtin:assistant'
  ): Promise<CapabilityAuthorizationRecord[]> {
    const { subjectId } = await this.identity(source);
    if (this.storage) return (await this.storage.records?.(subjectId, executorKey)) ?? [];
    const result = await this.pool.query(
      `SELECT id,run_id AS "runId",call_id AS "callId",capability,executor_key AS "executorKey",basis,revision,created_at AS "createdAt"
      FROM capability_authorization_records WHERE account_id=$1 AND ($2::text IS NULL OR executor_key=$2) ORDER BY created_at DESC LIMIT 100`,
      [subjectId, executorKey === SYSTEM_PERMISSION_KEY ? null : executorKey]
    );
    return result.rows.map((row) => ({ ...row, createdAt: row.createdAt.toISOString() }));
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
    const grants = await this.list(actor);
    const definitions = this.definitions();
    const snapshot = await this.contextsFor(
      actor,
      definitions.map((d) => d.id),
      executorKey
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
          canAuthorize:
            d.registered &&
            current.contexts.some(
              (c) =>
                c.canRemember &&
                (!isEnterpriseDirectoryCapability(d) || c.kind !== 'personal') &&
                (!d.tenantId || d.tenantId === c.tenantId)
            ),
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
      taskDelegations:
        (await this.taskDelegations()?.list(
          identity.contexts,
          executorKey === SYSTEM_PERMISSION_KEY ? null : executorKey
        )) ?? [],
      taskConfirmations: await this.officeTaskConfirmations(actor, executorKey),
      grants,
      executorNames: {
        ...Object.fromEntries(executors.map((e) => [e.key, e.name])),
        [SYSTEM_PERMISSION_KEY]: 'KeeCo 系统'
      },
      executors: [...new Set([...executors.map((e) => e.key), ...grants.map((g) => g.executorKey)])]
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

  /** Reuse reads only within this operation. Never cache account or policy authority
   * across requests: revocation must be visible on the next runtime check. */
  async contextsFor(
    source: IdentityAuthentication,
    capabilities: string[],
    executorKey = 'builtin:assistant',
    args?: Record<string, unknown>,
    includeAccountSettings = true
  ) {
    const identity = await this.identity(source);
    const ids = [...new Set(capabilities)];
    const policies = this.storage
      ? {
          rows: await this.storage.policies(
            ids,
            identity.contexts.filter((c) => c.kind !== 'personal').map((c) => c.tenantId)
          )
        }
      : await this.pool.query<{
          capability: string;
          tenant_id: string;
          allow_use: boolean;
          allow_delegation: boolean;
          allow_persistent: boolean;
          require_confirmation?: boolean;
          revision: number;
        }>(
          `SELECT capability,tenant_id,allow_use,allow_delegation,allow_persistent,require_confirmation,revision
       FROM capability_enterprise_policies WHERE capability=ANY($1::text[]) AND tenant_id=ANY($2::text[])`,
          [ids, identity.contexts.filter((c) => c.kind !== 'personal').map((c) => c.tenantId)]
        );
    const settingGroups = new Map<string, string[]>();
    const settingIds = includeAccountSettings ? ids : [];
    for (const id of settingIds) {
      const key = this.applicationPolicyKey(id) ?? executorKey;
      settingGroups.set(key, [
        ...(settingGroups.get(key) ?? []),
        this.applicationPolicyCapability(id, args)
      ]);
    }
    const settings = !settingIds.length
      ? { rows: [] }
      : this.storage
        ? {
            rows: (
              await Promise.all(
                [...settingGroups].map(([key, ids]) =>
                  this.storage!.settings(identity.subjectId, ids, key)
                )
              )
            ).flat()
          }
        : await this.pool.query<{
            capability: string;
            enabled: boolean;
            mode: CapabilitySettingMode | null;
            revision: number;
            authorization_scope: CapabilityAuthorizationScope | null;
            migrated_from?: string | null;
          }>(
            `SELECT capability,enabled,mode,revision,authorization_scope,migrated_from FROM account_capability_settings
       WHERE account_id=$1 AND capability=ANY($2::text[]) AND executor_key=$3`,
            [identity.subjectId, settingIds, executorKey]
          );
    const settingsById = new Map(settings.rows.map((r) => [r.capability, r]));
    const systemIds = settingIds.filter((id) => !this.applicationPolicyKey(id));
    const systemSettings =
      executorKey === SYSTEM_PERMISSION_KEY
        ? settings.rows
        : systemIds.length
          ? this.storage
            ? await this.storage.settings(identity.subjectId, systemIds, SYSTEM_PERMISSION_KEY)
            : (
                await this.pool.query<(typeof settings.rows)[number]>(
                  `SELECT capability,enabled,mode,revision,authorization_scope,migrated_from FROM account_capability_settings
             WHERE account_id=$1 AND capability=ANY($2::text[]) AND executor_key=$3`,
                  [identity.subjectId, systemIds, SYSTEM_PERMISSION_KEY]
                )
              ).rows
          : [];
    const systemById = new Map(systemSettings.map((row) => [row.capability, row]));
    const policiesById = new Map<string, Map<string, (typeof policies.rows)[number]>>();
    for (const policy of policies.rows) {
      const tenants = policiesById.get(policy.capability) ?? new Map();
      tenants.set(policy.tenant_id, policy);
      policiesById.set(policy.capability, tenants);
    }
    return {
      identity,
      capabilities: new Map(
        ids.map((id) => {
          const systemSetting = !this.applicationPolicyKey(id) ? systemById.get(id) : undefined;
          const setting =
            systemSetting ?? settingsById.get(this.applicationPolicyCapability(id, args));
          const policies = policiesById.get(id);
          return [
            id,
            {
              enabled: setting?.enabled === true && !!setting.authorization_scope,
              configured: setting !== undefined,
              settingsExecutorKey: systemSetting
                ? SYSTEM_PERMISSION_KEY
                : (this.applicationPolicyKey(id) ?? executorKey),
              mode: setting
                ? (setting.mode ?? (setting.enabled ? 'allow' : 'deny'))
                : ('unset' as CapabilitySettingMode),
              authorizationScope: setting?.authorization_scope,
              settingsRevision: setting?.revision ?? 0,
              migratedFrom: setting?.migrated_from ?? null,
              subjectId: identity.subjectId,
              contexts: identity.contexts
                .filter((c) => {
                  const policy = policies?.get(c.tenantId);
                  return (
                    c.kind === 'personal' ||
                    (policy?.allow_use === true && policy.allow_delegation === true)
                  );
                })
                .map((c) => ({
                  ...c,
                  requiresConfirmation:
                    c.kind !== 'personal' &&
                    policies?.get(c.tenantId)?.require_confirmation === true,
                  canRemember:
                    c.kind === 'personal' || policies?.get(c.tenantId)?.allow_persistent === true,
                  policyRevision:
                    c.kind === 'personal' ? null : (policies?.get(c.tenantId)?.revision ?? null)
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
    args?: Record<string, unknown>,
    includeAccountSettings = true
  ) {
    return (
      await this.contextsFor(source, [capability], executorKey, args, includeAccountSettings)
    ).capabilities.get(capability)!;
  }

  async setEnabled(
    source: IdentityAuthentication,
    capability: string,
    enabled: boolean,
    revision: number,
    executorKey = 'builtin:assistant'
  ) {
    const { changes } = await this.updateSettings(
      source,
      [{ capability, revision }],
      enabled,
      undefined,
      executorKey
    );
    const result = changes[0]!;
    return { enabled: result.enabled, revision: result.revision };
  }

  async setEnabledBatch(
    source: IdentityAuthentication,
    items: { capability: string; revision: number; definitionDigest: string }[],
    enabled: boolean,
    executorKey = 'builtin:assistant'
  ) {
    if (
      !items.length ||
      items.length > 500 ||
      new Set(items.map((i) => i.capability)).size !== items.length
    )
      throw new Error('invalid_capability_batch');
    return this.updateSettings(source, items, enabled, undefined, executorKey);
  }

  async setMode(
    source: IdentityAuthentication,
    item: { capability: string; revision: number; definitionDigest: string },
    mode: CapabilitySettingMode,
    executorKey = 'builtin:assistant'
  ) {
    return this.updateSettings(source, [item], mode === 'allow', mode, executorKey);
  }

  private async updateSettings(
    source: IdentityAuthentication,
    items: { capability: string; revision: number; definitionDigest?: string }[],
    enabled: boolean,
    mode: CapabilitySettingMode = enabled ? 'allow' : 'deny',
    executorKey = 'builtin:assistant'
  ) {
    source = structuredClone(source);
    items = structuredClone(items);
    const actor = await this.identity(source);
    const application = executorKey.startsWith('application:')
      ? this.applicationSettings?.policyFor?.(
          actor.subjectId,
          executorKey.slice('application:'.length)
        )
      : null;
    if (
      application
        ? items.some((item) => !application.capabilities.includes(item.capability))
        : executorKey !== SYSTEM_PERMISSION_KEY &&
          !(await this.executors(source)).some((e) => e.key === executorKey)
    )
      throw new Error('executor_authorization_required');
    if (
      items.some(
        (item) =>
          this.applicationPolicyKey(item.capability) &&
          this.applicationPolicyKey(item.capability) !== executorKey
      )
    )
      throw new Error('application_policy_required');
    const current = await this.contextsFor(
      source,
      items.map((i) => i.capability),
      executorKey
    );
    if (
      executorKey !== SYSTEM_PERMISSION_KEY &&
      [...current.capabilities.values()].some(
        (value) => value.settingsExecutorKey === SYSTEM_PERMISSION_KEY
      )
    )
      throw new Error('system_permission_required');
    const { subjectId, contexts } = current.identity;
    const definitions = new Map(
      this.definitionsFor(contexts).map((d) => [d.id, structuredClone(d)])
    );
    const updates = items.map((item) => {
      const definition = definitions.get(item.capability);
      if (definition && this.isSessionInternal(definition))
        throw new Error('session_capability_default_required');
      if (item.definitionDigest && item.definitionDigest !== permissionDigest(definition))
        throw new Error('capability_definition_changed');
      if (
        !definition ||
        (definition.tenantId && !contexts.some((c) => c.tenantId === definition.tenantId))
      )
        throw new Error('capability_unavailable');
      const available = current.capabilities
        .get(item.capability)!
        .contexts.filter(
          (c) =>
            c.canRemember &&
            (!isEnterpriseDirectoryCapability(definition) || c.kind !== 'personal') &&
            (!definition.tenantId || c.tenantId === definition.tenantId)
        );
      if (enabled && (!definition.registered || !available.length))
        throw new Error('capability_authorization_unavailable');
      return {
        capability: item.capability,
        revision: item.revision,
        scope: enabled
          ? {
              contextIds: available.map((c) => c.id).sort(),
              ...(definition.instances
                ? {
                    contractDigests: definition.instances
                      .filter((i) =>
                        available.some(
                          (c) =>
                            c.id === i.scope.principal?.subjectId && c.tenantId === i.scope.tenantId
                        )
                      )
                      .map(instanceContractDigest)
                      .sort()
                  }
                : {}),
              ...('schema' in definition
                ? { definitionDigest: permissionDigest(definition.schema) }
                : {})
            }
          : null
      };
    });
    const verify = async (view: CapabilityPermissions = this) => {
      const authority = await view.contextsFor(
        source,
        items.map((i) => i.capability),
        executorKey
      );
      if (
        authority.identity.subjectId !== subjectId ||
        (application
          ? view.applicationSettings?.policyFor?.(
              authority.identity.subjectId,
              executorKey.slice('application:'.length)
            )?.key !== executorKey
          : executorKey !== SYSTEM_PERMISSION_KEY &&
            !(await view.executors(source)).some((e) => e.key === executorKey))
      )
        throw new Error('executor_authorization_required');
      if (
        [...authority.capabilities].some(
          ([id, value]) =>
            value.settingsExecutorKey !== current.capabilities.get(id)?.settingsExecutorKey
        )
      )
        throw new Error('permission_scope_changed');
      const latest = new Map(
        view.definitionsFor(authority.identity.contexts).map((d) => [d.id, d])
      );
      for (const item of items) {
        if (
          permissionDigest(definitions.get(item.capability)) !==
          permissionDigest(latest.get(item.capability))
        )
          throw new Error('capability_definition_changed');
        const ids = updates.find((u) => u.capability === item.capability)!.scope?.contextIds;
        if (enabled && ids) {
          const qualifying = (value: Awaited<ReturnType<CapabilityPermissions['contexts']>>) =>
            value.contexts
              .filter((c) => ids.includes(c.id))
              .map(contextGrantAuthority)
              .sort((a, b) => a.id.localeCompare(b.id));
          if (
            permissionDigest(qualifying(current.capabilities.get(item.capability)!)) !==
            permissionDigest(qualifying(authority.capabilities.get(item.capability)!))
          )
            throw new Error('permission_scope_changed');
        }
      }
    };
    if (this.storage)
      return this.storage.updateSettings(
        subjectId,
        updates,
        enabled,
        () => verify(),
        mode,
        executorKey
      );
    // Resolve identity before taking a client, so even a one-connection pool can
    // complete. All writes and audit events still share one atomic transaction.
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await this.participation.lockAuthorizationContexts(
        source,
        enabled ? updates.flatMap((u) => u.scope?.contextIds ?? []) : [],
        client
      );
      const changed = [...new Set(updates.map((update) => update.capability))].sort();
      if (executorKey.startsWith('application:')) {
        for (const capability of changed)
          await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
            JSON.stringify([subjectId, capability])
          ]);
      }
      for (const capability of changed)
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
          `${subjectId}:${executorKey}:${capability}`
        ]);
      await client.query(
        'SELECT tenant_id FROM capability_enterprise_policies WHERE tenant_id=ANY($1::text[]) AND capability=ANY($2::text[]) ORDER BY tenant_id,capability FOR SHARE',
        [
          contexts.filter((c) => c.kind !== 'personal').map((c) => c.tenantId),
          items.map((i) => i.capability)
        ]
      );
      await verify(this.transactionView(client));
      const policyBases = new Map<string, AuthorizationBasisRef[]>();
      for (const update of updates)
        policyBases.set(
          update.capability,
          await this.policyBasis(
            client,
            update.capability,
            update.scope?.contextIds ?? [],
            current.capabilities.get(update.capability)!.contexts
          )
        );
      const result = await client.query<{
        capability: string;
        enabled: boolean;
        revision: number;
        authorization_scope: unknown;
      }>(
        `WITH input AS (
           SELECT * FROM jsonb_to_recordset($2::jsonb) AS i(capability text, revision integer, scope jsonb)
         )
         INSERT INTO account_capability_settings(account_id,capability,enabled,revision,authorization_scope,mode,executor_key)
         SELECT $1,i.capability,$3,i.revision+1,i.scope,$4,$5 FROM input i
         WHERE i.revision=0 OR EXISTS (
           SELECT 1 FROM account_capability_settings s
           WHERE s.account_id=$1 AND s.capability=i.capability AND s.revision=i.revision AND s.executor_key=$5
         )
         ORDER BY i.capability COLLATE "C"
         ON CONFLICT(account_id,executor_key,capability) DO UPDATE SET
           enabled=EXCLUDED.enabled, authorization_scope=EXCLUDED.authorization_scope, mode=EXCLUDED.mode,migrated_from=NULL,
           revision=EXCLUDED.revision, updated_at=now()
         WHERE account_capability_settings.revision=EXCLUDED.revision-1
         RETURNING capability,enabled,revision,authorization_scope`,
        [subjectId, JSON.stringify(updates), enabled, mode, executorKey]
      );
      if (result.rows.length !== items.length) throw new Error('capability_setting_conflict');
      const events = result.rows.map((r) => ({
        id: newEntityId(),
        capability: r.capability,
        revision: r.revision,
        scope: r.authorization_scope,
        basis: policyBases.get(r.capability)!
      }));
      await client.query(
        `INSERT INTO account_capability_setting_events(id,account_id,capability,enabled,revision,authorization_scope,mode,executor_key,policy_basis)
         SELECT e.id,$1,e.capability,$3,e.revision,e.scope,$4,$5,e.basis
         FROM jsonb_to_recordset($2::jsonb) AS e(id text,capability text,revision integer,scope jsonb,basis jsonb)`,
        [subjectId, JSON.stringify(events), enabled, mode, executorKey]
      );
      await verify(this.transactionView(client));
      for (const update of updates) {
        const currentBasis = await this.policyBasis(
          client,
          update.capability,
          update.scope?.contextIds ?? [],
          current.capabilities.get(update.capability)!.contexts
        );
        if (permissionDigest(currentBasis) !== permissionDigest(policyBases.get(update.capability)))
          throw new Error('policy_evidence_changed');
      }
      await this.verifyPolicyEvents(client, subjectId, executorKey, events);
      await client.query('COMMIT');
      return {
        changes: result.rows.map(({ capability, enabled, revision }) => ({
          capability,
          enabled,
          mode,
          revision
        }))
      };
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
    const policy = await this.contextsFor(permissionSource(principal), members, offer.executorKey);
    const contracts = members.flatMap((id) => {
      const current = policy.capabilities.get(id),
        definition = this.definition(id, run);
      if (
        !current ||
        current.mode === 'deny' ||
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
    offer.canRemember = false;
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
      args,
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
    if (!offer || (await this.refusedFor(run, offer))) return null;
    await this.folderReadScope(run, offer);
    if (capability === 'catalog.consult' && offer.scope.kind === 'resources') {
      const expiresAt = taskScopeExpiry(run);
      const candidate = run.binding?.catalogCandidates?.find(
        (c) => c.kind === args.kind && c.id === args.id
      );
      if (
        !candidate ||
        !expiresAt ||
        typeof args.task !== 'string' ||
        run.parentRunId ||
        run.binding?.agent ||
        run.binding?.agentDebug
      )
        return null;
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
      )
        offer.taskScope = { title: '使用所选能力处理这部分任务', expiresAt };
      offer.scopeLabel =
        '将本次调用中的任务内容交给所选' +
        (candidate.kind === 'agent' ? '智能体' : '技能') +
        '，在当前模型中处理。';
      offer.canRemember = false;
    }
    const scopedCapability = scopedTaskCapability(offer);
    if (scopedCapability && (await this.refusedFor(run, offer, scopedCapability))) return null;
    if (
      offer?.scope.kind === 'resources' &&
      !offer.requiresConfirmation &&
      ['on_demand', 'on_risk'].includes(effectiveApprovalMode(run) ?? '') &&
      (capability === 'office.render' || capability === 'session.office') &&
      (capability !== 'session.office' || args.operation === 'render')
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
          offer.canRemember = false;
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
        offer.canRemember = false;
      }
    }
    return offer;
  }

  private async refusedFor(run: RunRecord, offer: PermissionOffer, scopedCapability?: string) {
    const capability = scopedCapability ?? offer.capability;
    const revision = refusalSettingsRevision(offer, scopedCapability);
    return this.storage
      ? this.storage.refused?.(run.id, offer.executorKey, capability, revision)
      : (
          await this.pool.query(
            'SELECT 1 FROM capability_run_refusals WHERE run_id=$1 AND executor_key=$2 AND capability=$3 AND settings_revision=$4',
            [run.id, offer.executorKey, capability, revision]
          )
        ).rowCount;
  }

  async denialReason(run: RunRecord, capability: string, args: Record<string, unknown>) {
    const definition = this.definition(capability, run);
    if (!definition?.registered)
      return { code: 'CAPABILITY_UNAVAILABLE', message: '此能力当前不可用。' };
    if (!run.input.principal)
      return { code: 'CAPABILITY_IDENTITY_REQUIRED', message: '当前执行身份无法使用此能力。' };
    const context = await this.contexts(
      permissionSource(run.input.principal),
      capability,
      permissionExecutor(run, capability),
      args
    );
    if (this.usesProviderAvailability(capability, run))
      return { code: 'CAPABILITY_UNAVAILABLE', message: '当前插件或所需资源不可用。' };
    if (context.mode === 'deny' && !this.isSessionInternal(definition, args))
      return {
        code: 'CAPABILITY_DISABLED',
        message: `「${definition.title}」的访问权限已关闭。可在授权页修改。`
      };
    if (this.offerFromContext(run, capability, args, context))
      return {
        code: 'CAPABILITY_TASK_REFUSED',
        message: `你已拒绝本任务使用「${definition.title}」。修改授权或执行权限后可重新申请。`
      };
    if (definition.tenantId && definition.tenantId !== run.tenantId)
      return {
        code: 'CAPABILITY_RESOURCE_SCOPE_DENIED',
        boundary: permissionDigest(['tenant', run.tenantId, definition.tenantId]),
        message: '当前任务无权使用此资源范围内的能力。'
      };
    return {
      code: 'CAPABILITY_POLICY_DENIED',
      message: '当前资源权限或企业使用、委托策略不允许此操作。'
    };
  }

  /** A refusal lasts until this task's mode or the executor's setting changes. */
  private async refusalFor(
    run: RunRecord,
    capability: string,
    args: Record<string, unknown>,
    callId: string
  ) {
    const offer = await this.offer(run, capability, args);
    if (!offer || !run.input.principal) return null;
    const scopedCapability = scopedTaskCapability(offer);
    if (
      !scopedCapability &&
      (await this.allows(permissionSource(run.input.principal), offer, run, args))
    )
      return null;
    return {
      id: newEntityId(),
      runId: run.id,
      executorKey: offer.executorKey,
      capability: scopedCapability ?? capability,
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
    if (this.storage) {
      await this.storage.refuse?.(input);
      return;
    }
    await this.pool.query(
      `INSERT INTO capability_run_refusals(id,run_id,executor_key,capability,settings_revision,policy_revision,source_call_id)
      VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(run_id,executor_key,capability) DO UPDATE SET
      settings_revision=EXCLUDED.settings_revision,policy_revision=EXCLUDED.policy_revision,source_call_id=EXCLUDED.source_call_id`,
      [
        input.id,
        input.runId,
        input.executorKey,
        input.capability,
        input.settingsRevision,
        input.policyRevision,
        input.callId
      ]
    );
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
    if (this.storage) {
      if (!this.storage.reject) throw new Error('permission_rejection_unavailable');
      return this.storage.reject({ run, callId, digest, principal, refusal });
    }
    const persist = async (
      client: PoolClient,
      current: RunRecord,
      tool: string,
      args: Record<string, unknown>
    ) => {
      const value = await refusal(current, tool, args);
      if (!value) return;
      await client.query(
        `INSERT INTO capability_run_refusals(id,run_id,executor_key,capability,settings_revision,policy_revision,source_call_id)
        VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(run_id,executor_key,capability) DO UPDATE SET
        settings_revision=EXCLUDED.settings_revision,policy_revision=EXCLUDED.policy_revision,source_call_id=EXCLUDED.source_call_id`,
        [
          value.id,
          value.runId,
          value.executorKey,
          value.capability,
          value.settingsRevision,
          value.policyRevision,
          value.callId
        ]
      );
    };
    const store = this.managed!.runs(this.pool);
    if ((await store.listCalls(run.id)).some((call) => call.id === callId)) {
      const result = await store.decideApproval(
        {
          runId: run.id,
          callId,
          requestDigest: digest,
          decision: 'rejected',
          principal,
          now: new Date()
        },
        async (client, current, call, outcome) => {
          if (outcome === 'decided')
            await persist(client, current, call.capabilityId, toolUserArguments(call.input));
        }
      );
      if (result.outcome === 'rejected') throw new Error('permission_request_stale');
      return;
    }
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const locked = (
        await client.query(
          "SELECT input,approval_policy FROM agent_runs WHERE id=$1 AND status='running' AND NOT (barrier->>'active')::boolean FOR UPDATE",
          [run.id]
        )
      ).rows[0];
      if (!locked || locked.input.principal?.subject.id !== principal.subject.id)
        throw new Error('permission_request_stale');
      const current = { ...run, input: locked.input, approvalPolicy: locked.approval_policy };
      const row = (
        await client.query(
          "SELECT * FROM agent_run_tool_approvals WHERE run_id=$1 AND call_id=$2 AND arguments_digest=$3 AND status='pending' AND expires_at>now() FOR UPDATE",
          [run.id, callId, digest]
        )
      ).rows[0];
      if (!row) throw new Error('permission_request_stale');
      await persist(
        client,
        current,
        row.tool_name,
        typeof row.arguments_json === 'string'
          ? JSON.parse(row.arguments_json)
          : (row.arguments_json ?? {})
      );
      await client.query(
        "UPDATE agent_run_tool_approvals SET status='rejected',decided_at=now(),decided_by=$3 WHERE run_id=$1 AND call_id=$2",
        [run.id, callId, principal.subject.id]
      );
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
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
      const current = await this.contextsFor(permissionSource(principal), group, executorKey);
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
    const { contexts, enabled, mode, authorizationScope } = context;
    const providerEnabled = this.usesProviderAvailability(capability, run);
    if (!providerEnabled && mode === 'deny' && !this.isSessionInternal(definition, args))
      return null;
    const authorized = contexts;
    const relevant = definition.delegated
      ? authorized.filter(
          (c) => !isEnterpriseDirectoryCapability(definition) || c.kind !== 'personal'
        )
      : authorized.filter((c) => c.tenantId === run.tenantId);
    if (!relevant.length) return null;
    const approvalMode = effectiveApprovalMode(run);
    const requiresConfirmation =
      relevant.some((context) => context.requiresConfirmation) ||
      (capability === 'project.shell.run' &&
        Array.isArray(args.httpsHosts) &&
        args.httpsHosts.length > 0);
    const sideEffect = 'sideEffect' in definition ? definition.sideEffect : 'external-unknown';
    const sessionId = run.input.sessionContext?.sessionId ?? run.id;
    if (!definition.delegated && !sessionId) return null;
    const scope: PermissionScope = {
      kind: 'resources',
      ...(definition.instances?.length
        ? { contractDigests: definition.instances.map(instanceContractDigest).sort() }
        : {}),
      contextIds: relevant.map((c) => c.id).sort(),
      ...('schema' in definition ? { definitionDigest: permissionDigest(definition.schema) } : {})
    };
    return {
      capability,
      title: definition.title,
      executorKey: permissionExecutor(run, capability),
      scope,
      scopeLabel: definition.delegated
        ? relevant.map((c) => c.name).join('、') + '中当前有权读取的资源'
        : context.settingsExecutorKey === SYSTEM_PERMISSION_KEY
          ? 'KeeCo 在所列资源范围内使用这项能力；仍受资源权限和执行环境限制'
          : '当前智能体在所列资源范围内使用这项能力；仍受资源权限和执行环境限制',
      ...(providerEnabled ? { providerEnabled: true } : {}),
      canRemember:
        !providerEnabled &&
        !this.isApplicationCapability(capability) &&
        relevant.every((c) => c.canRemember) &&
        !run.binding?.agentDebug,
      canAllowTask: !providerEnabled,
      requiresConfirmation,
      settingsRevision: context.settingsRevision,
      ...(context.settingsExecutorKey === SYSTEM_PERMISSION_KEY
        ? { settingsPolicyKey: SYSTEM_PERMISSION_KEY }
        : {}),
      confirmationRequired:
        requiresConfirmation ||
        (!this.isSessionInternal(definition, args) &&
          modeRequiresToolApproval(approvalMode, sideEffect)),
      accountAuthorized:
        (enabled &&
          authorizationCoversDefinition(
            authorizationScope,
            this.applicationPolicyDefinition(capability, definition, run, args)
          ) &&
          relevant.every((c) => c.canRemember && authorizationScope?.contextIds.includes(c.id))) ||
        this.isSessionInternal(definition, args)
    };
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
    if (this.storage)
      return [
        { key: 'builtin:assistant', name: 'KeeCo 内置助手' },
        ...external,
        ...(await this.storage.executors(contexts.map((c) => c.tenantId)))
      ];
    const installed = await this.pool.query(
      `SELECT i.id,i.agent_id,a.name FROM agent_installations i
      JOIN agents a ON a.id=i.agent_id WHERE i.tenant_id=ANY($1::text[]) AND i.status='installed'
      ORDER BY a.name,i.id`,
      [contexts.map((c) => c.tenantId)]
    );
    return [
      { key: 'builtin:assistant', name: 'KeeCo 内置助手' },
      ...external,
      ...installed.rows.map((r) => ({ key: `agent:${r.agent_id}:${r.id}`, name: r.name as string }))
    ];
  }

  async list(source: IdentityAuthentication): Promise<CapabilityAuthorization[]> {
    const { subjectId } = await this.identity(source);
    if (this.storage) return this.storage.list(subjectId);
    const result = await this.pool.query(
      'SELECT * FROM capability_authorizations WHERE account_id=$1 ORDER BY updated_at DESC LIMIT 500',
      [subjectId]
    );
    return result.rows.map((r) => ({
      id: r.id,
      executorKey: r.executor_key,
      capability: r.capability,
      scope: r.scope,
      revision: r.revision,
      revokedAt: r.revoked_at?.toISOString() ?? null,
      createdAt: r.created_at.toISOString(),
      sourceRunId: r.source_run_id
    }));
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

  async matchesTaskGrant(run: RunRecord, offer: PermissionOffer): Promise<boolean> {
    const origins =
      offer.scope.kind === 'resources' &&
      offer.scope.officeThemePreview &&
      !offer.requiresConfirmation &&
      ['on_demand', 'on_risk'].includes(effectiveApprovalMode(run) ?? '')
        ? ((await this.officeTasks()?.lineage(run)) ?? [run])
        : [run];
    for (const origin of origins) {
      const grant = this.storage
        ? await this.storage.taskGrant?.(
            origin.id,
            taskPermissionKey(
              offer.executorKey,
              offer.settingsPolicyKey === SYSTEM_PERMISSION_KEY
                ? SYSTEM_PERMISSION_KEY
                : offer.executorKey
            ),
            taskGrantCapability(offer)
          )
        : (
            await this.pool.query<{
              scope: PermissionScope;
              settingsRevision: number;
              policyRevision: number;
            }>(
              `SELECT scope,settings_revision AS "settingsRevision",policy_revision AS "policyRevision" FROM capability_task_delegations WHERE run_id=$1 AND executor_key=$2 AND capability=$3 AND resource_key='' AND scope->>'revokedAt' IS NULL`,
              [
                origin.id,
                taskPermissionKey(
                  offer.executorKey,
                  offer.settingsPolicyKey === SYSTEM_PERMISSION_KEY
                    ? SYSTEM_PERMISSION_KEY
                    : offer.executorKey
                ),
                taskGrantCapability(offer)
              ]
            )
          ).rows[0];
      if (
        grant &&
        !(
          grant.scope.kind === 'resources' &&
          grant.scope.officeThemePreview &&
          Date.now() >= origin.createdAt.getTime() + 24 * 60 * 60 * 1000
        ) &&
        ((offer.scope.kind === 'resources' && offer.scope.taskRead) ||
          grant.settingsRevision === offer.settingsRevision) &&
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
    completion?: import('./office-task-permission.js').OfficeTaskCompletion,
    explicitOnly = false,
    callId?: string
  ): Promise<boolean> {
    const { contexts, enabled, authorizationScope, mode } = await this.contexts(
      source,
      offer.capability,
      offer.executorKey,
      args,
      !this.usesProviderAvailability(offer.capability, run)
    );
    const definition = this.definition(offer.capability, run);
    const scopeIds =
      offer.scope.kind === 'resources' ? offer.scope.contextIds : [offer.scope.contextId];
    if (
      !definition?.registered ||
      !scopeIds.length ||
      scopeIds.some(
        (id) =>
          !id ||
          !contexts.some(
            (c) => c.id === id && (!definition.tenantId || c.tenantId === definition.tenantId)
          )
      )
    )
      return false;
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
      const external = permissionExecutorForAgent(offer.capability);
      if (external) {
        const parent = await this.contexts(
          source,
          `external.${external}.run`,
          `external:${external}`
        );
        return (
          parent.enabled &&
          scopeIds.every((id) => !!id && parent.authorizationScope?.contextIds.includes(id))
        );
      }
      if (this.managedPool && offer.capability.startsWith('computer.')) {
        const parent = await this.contexts(source, 'computer.open', 'builtin:assistant');
        return (
          parent.enabled &&
          scopeIds.every((id) => !!id && parent.authorizationScope?.contextIds.includes(id))
        );
      }
      return true;
    }
    if (
      (mode === 'deny' && !this.isSessionInternal(definition, args)) ||
      (run && offer.executorKey !== permissionExecutor(run, offer.capability))
    )
      return false;
    if (definition?.instances && !run) return false;
    if (scopedTaskCapability(offer)) {
      if (!run || !args) return false;
      const live = await this.offer(run, offer.capability, args);
      if (!live || !scopeCovers(offer.scope, live.scope)) return false;
    }
    if (
      !explicitOnly &&
      mode === 'unset' &&
      run &&
      !offer.requiresConfirmation &&
      ['on_demand', 'on_risk'].includes(effectiveApprovalMode(run) ?? '') &&
      this.trustedReadScope(run, offer.capability) === 'pinned-instructions' &&
      (typeof args?.name === 'string'
        ? args.path === undefined &&
          args.revisionId === undefined &&
          run.binding?.catalogCandidates?.some((c) => c.kind === 'skill')
        : run.binding?.skills.length &&
          (args?.revisionId === undefined
            ? args?.path === undefined
            : run.binding.skills.some((skill) => skill.revisionId === args.revisionId)))
    )
      return true;
    // The scheduler scopes these lookups to the signed-in owner. An interactive
    // assistant can inspect that owner's tasks without a saved capability grant.
    if (
      !explicitOnly &&
      mode === 'unset' &&
      run?.input.sessionContext &&
      run.input.principal?.subject.kind === 'user' &&
      ['trusted-local', 'http-session', 'ws-session', 'http-device', 'peer-device'].includes(
        run.input.principal.source
      ) &&
      !run.input.principal.delegatedBy &&
      offer.executorKey === 'builtin:assistant' &&
      definition.id === definition.capability &&
      'provider' in definition &&
      definition.provider?.kind === 'builtin' &&
      definition.provider.id === '@keeco/automation' &&
      definition.sideEffect === 'none' &&
      automationCreatorTools.some((tool) => tool.id === definition.id && tool.sideEffect === 'none')
    )
      return true;
    if (
      !explicitOnly &&
      run &&
      args &&
      (await this.officeTaskAllows(run, offer.capability, args, completion))
    )
      return true;
    if (
      !explicitOnly &&
      run &&
      (await this.allowsTaskDelegation(
        run,
        offer,
        args,
        callId && (callId.startsWith('tool:') ? callId : 'tool:' + callId)
      ))
    )
      return true;
    if (run && (await this.matchesTaskGrant(run, offer))) return true;
    if (!explicitOnly && definition?.registered && this.isSessionInternal(definition, args))
      return !!run && contexts.some((context) => context.tenantId === run.tenantId);
    if (
      !explicitOnly &&
      run &&
      args &&
      callId &&
      effectiveApprovalMode(run) === 'on_risk' &&
      (await this.hasApprovedCall(run, offer.capability, args, callId))
    )
      return true;
    if (!enabled || !authorizationScope || !definition?.registered) return false;
    if (
      !authorizationCoversDefinition(
        authorizationScope,
        this.applicationPolicyDefinition(offer.capability, definition, run, args)
      )
    )
      return false;
    const ids = offer.scope.kind === 'resources' ? offer.scope.contextIds : [offer.scope.contextId];
    return (
      ids.length > 0 &&
      ids.every(
        (id) =>
          !!id &&
          authorizationScope.contextIds.includes(id) &&
          contexts.some(
            (c) =>
              c.id === id &&
              c.canRemember &&
              (!definition.tenantId || c.tenantId === definition.tenantId)
          )
      )
    );
  }

  /** Full access delegates only within the live task and its live parent chain. */
  async allowsTaskDelegation(
    run: RunRecord,
    offer: PermissionOffer,
    args?: Record<string, unknown>,
    callId?: string
  ): Promise<boolean> {
    if (retiredApplicationCall(offer.capability, run)) return false;
    if (
      this.isApplicationCapability(offer.capability) &&
      (!args || !(await this.applications?.matches(run, offer.capability, args, offer, callId)))
    )
      return false;
    if (offer.executorKey !== permissionExecutor(run, offer.capability)) return false;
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
        !(await this.questionContinuesUserTask(current, offer.capability)) &&
        !(await this.automationDelegates(current, offer.capability))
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
        current.input.principal?.subject.id !== run.input.principal?.subject.id
      )
        return false;
      if (!(await this.offer(current, offer.capability, {}))) return false;
    }
    return false;
  }

  private async questionContinuesUserTask(run: RunRecord, capability: string): Promise<boolean> {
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
      ![
        'trusted-local',
        'http-session',
        'ws-session',
        'http-device',
        'peer-device',
        'channel'
      ].includes(origin.source)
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
        (!ownerSelectedMode && effectiveApprovalMode(step) !== 'full_access')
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
    const consent = this.storage
      ? await this.storage.automationConsent?.(run)
      : (
          await this.pool.query(
            `SELECT a.input,a.prepared FROM automation_runs a JOIN agent_executions e ON e.automation_run_id=a.id
        WHERE e.native_run_id=$1 AND a.tenant_id=$2 AND a.owner_user_id=$3 AND a.status='running'`,
            [run.id, run.tenantId, run.input.principal?.subject.id]
          )
        ).rows[0];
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

  async save(
    source: IdentityAuthentication,
    offer: PermissionOffer,
    origin?: { runId: string; callId: string },
    connection?: PoolClient
  ) {
    source = structuredClone(source);
    offer = structuredClone(offer);
    origin = origin ? structuredClone(origin) : undefined;
    if (!offer.canRemember || !this.definition(offer.capability))
      throw new Error('persistent_permission_not_allowed');
    const grantScope = permissionScopeSchema.parse(offer.scope);
    if (grantScope.kind !== 'resources') throw new Error('persistent_scope_required');
    if (grantScope.officeTask || grantScope.taskRead || grantScope.recipient)
      throw new Error('pending_task_approval_required');
    offer.scope = grantScope;
    const inspect = async (view: CapabilityPermissions) => {
      const state = await view.contexts(source, offer.capability, offer.executorKey);
      if (state.mode === 'deny') throw new Error('capability_disabled');
      if (!(await view.executors(source)).some((e) => e.key === offer.executorKey))
        throw new Error('executor_authorization_required');
      const selected = state.contexts.filter((c) => grantScope.contextIds.includes(c.id));
      if (selected.length !== grantScope.contextIds.length || selected.some((c) => !c.canRemember))
        throw new Error('permission_scope_changed');
      const definition = view.definitionsFor(selected).find((d) => d.id === offer.capability);
      if (
        !definition?.registered ||
        view.isSessionInternal(definition) ||
        (isEnterpriseDirectoryCapability(definition) &&
          selected.some((c) => c.kind === 'personal')) ||
        (definition.tenantId && selected.some((c) => c.tenantId !== definition.tenantId)) ||
        !authorizationCoversDefinition(
          {
            contextIds: grantScope.contextIds,
            ...(grantScope.definitionDigest
              ? { definitionDigest: grantScope.definitionDigest }
              : {}),
            ...(grantScope.contractDigests ? { contractDigests: grantScope.contractDigests } : {})
          },
          definition
        ) ||
        grantScope.contractDigests?.some(
          (digest) =>
            !definition.instances?.some((instance) => instanceContractDigest(instance) === digest)
        )
      )
        throw new Error('capability_definition_changed');
      return {
        state,
        digest: permissionDigest({
          subjectId: state.subjectId,
          definition,
          contexts: selected.map(contextGrantAuthority).sort((a, b) => a.id.localeCompare(b.id)),
          executorKey: offer.executorKey,
          settingsExecutorKey: state.settingsExecutorKey
        })
      };
    };
    const authority = await inspect(this);
    const { subjectId, settingsRevision, settingsExecutorKey } = authority.state;
    if (offer.settingsRevision !== undefined && offer.settingsRevision !== settingsRevision)
      throw new Error('capability_setting_conflict');
    const client = connection ?? (await this.pool.connect());
    try {
      if (!connection) await client.query('BEGIN');
      await this.participation.lockAuthorizationContexts(source, grantScope.contextIds, client);
      await client.query(
        'SELECT tenant_id FROM capability_enterprise_policies WHERE tenant_id=ANY($1::text[]) AND capability=$2 ORDER BY tenant_id FOR SHARE',
        [
          authority.state.contexts
            .filter((c) => grantScope.contextIds.includes(c.id) && c.kind !== 'personal')
            .map((c) => c.tenantId),
          offer.capability
        ]
      );
      const verify = async () => {
        if ((await inspect(this.transactionView(client))).digest !== authority.digest)
          throw new Error('permission_scope_changed');
      };
      await verify();
      const policyBasis = await this.policyBasis(
        client,
        offer.capability,
        grantScope.contextIds,
        authority.state.contexts
      );
      if (offer.scope.kind !== 'resources') throw new Error('persistent_scope_required');
      const scope = {
        contextIds: offer.scope.contextIds,
        ...(offer.scope.contractDigests
          ? { contractDigests: [...offer.scope.contractDigests] }
          : {}),
        ...(offer.scope.definitionDigest ? { definitionDigest: offer.scope.definitionDigest } : {})
      };
      const settingEventId = newEntityId();
      // Save and revoke take this lock before either setting or grant rows.
      // Their inverse row order would otherwise deadlock under replacement.
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
        `${subjectId}:${settingsExecutorKey}:${offer.capability}`
      ]);
      const setting = await client.query(
        `INSERT INTO account_capability_settings
        (account_id,executor_key,capability,enabled,revision,authorization_scope,mode)
        VALUES($1,$2,$3,true,$4,$5,'allow') ON CONFLICT(account_id,executor_key,capability)
        DO UPDATE SET enabled=true,revision=EXCLUDED.revision,authorization_scope=EXCLUDED.authorization_scope,mode='allow',migrated_from=NULL,updated_at=now()
        WHERE account_capability_settings.revision=$4-1 RETURNING revision`,
        [subjectId, settingsExecutorKey, offer.capability, settingsRevision + 1, scope]
      );
      if (!setting.rowCount) throw new Error('capability_setting_conflict');
      await client.query(
        `INSERT INTO account_capability_setting_events
        (id,account_id,executor_key,capability,enabled,revision,authorization_scope,mode,policy_basis)
        VALUES($1,$2,$3,$4,true,$5,$6,'allow',$7::jsonb)`,
        [
          settingEventId,
          subjectId,
          settingsExecutorKey,
          offer.capability,
          settingsRevision + 1,
          scope,
          JSON.stringify(policyBasis)
        ]
      );
      if (offer.scope.kind === 'resources') {
        await client
          .query(
            `WITH changed AS (
          UPDATE capability_authorizations SET revoked_at=now(),revision=revision+1,updated_at=now()
          WHERE account_id=$1 AND executor_key=$2 AND capability=$3 AND revoked_at IS NULL
            AND scope_digest<>$4 RETURNING id,revision,setting_event_id
        ) SELECT id,revision,setting_event_id FROM changed`,
            [subjectId, settingsExecutorKey, offer.capability, permissionDigest(offer.scope)]
          )
          .then(async (changed) => {
            for (const row of changed.rows)
              await client.query(
                "INSERT INTO capability_authorization_events(id,authorization_id,account_id,action,revision,setting_event_id) VALUES($1,$2,$3,'revoke',$4,$5)",
                [newEntityId(), row.id, subjectId, row.revision, row.setting_event_id]
              );
          });
      }
      const result = await client.query(
        `INSERT INTO capability_authorizations(id,account_id,executor_key,capability,scope,scope_digest,source_run_id,source_call_id,setting_event_id)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT(account_id,executor_key,capability,scope_digest)
        DO UPDATE SET revoked_at=NULL,expires_at=NULL,revision=capability_authorizations.revision+1,updated_at=now(),source_run_id=EXCLUDED.source_run_id,source_call_id=EXCLUDED.source_call_id,setting_event_id=EXCLUDED.setting_event_id RETURNING id,revision`,
        [
          newEntityId(),
          subjectId,
          settingsExecutorKey,
          offer.capability,
          offer.scope,
          permissionDigest(offer.scope),
          origin?.runId ?? null,
          origin?.callId ?? null,
          settingEventId
        ]
      );
      const row = result.rows[0]!;
      await client.query(
        'INSERT INTO capability_authorization_events(id,authorization_id,account_id,action,revision,setting_event_id) VALUES($1,$2,$3,$4,$5,$6)',
        [newEntityId(), row.id, subjectId, 'grant', row.revision, settingEventId]
      );
      await verify();
      if (
        permissionDigest(
          await this.policyBasis(
            client,
            offer.capability,
            grantScope.contextIds,
            authority.state.contexts
          )
        ) !== permissionDigest(policyBasis)
      )
        throw new Error('policy_evidence_changed');
      await this.verifyPolicyEvents(client, subjectId, settingsExecutorKey, [
        { id: settingEventId, capability: offer.capability, basis: policyBasis }
      ]);
      if (!connection) await client.query('COMMIT');
      return { id: row.id as string, revision: row.revision as number };
    } catch (error) {
      if (!connection) await client.query('ROLLBACK');
      throw error;
    } finally {
      if (!connection) client.release();
    }
  }

  async revoke(source: IdentityAuthentication, id: string, revision: number) {
    source = structuredClone(source);
    const { subjectId } = await this.identity(source);
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await this.participation.lockAuthorizationContexts(source, [], client);
      const target = (
        await client.query(
          'SELECT executor_key,capability FROM capability_authorizations WHERE id=$1 AND account_id=$2',
          [id, subjectId]
        )
      ).rows[0];
      if (!target) throw new Error('authorization_conflict');
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
        `${subjectId}:${target.executor_key}:${target.capability}`
      ]);
      const previous = (
        await client.query(
          'SELECT setting_event_id FROM capability_authorizations WHERE id=$1 AND account_id=$2 FOR UPDATE',
          [id, subjectId]
        )
      ).rows[0];
      const grant = (
        await client.query(
          `UPDATE capability_authorizations SET revoked_at=now(),revision=revision+1,updated_at=now()
        WHERE id=$1 AND account_id=$2 AND revision=$3 AND revoked_at IS NULL RETURNING executor_key,capability,revision`,
          [id, subjectId, revision]
        )
      ).rows[0];
      if (!grant) throw new Error('authorization_conflict');
      await client.query(
        "INSERT INTO capability_authorization_events(id,authorization_id,account_id,action,revision,setting_event_id) VALUES($1,$2,$3,'revoke',$4,$5)",
        [newEntityId(), id, subjectId, grant.revision, previous?.setting_event_id ?? null]
      );
      const setting = (
        await client.query(
          `UPDATE account_capability_settings SET mode='unset',migrated_from=NULL,enabled=false,authorization_scope=NULL,revision=revision+1,updated_at=now()
        WHERE account_id=$1 AND executor_key=$2 AND capability=$3
          AND revision=(SELECT e.revision FROM account_capability_setting_events e
            WHERE e.id=$4 AND e.account_id=$1 AND e.executor_key=$2 AND e.capability=$3 AND e.mode='allow' AND e.enabled)
        RETURNING revision`,
          [subjectId, grant.executor_key, grant.capability, previous?.setting_event_id ?? null]
        )
      ).rows[0];
      if (setting)
        await client.query(
          `INSERT INTO account_capability_setting_events(id,account_id,executor_key,capability,enabled,revision,mode,policy_basis)
        VALUES($1,$2,$3,$4,false,$5,'unset','[]'::jsonb)`,
          [newEntityId(), subjectId, grant.executor_key, grant.capability, setting.revision]
        );
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  private async saveTask(
    client: PoolClient,
    run: RunRecord,
    offer: PermissionOffer,
    callId: string
  ) {
    const state = await this.transactionView(client).contexts(
      permissionSource(run.input.principal!),
      offer.capability,
      offer.executorKey
    );
    const result = await client.query(
      `INSERT INTO capability_task_delegations
      (id,run_id,executor_key,capability,scope,settings_revision,policy_revision,source_call_id,resource_key)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT(run_id,executor_key,capability,resource_key) DO UPDATE SET
      scope=EXCLUDED.scope,settings_revision=EXCLUDED.settings_revision,policy_revision=EXCLUDED.policy_revision,source_call_id=EXCLUDED.source_call_id RETURNING id`,
      [
        newEntityId(),
        run.id,
        taskPermissionKey(offer.executorKey, state.settingsExecutorKey),
        taskGrantCapability(offer),
        offer.scope,
        offer.settingsRevision ?? 0,
        run.approvalPolicy?.revision ?? 0,
        callId,
        officeTaskResourceKey(offer.scope.kind === 'resources' ? offer.scope : {}, callId)
      ]
    );
    return { id: result.rows[0].id as string, revision: 1 };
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

  /** Keeps remembered decision and current call approval atomic. Bridged and original
   * pending calls use the same grant owner and their own approval transaction. */
  async remember(
    run: RunRecord,
    callId: string,
    digest: string,
    principal: ExecutionPrincipal,
    offerDigest: string,
    taskOnly = false
  ) {
    const source = permissionSource(principal);
    await this.identity(source);
    if (
      run.input.principal?.subject.id !== principal.subject.id ||
      run.tenantId !== principal.tenantId
    )
      throw new Error('permission_owner_required');
    if (this.storage) {
      if (!this.storage.remember) throw new Error('persistent_permission_unavailable');
      return this.storage.remember({
        run,
        callId,
        digest,
        principal,
        offerDigest,
        taskOnly,
        settingsTarget: async (tool, args) => ({
          executorKey: (await this.contexts(source, tool, permissionExecutor(run, tool), args))
            .settingsExecutorKey,
          capability: this.applicationPolicyCapability(tool, args)
        }),
        offer: (current, tool, args) => this.offer(current, tool, args)
      });
    }
    const priorDecision = async (client: PoolClient) => {
      const prior = await client.query(
        `SELECT authorization_id AS id,revision FROM capability_permission_decisions
        WHERE run_id=$1 AND call_id=$2 AND principal_id=$3 AND request_digest=$4 AND offer_digest=$5 AND task_only=$6`,
        [run.id, callId, principal.subject.id, digest, offerDigest, taskOnly]
      );
      return prior.rows[0] as { id: string; revision: number } | undefined;
    };
    const saveDecision = async (client: PoolClient, saved: { id: string; revision: number }) => {
      await client.query(
        `INSERT INTO capability_permission_decisions(run_id,call_id,principal_id,request_digest,offer_digest,task_only,authorization_id,revision)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
        [
          run.id,
          callId,
          principal.subject.id,
          digest,
          offerDigest,
          taskOnly,
          saved.id,
          saved.revision
        ]
      );
    };
    const legacyStore = this.managed!.runs(this.pool);
    const legacy = (await legacyStore.listCalls(run.id)).find((call) => call.id === callId);
    if (legacy) {
      let authorization: { id: string; revision: number } | undefined;
      const decision = await legacyStore.decideApproval(
        {
          runId: run.id,
          callId,
          requestDigest: digest,
          decision: 'approved',
          principal,
          now: new Date()
        },
        async (client, currentRun, call, outcome) => {
          if (outcome === 'duplicate') {
            authorization = await priorDecision(client);
            if (!authorization) throw new Error('permission_request_stale');
            return;
          }
          if (call.approval?.reason === 'mandatory-confirmation')
            throw new Error('persistent_permission_not_allowed');
          const offer = await this.transactionView(client).offer(
            currentRun,
            call.capabilityId,
            toolUserArguments(call.input)
          );
          if (
            !offer ||
            (taskOnly ? !offer.canAllowTask : !offer.canRemember) ||
            permissionDigest(offer) !== offerDigest
          )
            throw new Error('permission_offer_changed');
          authorization = taskOnly
            ? await this.saveTask(client, currentRun, offer, callId)
            : await this.transactionView(client).save(
                source,
                offer,
                { runId: run.id, callId },
                client
              );
          await saveDecision(client, authorization);
        }
      );
      if (!authorization || !['decided', 'duplicate'].includes(decision.outcome))
        throw new Error('permission_request_stale');
      return authorization;
    }
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const current = await client.query(
        "SELECT barrier,approval_policy,input FROM agent_runs WHERE id=$1 AND status='running' FOR UPDATE",
        [run.id]
      );
      if (!current.rowCount || current.rows[0].barrier.active)
        throw new Error('permission_request_stale');
      const liveRun: RunRecord = {
        ...run,
        barrier: current.rows[0].barrier,
        input: current.rows[0].input,
        approvalPolicy: current.rows[0].approval_policy ?? undefined
      };
      if (liveRun.input.principal?.subject.id !== principal.subject.id)
        throw new Error('permission_owner_required');
      const pending = await client.query(
        "SELECT * FROM agent_run_tool_approvals WHERE run_id=$1 AND call_id=$2 AND arguments_digest=$3 AND status='pending' AND expires_at>now() FOR UPDATE",
        [run.id, callId, digest]
      );
      const row = pending.rows[0];
      if (!row) {
        const approved = await client.query(
          `SELECT 1 FROM agent_run_tool_approvals WHERE run_id=$1 AND call_id=$2
          AND arguments_digest=$3 AND status='approved' AND decided_by=$4`,
          [run.id, callId, digest, principal.subject.id]
        );
        const prior = approved.rowCount ? await priorDecision(client) : undefined;
        if (prior) {
          await client.query('COMMIT');
          return prior;
        }
        throw new Error('permission_request_stale');
      }
      if (row.reason === 'mandatory-confirmation')
        throw new Error('persistent_permission_not_allowed');
      const args =
        typeof row.arguments_json === 'string'
          ? JSON.parse(row.arguments_json)
          : row.arguments_json;
      const offer = await this.transactionView(client).offer(liveRun, row.tool_name, args ?? {});
      if (!offer || (taskOnly ? !offer.canAllowTask : !offer.canRemember))
        throw new Error('persistent_permission_not_allowed');
      if (permissionDigest(offer) !== offerDigest) throw new Error('permission_offer_changed');
      const saved = taskOnly
        ? await this.saveTask(client, liveRun, offer, callId)
        : await this.transactionView(client).save(source, offer, { runId: run.id, callId }, client);
      await saveDecision(client, saved);
      await client.query(
        "UPDATE agent_run_tool_approvals SET status='approved',decided_at=now(),decided_by=$3 WHERE run_id=$1 AND call_id=$2",
        [run.id, callId, principal.subject.id]
      );
      await client.query('COMMIT');
      return saved;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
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
    trustedResult?: Record<string, unknown>
  ) {
    const stored = this.storage ? await this.storage.getRun(run.id) : null;
    const live = this.storage
      ? {
          rows: stored
            ? [
                {
                  status: stored.status,
                  barrier: stored.barrier,
                  approval_policy: stored.approvalPolicy,
                  input: stored.input
                }
              ]
            : []
        }
      : await this.pool.query(
          'SELECT status,barrier,approval_policy,input FROM agent_runs WHERE id=$1',
          [run.id]
        );
    if (!live.rows[0] || live.rows[0].status !== 'running' || live.rows[0].barrier.active)
      throw new Error('permission_request_stale');
    const currentRun = {
      ...run,
      input: live.rows[0].input,
      approvalPolicy: live.rows[0].approval_policy ?? undefined
    };
    // A capability grant is not a replacement for a withdrawn task decision.
    // Check its original create even when generic capability access is already allowed.
    if (
      callId &&
      !this.usesProviderAvailability(capability, currentRun) &&
      !(await this.originalOfficeTaskDecisionValid(
        currentRun,
        capability,
        args,
        callId,
        trustedResult
      ))
    )
      throw new Error('capability_permission_denied');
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
              callId.startsWith('tool:') ? callId : `tool:${callId}`
            )
          : this.managedPool &&
            (await this.managed?.webApplicationCall?.(this.managedPool, {
              run: currentRun,
              capability,
              args,
              callId
            }))))
    )
      throw new Error('application_call_declaration_required');
    if (
      (offer.requiresConfirmation || (offer.providerEnabled && offer.confirmationRequired)) &&
      !(callId && (await this.hasApprovedCall(currentRun, capability, args, callId, true)))
    )
      throw new Error('capability_permission_denied');
    if (
      !(await this.allows(
        permissionSource(currentRun.input.principal),
        offer,
        currentRun,
        args,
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
          : undefined,
        callId
      )) &&
      (offer.providerEnabled ||
        !(callId && (await this.hasApprovedCall(currentRun, capability, args, callId))))
    )
      throw new Error('capability_permission_denied');
    return offer;
  }

  private async originalOfficeTaskDecisionValid(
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
      }
    }
    return true;
  }

  private async hasApprovedCall(
    run: RunRecord,
    capability: string,
    args: Record<string, unknown>,
    callId: string,
    acceptRiskReview = false
  ) {
    // A receipt from issuing a reusable grant confirms that action, but cannot
    // independently authorize access after the grant expires or is withdrawn.
    if (!acceptRiskReview) {
      const granted = this.storage
        ? await this.storage.grantDecision?.(run.id, callId)
        : (
            await this.pool.query(
              'SELECT 1 FROM capability_permission_decisions WHERE run_id=$1 AND call_id=$2',
              [run.id, callId]
            )
          ).rowCount;
      if (granted) return false;
    }
    const definition = this.definition(capability, run);
    const schema = definition && 'schema' in definition ? definition.schema : undefined;
    const matches = (approved: Record<string, unknown>) =>
      permissionDigest(permissionArguments(approved, schema)) ===
      permissionDigest(permissionArguments(args, schema));
    const row = this.storage
      ? await this.storage.approvedCall?.(run.id, callId)
      : (
          await this.pool.query<{
            tool: string;
            args: Record<string, unknown>;
            decidedBy: string | null;
          }>(
            `SELECT tool_name AS tool, arguments_json AS args, decided_by AS "decidedBy"
           FROM agent_run_tool_approvals WHERE run_id=$1 AND call_id=$2 AND status='approved'`,
            [run.id, callId]
          )
        ).rows[0];
    if (row) {
      const offer =
        acceptRiskReview && effectiveApprovalMode(run) === 'on_risk'
          ? await this.offer(run, capability, args)
          : null;
      const reviewed =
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
    if (this.storage) return false;
    const call = (await this.managed!.runs(this.pool).listCalls(run.id)).find(
      (c) => c.id === callId
    );
    return (
      !!call &&
      call.capabilityId === capability &&
      call.approval?.status === 'approved' &&
      call.approval.decidedBy === run.input.principal?.subject.id &&
      matches(toolUserArguments(call.input))
    );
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
