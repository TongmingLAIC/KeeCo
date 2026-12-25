import { permissionSource } from '@keeco/plugin-permissions';
import {
  isDesktopFileTool,
  localWorkspaceSession
} from '@keeco/plugins/composition/libraries/desktop/files';
import type { ProjectFileToolsPort } from '@keeco/plugins/composition/libraries/workspace/files';
import { workspaceSources } from '@keeco/plugins/composition/resource-policy';
import {
  canCommitResource,
  sessionNativeFailure,
  sessionToolFor
} from '@keeco/plugins/composition/session-policy';
import { toolResourceAccess } from '@keeco/plugins/composition/tool-permissions';
import { skillReader, catalogConsultant } from './session-tool-roles.js';
import {
  registerCatalogSource,
  registerDiscoveryFilter,
  registerSessionInitialTools,
  registerRuntimeCatalog,
  type SessionCatalogSummary
} from './harness/tool-visibility.js';
import {
  isBoundResourceRead,
  supportsFolderWriteRecovery,
  supportsPeerProjectFileCall,
  workspaceProjectPermission
} from './application-permission-port.js';
import { resolveBoundToolCall } from './bound-tool-call.js';
import { sealedPlanRead } from './session-plan-read.js';
import { withAgentBindingUse, type AgentBindingUseGuard } from './agent-binding-use.js';
import { capabilityDisplay } from './capability-presentation.js';
import type { BuiltinToolContribution } from '@keeco/plugins/catalog';
import { createCoreToolContributions, mountBuiltinToolOwners } from '@keeco/plugins/composition';
import type { CapabilityPermissions } from './capability-permissions.js';
import {
  defineNativeToolDefinitions,
  type NativeRunResolver,
  type NativeToolBridgeInput
} from './harness/native-tool-bridge.js';
import type { ToolDefinition } from '@keeco/harness/runtime/tools';
import { callBuiltinMcp } from './builtin-mcp.js';
import { Service, type Context, type Plugin } from '@keeco/cordis';
import { z } from 'zod';
import {
  catalogDiscoveryTools,
  sessionCatalogProducts,
  type ExecutionCommand,
  type ExecutionReceipt,
  type McpRegistryEntry
} from '@keeco/contracts';
import { assertSessionToolNamespace } from '@keeco/plugins/composition/tool-namespace';
import { evidenceInputSchema } from '@keeco/plugins/composition/evidence-page';
import {
  type AgentRuntimeToolHost,
  type SessionFinishChecks,
  type SessionRuntimeHost
} from '@keeco/plugins/composition/libraries/evidence/ports';
import type { MemoryToolsHost } from '@keeco/plugins/composition/libraries/memory-source';
import type { SkillToolsHost } from '@keeco/plugins/composition/libraries/catalog/skills-tools';
import type { WebSearchToolsHost } from '@keeco/plugins/composition/libraries/catalog/websearch-tools';
import type { ManagementPort } from '@keeco/plugins/composition';
import type { SessionAutomationTools } from '@keeco/plugins/composition/automation-provider';

export interface NativeSessionCapabilities extends Omit<
  SessionRuntimeHost,
  'evidence' | 'revisionTasks'
> {
  beforeCodingFinish?(run: RunRecord, checks: SessionFinishChecks): Promise<void>;
  deliveryReminder?: Pick<import('./delivery-reminder.js').DeliveryReminder, 'next'>;
  deliveredDocuments?: import('./delivery-review.js').DeliveredDocuments;
  goalCompletionPreflight?: ReturnType<
    typeof import('./goal-completion-preflight.js').createGoalCompletionPreflight
  >;
  resourceRunEvidence?: Readonly<
    Record<string, import('./run-evidence.js').RunEvidenceAuthorizer['authorize']>
  >;
  management?: ManagementPort;
  automations?: SessionAutomationTools;
  evidence?: Pick<import('./session-evidence.js').SessionEvidenceReader, 'read' | 'readCallResult'>;
  /** Project materials/search; absent = the tools fail closed with a clear error. */
  projects?: import('./project-tools.js').ProjectToolsAccess;
  projectFiles?: ProjectFileToolsPort;
  git?: import('./project-process-tools.js').ProjectGitToolsAccess;
  projectProcess?: import('./project-process-tools.js').ProjectProcessToolsAccess;
}
import type {
  ExecutionRuntimeContext,
  ExecutionTarget,
  RunRecord,
  RunStore,
  ToolCapability
} from '@keeco/agent-runtime';
import {
  executionValueDigest,
  inheritsSessionCapabilities,
  toolUserArguments,
  invocationOf,
  withModelInvocationOrigin
} from '@keeco/agent-runtime';
import { newEntityId } from '@keeco/ids';
import { HarnessError } from '@keeco/harness/runtime/types';
import { coreMemoryRunEvidenceAuthorizer } from './core-memory-evidence.js';
import { runScript } from './script-sandbox.js';

const localPathSearchId = sessionToolFor('localPathSearch');
const projectSourceTools = workspaceSources
  ? [...workspaceSources.initial, ...workspaceSources.local]
  : [];

export interface NativeAgentToolOptions
  extends MemoryToolsHost, Omit<SkillToolsHost, 'installedSkillCatalog' | 'skillHub'> {
  installedSkillCatalog?: SkillToolsHost['installedSkillCatalog'];
  skillHub?: SkillToolsHost['skillHub'];
  localSourceRoot?(
    actor: { tenantId: string; userId: string },
    sessionId: string
  ): Promise<string | null>;
  canSearchLocalPaths?: ((run: RunRecord) => Promise<boolean>) | undefined;
  canUseDesktopFileTool?: ((id: string) => boolean) | undefined;
  canUseDesktopTool?: (id: string) => boolean;
  sourceToolDeferral?(run: RunRecord): Promise<string | undefined>;
  sessionFileScope?(
    actor: { tenantId: string; userId: string },
    sessionId: string,
    projectPermission: NonNullable<ReturnType<typeof workspaceProjectPermission>>,
    peer: boolean
  ): Promise<'workspace' | 'desktop' | null>;
  workspaceSkills?(
    authorize: (run: RunRecord, capability: string, args: Record<string, unknown>) => Promise<void>
  ): (run: RunRecord) => Promise<SessionCatalogSummary[]>;
  availableAutomaticTools?(
    binding: NonNullable<RunRecord['binding']>,
    capabilities?: readonly string[]
  ): Promise<ReadonlySet<string>>;
  runtimeCatalog?(
    principal: NonNullable<RunRecord['input']['principal']>,
    model: NonNullable<RunRecord['binding']>['model'],
    kind?: SessionCatalogSummary['kind']
  ): Promise<SessionCatalogSummary[]>;
  searchAssets?(
    actor: {
      tenantId: string;
      userId: string;
      authentication?: import('@keeco/agent-runtime').ExecutionPrincipal['accountAuthentication'];
    },
    query: import('@keeco/contracts').SessionCatalogQuery,
    purpose?: 'context'
  ): Promise<import('@keeco/contracts').SessionCatalogResult>;
  /** Original binding authority, resolved by the trusted host at each use. */
  withBindingCommitGuard?: AgentBindingUseGuard;
  /** Trusted plugin contributions. They retain the ordinary sealed dispatch,
   * approval and Session authorization checks; no direct model execution. */
  contributions?: readonly NativeAgentToolContribution[];
  /** Host composition selects only core tools whose dependencies are mounted. */
  coreToolIds?: readonly string[];
  permissions?: CapabilityPermissions;
  store: RunStore;
  web?: WebSearchToolsHost['web'];
  session?: () => NativeSessionCapabilities | null;
}

export type NativeAgentToolContribution = BuiltinToolContribution;

type Tool = NativeAgentToolContribution;

function parallelRead(tool: Tool) {
  return tool.parallelRead === true && tool.sideEffect === 'none'
    ? {
        parallelRead: true as const,
        ...(tool.streamingRead ? { streamingRead: true as const } : {})
      }
    : {};
}

const outputSchemas = new WeakMap<
  Tool,
  {
    outputSchema: Record<string, unknown>;
    preparedSchema?: Record<string, unknown>;
  }
>();
function declaredOutput(tool: Tool) {
  if (!tool.outputSchema) return {};
  let schemas = outputSchemas.get(tool);
  if (!schemas) {
    schemas = {
      outputSchema: z.toJSONSchema(tool.outputSchema, { io: 'input' }),
      ...(tool.prepare
        ? { preparedSchema: z.toJSONSchema(tool.prepare.schema, { io: 'input' }) }
        : {})
    };
    outputSchemas.set(tool, schemas);
  }
  return {
    ...schemas,
    ...(tool.verify ? { verify: tool.verify } : {}),
    ...(tool.settles ? { settles: tool.settles } : {})
  };
}

function nativeToolFailure(error: unknown): { code: string; message: string } {
  if (error instanceof Error && 'code' in error && error.code === 'EXTERNAL_UNKNOWN')
    return { code: 'EXTERNAL_UNKNOWN', message: error.message };
  const failure = sessionNativeFailure(error);
  if (failure) return { code: failure.code, message: failure.message };
  if (error instanceof z.ZodError) {
    const violations = error.issues.map((issue) => {
      const path =
        issue.path.length > 0 ? issue.path.map((part) => String(part)).join('.') : 'arguments';
      return `"${path}" ${issue.message}`;
    });
    return {
      code: 'invalid_tool_input',
      message: `invalid arguments: ${violations.join('; ')}. Supply correct parameters before retrying.`
    };
  }
  return {
    code: 'native_tool_failed',
    message: error instanceof Error ? error.message : 'Native tool failed'
  };
}

/** Model-facing domain tools. Identity, permissions, results and retries remain ledger-owned. */
export class NativeAgentTools implements ExecutionTarget {
  readonly id = 'native-agent-tools';
  readonly kind = 'local-trusted';
  readonly trusted = true;
  private readonly workspaceSkills:
    ((run: RunRecord) => Promise<SessionCatalogSummary[]>) | undefined;
  private tools: readonly Tool[];
  private readonly toolIndex = new Map<string, Tool>();
  private readonly discoveryOwners = new WeakSet<Tool>();
  private readonly inputSchemas = new Map<Tool, Record<string, unknown>>();
  private readonly capabilityCache = new Map<string, { tool: Tool; capability: ToolCapability }>();
  private contributionsBound = false;
  private dispatchStarted = false;
  private closed = false;
  private permissions: CapabilityPermissions | undefined;
  private sessionOwners: (() => NativeSessionCapabilities | null) | undefined;
  private readonly controllers = new Set<AbortController>();
  private readonly jobs = new Set<Promise<unknown>>();
  private readonly capabilityRegistrations = new Map<() => void, (tool: Tool) => void>();
  private readonly registrationsByTool = new Map<Tool, Set<() => void>>();
  private readonly ownerListeners = new Map<Tool, () => void>();
  private ownerContext: Context | undefined;
  private readonly ownerReleases = new Set<() => Promise<void>>();

  /** Host-only preparation; never called after dispatch or capability registration. */
  async mountOwners(context = this.ownerContext): Promise<void> {
    if (!context) return; // Older archived owners do not expose this preparation hook.
    if (this.closed || this.dispatchStarted || this.capabilityRegistrations.size)
      throw new Error('native_tool_owner_already_started');
    this.ownerContext = context;
    const mounted = await mountBuiltinToolOwners(context, this.tools);
    this.ownerReleases.add(mounted.close);
    // Cordis wraps the owner functions. Transfer identity only to the matching
    // wrapper, never to a later contribution which reuses the same name.
    mounted.tools.forEach((tool, index) => {
      const original = this.tools[index];
      if (original?.id === tool.id && this.discoveryOwners.has(original))
        this.discoveryOwners.add(tool);
    });
    this.tools = mounted.tools;
    this.indexTools();
    this.watchOwners(this.tools);
  }

  constructor(private readonly options: NativeAgentToolOptions) {
    this.permissions = options.permissions;
    this.contributionsBound = options.contributions !== undefined;
    this.sessionOwners = options.session;
    const store = options.store;
    this.workspaceSkills = options.workspaceSkills?.(async (run, capability, args) => {
      if (!this.permissions || !run.binding?.tools.some((tool) => tool.capability === capability))
        throw new Error('workspace_skill_access_denied');
      // This authorizes discovery of a bounded manifest header. File contents
      // still require a ledger-owned project.files.read invocation and declaration.
      const offer = await this.permissions.offer(run, capability, args);
      if (
        !offer ||
        offer.requiresConfirmation ||
        offer.confirmationRequired ||
        !run.input.principal ||
        !(await this.permissions.allows(permissionSource(run.input.principal), offer, run, args))
      )
        throw new Error('workspace_skill_access_denied');
    });
    const sessionOwners = () => this.sessionOwners?.() ?? null;
    this.tools = [
      ...createCoreToolContributions({
        runtime: {
          store,
          catalog: this,
          script: { run: runScript },
          beforeFinish: async (run, checks) => {
            const owners = this.sessionOwners?.();
            await owners?.beforeCodingFinish?.(run, checks);
            const open = await owners?.deliveryReminder?.next(run.id);
            if (open) throw new HarnessError(open, 'DISPATCH_REFUSED');
          },
          goalCompletionPreflight: async (run, report, signal) => {
            const validate = this.sessionOwners?.()?.goalCompletionPreflight;
            if (!validate) throw new Error('goal_completion_context_unavailable');
            return validate(run, report, signal);
          },
          historicalResult: (run, input, signal) =>
            this.sessionOwners?.()?.evidence?.readCallResult(run, input, signal) ??
            Promise.resolve(null),
          resourceRunEvidence: async (owner, run, evidence, signal) => {
            const memory = options.memory?.();
            const authorizers: NativeSessionCapabilities['resourceRunEvidence'] = {
              ...(memory
                ? {
                    memory: coreMemoryRunEvidenceAuthorizer(memory, store, options.memoryContexts)
                      .authorize
                  }
                : {}),
              ...this.sessionOwners?.()?.resourceRunEvidence
            };
            if (!Object.hasOwn(authorizers, owner.kind)) {
              if (!owner.owns(evidence.tool)) return;
              throw new Error('resource_evidence_unavailable');
            }
            await authorizers[owner.kind]!(run, evidence, signal);
          }
        } satisfies AgentRuntimeToolHost,
        memory: {
          ...(options.memory ? { memory: options.memory } : {}),
          ...(options.memoryContexts ? { memoryContexts: options.memoryContexts } : {}),
          ...(options.memoryCommands ? { memoryCommands: options.memoryCommands } : {})
        },
        ...(options.web ? { web: { web: options.web } } : {}),
        skills: {
          ...(options.installedSkillCatalog
            ? { installedSkillCatalog: options.installedSkillCatalog }
            : {}),
          ...(options.skillHub ? { skillHub: options.skillHub } : {}),
          ...(options.instructions ? { instructions: options.instructions } : {}),
          ...(options.skillsAdmin ? { skillsAdmin: options.skillsAdmin } : {}),
          ...(options.skillSession ? { skillSession: options.skillSession } : {})
        },
        session: sessionOwners
      }).filter((tool) => !options.coreToolIds || options.coreToolIds.includes(tool.id)),
      ...(options.contributions ?? [])
    ];
    if (new Set(this.tools.map((tool) => tool.id)).size !== this.tools.length)
      throw new Error('native_tool_contribution_conflict');
    for (const tool of this.tools)
      if (
        (tool.id === 'tools.load' || catalogDiscoveryTools.includes(tool.id)) &&
        !options.contributions?.includes(tool)
      )
        this.discoveryOwners.add(tool);
    this.indexTools();
    this.watchOwners(this.tools);
  }

  private indexTools(): void {
    for (const tool of this.tools) assertSessionToolNamespace(tool.id);
    const live = new Set(this.tools);
    this.toolIndex.clear();
    for (const tool of this.tools) this.toolIndex.set(tool.id, tool);
    for (const tool of [...this.inputSchemas.keys()])
      if (!live.has(tool)) this.inputSchemas.delete(tool);
    for (const [id, entry] of [...this.capabilityCache])
      if (!live.has(entry.tool)) this.capabilityCache.delete(id);
  }

  private schemaFor(tool: Tool): Record<string, unknown> {
    let schema = this.inputSchemas.get(tool);
    if (!schema) {
      schema = z.toJSONSchema(tool.schema, { io: 'input' }) as Record<string, unknown>;
      this.inputSchemas.set(tool, schema);
    }
    return structuredClone(schema);
  }

  private watchOwners(tools: readonly Tool[]): void {
    for (const tool of tools) {
      if (!tool.lifecycle || this.ownerListeners.has(tool)) continue;
      this.ownerListeners.set(
        tool,
        tool.lifecycle.onDispose(() => this.removeOwnedTool(tool))
      );
    }
  }

  private removeOwnedTool(tool: Tool): void {
    this.ownerListeners.get(tool)?.();
    this.ownerListeners.delete(tool);
    this.tools = this.tools.filter((entry) => entry !== tool);
    this.indexTools();
    for (const retract of [...(this.registrationsByTool.get(tool) ?? [])]) retract();
  }

  registerOwnedContributions(tools: readonly NativeAgentToolContribution[]): void {
    if (this.closed) throw new Error('native_tool_owner_closed');
    if (tools.some((tool) => !tool.lifecycle?.active))
      throw new Error('native_tool_owner_unavailable');
    for (const tool of tools) assertSessionToolNamespace(tool.id);
    const next = [...this.tools, ...tools];
    if (new Set(next.map((tool) => tool.id)).size !== next.length)
      throw new Error('native_tool_contribution_conflict');
    this.tools = next;
    this.indexTools();
    this.watchOwners(tools);
    try {
      for (const register of this.capabilityRegistrations.values())
        for (const tool of tools) register(tool);
    } catch (error) {
      for (const tool of tools) this.removeOwnedTool(tool);
      throw error;
    }
  }

  embeddedMcpServices() {
    type Entry = Extract<McpRegistryEntry, { kind: 'embedded' }>;
    const services = new Map<string, Entry>();
    for (const tool of this.closed ? [] : this.tools) {
      const server = tool.mcpServer;
      if (!server?.available()) continue;
      const entry = services.get(server.key);
      if (entry) entry.tools.push(tool.id);
      else
        services.set(server.key, {
          kind: 'embedded',
          role: 'server-and-client',
          serviceKey: server.key,
          version: server.version,
          ...(server.upstream ? { upstream: server.upstream } : {}),
          name: server.name,
          managementPath: server.managementPath,
          tools: [tool.id]
        });
    }
    return [...services.values()];
  }

  get capabilities(): string[] {
    return this.closed ? [] : this.tools.map((tool) => tool.id);
  }
  /** Owner preparation only: bind plugin tools before sealing run inventory. */
  bindContributions(contributions: readonly NativeAgentToolContribution[]): void {
    if (this.closed || this.contributionsBound || this.dispatchStarted)
      throw new Error('native_tool_contributions_already_bound');
    for (const tool of contributions) assertSessionToolNamespace(tool.id);
    const next = [...this.tools, ...contributions];
    if (new Set(next.map((tool) => tool.id)).size !== next.length)
      throw new Error('native_tool_contribution_conflict');
    this.tools = next;
    this.indexTools();
    this.watchOwners(contributions);
    this.contributionsBound = true;
  }
  bindBindingCommitGuard(guard: AgentBindingUseGuard): void {
    if (this.closed || this.dispatchStarted || this.options.withBindingCommitGuard)
      throw new Error('native_tool_owner_already_started');
    this.options.withBindingCommitGuard = guard;
  }
  bindPermissions(permissions: CapabilityPermissions): void {
    if (this.dispatchStarted || this.closed) throw new Error('native_tool_owner_already_started');
    this.permissions = permissions;
  }

  private async assertResourcePolicy(
    run: RunRecord,
    id: string,
    args: Record<string, unknown>,
    callId?: string,
    trustedResult?: Record<string, unknown>
  ) {
    if (this.permissions && run.input.principal?.subject.kind === 'user')
      await this.permissions.assertCall(run, id, args, callId, trustedResult);
  }
  /** Trusted composition seam; never exposed to model arguments or HTTP. */
  bindSessionCapabilities(resolve: () => NativeSessionCapabilities | null): void {
    if (this.closed || this.sessionOwners) throw new Error('session_tool_owner_already_bound');
    this.sessionOwners = resolve;
  }
  canExecute(id: string): boolean {
    return !this.closed && this.toolIndex.has(id) && this.options.canUseDesktopTool?.(id) !== false;
  }
  async searchAssets(
    run: RunRecord,
    query: import('@keeco/contracts').SessionCatalogQuery,
    purpose?: 'context'
  ) {
    const principal = run.input.principal;
    if (
      !this.options.searchAssets ||
      !run.input.sessionContext ||
      principal?.subject.kind !== 'user' ||
      principal.delegatedBy ||
      run.parentRunId ||
      run.input.sessionContext.parentRunId ||
      (run.binding && !inheritsSessionCapabilities(run.binding)) ||
      run.binding?.agentDebug ||
      principal.source === 'automation'
    )
      return undefined;
    if (
      run.status !== 'running' ||
      run.barrier.active ||
      !(await this.options.store.revalidateSessionRun?.(run.id))?.ok
    )
      throw new Error('session_authorization_revoked');
    return this.options.searchAssets(
      {
        tenantId: principal.tenantId,
        userId: principal.subject.id,
        authentication: principal.accountAuthentication
      },
      query,
      purpose
    );
  }
  async liveSessionAssets(run: RunRecord, kind?: SessionCatalogSummary['kind']) {
    return this.options.runtimeCatalog ? this.liveCatalog(run, kind !== 'agent', kind) : undefined;
  }
  private async liveCatalog(
    run: RunRecord,
    includeWorkspace = true,
    kind?: SessionCatalogSummary['kind']
  ): Promise<SessionCatalogSummary[]> {
    const binding = run.binding;
    const candidates = binding?.catalogCandidates?.filter((pin) => !kind || pin.kind === kind);
    if (
      this.closed ||
      !binding ||
      (!(includeWorkspace && binding.workspaceSkillDiscovery) && !candidates?.length) ||
      run.status !== 'running' ||
      run.barrier.active ||
      !run.input.sessionContext ||
      run.parentRunId ||
      run.input.sessionContext.parentRunId ||
      !inheritsSessionCapabilities(binding) ||
      binding.agentDebug ||
      binding.principal.delegatedBy ||
      binding.principal.source === 'automation' ||
      binding.principal.subject.kind !== 'user' ||
      !(await this.options.store.revalidateSessionRun?.(run.id))?.ok
    )
      return [];
    const [installed, workspace] = await Promise.all([
      candidates?.length && this.options.runtimeCatalog
        ? this.options.runtimeCatalog(binding.principal, binding.model, kind).catch(() => [])
        : [],
      includeWorkspace && binding.workspaceSkillDiscovery
        ? (this.workspaceSkills?.(run).catch(() => []) ?? [])
        : []
    ]);
    const pins = new Map(
      candidates?.map((pin) => [JSON.stringify([pin.kind, pin.id]), pin.digest])
    );
    return [
      ...installed.filter((row) => pins.get(JSON.stringify([row.kind, row.id])) === row.digest),
      ...workspace
    ];
  }

  private async hasLocalWorkspace(run: RunRecord) {
    const principal = run.input.principal;
    const session = run.input.sessionContext;
    if (
      !this.permissions ||
      principal?.subject.kind !== 'user' ||
      !session ||
      !localWorkspaceSession(run)
    )
      return false;
    return Boolean(
      await this.options
        .localSourceRoot?.(
          { tenantId: principal.tenantId, userId: principal.subject.id },
          session.sessionId
        )
        .catch(() => null)
    );
  }

  async filterDiscoverable(
    run: RunRecord,
    ids: readonly string[],
    deferred?: Map<string, string>,
    currentCatalog?: readonly Omit<SessionCatalogSummary, 'digest'>[]
  ): Promise<ReadonlySet<string>> {
    const principal = run.input.principal;
    const visible = new Set(
      this.permissions && principal?.subject.kind === 'user'
        ? await this.permissions.discoverable(run, ids)
        : ids
    );
    if (this.options.canUseDesktopTool)
      for (const id of visible) if (!this.options.canUseDesktopTool(id)) visible.delete(id);
    if (
      localPathSearchId &&
      visible.has(localPathSearchId) &&
      !(await this.options.canSearchLocalPaths?.(run).catch(() => false))
    )
      visible.delete(localPathSearchId);
    for (const id of visible) {
      const tool = this.toolIndex.get(id);
      if (tool?.availableForRun && !(await tool.availableForRun(run))) visible.delete(id);
    }
    const session = run.input.sessionContext;
    const local = workspaceSources?.local.filter((id) => visible.has(id)) ?? [];
    if (local.length) {
      const available = await this.hasLocalWorkspace(run);
      for (const id of local) {
        if (
          !available ||
          (isDesktopFileTool(id) && this.options.canUseDesktopFileTool?.(id) === false)
        )
          visible.delete(id);
      }
    }
    if (!this.permissions || principal?.subject.kind !== 'user') return visible;
    const peer = Boolean(principal.peerAccess);
    const workspaceScopes = new Map<
      NonNullable<ReturnType<typeof workspaceProjectPermission>>,
      boolean
    >();
    for (const id of visible) {
      const permission = workspaceProjectPermission(id);
      if (!permission) continue;
      if (peer && !supportsPeerProjectFileCall(id)) {
        visible.delete(id);
        continue;
      }
      if (!workspaceScopes.has(permission)) {
        const scope =
          session &&
          (await this.options
            .sessionFileScope?.(
              { tenantId: principal.tenantId, userId: principal.subject.id },
              session.sessionId,
              permission,
              peer
            )
            .catch(() => null));
        workspaceScopes.set(permission, scope === 'workspace');
      }
      if (!workspaceScopes.get(permission)) visible.delete(id);
    }
    if (
      this.options.runtimeCatalog &&
      ((skillReader && visible.has(skillReader)) ||
        (catalogConsultant && visible.has(catalogConsultant)))
    ) {
      const catalog = currentCatalog ?? (await this.liveCatalog(run));
      // A consultation child runs without the Agent, so an Agent's own Run cannot open one.
      if (catalogConsultant && (run.binding?.agent || !catalog.some((row) => !row.file)))
        visible.delete(catalogConsultant);
      if (
        skillReader &&
        !run.binding?.skills.length &&
        !catalog.some((row) => row.kind === 'skill' && !row.file)
      )
        visible.delete(skillReader);
    }
    if (
      this.options.availableAutomaticTools &&
      run.binding?.tools.some((tool) => tool.automaticSessionPlugin)
    ) {
      const pins = new Set(
        run.binding.tools
          .filter((tool) => tool.automaticSessionPlugin)
          .map((tool) => tool.capability)
      );
      const candidates = [...visible]
        .map((id) => [id, this.permissions!.definition(id, run)?.capability ?? id] as const)
        .filter(([, capability]) => pins.has(capability));
      if (candidates.length) {
        const allowed = await this.options.availableAutomaticTools(
          run.binding,
          candidates.map(([, capability]) => capability)
        );
        for (const [id, capability] of candidates) if (!allowed.has(capability)) visible.delete(id);
      }
    }
    if (projectSourceTools.some((id) => visible.has(id))) {
      const reason = await this.options.sourceToolDeferral?.(run);
      if (reason)
        for (const id of projectSourceTools) {
          if (visible.delete(id)) deferred?.set(id, reason);
        }
    }
    return visible;
  }
  unavailableReason(run: RunRecord, id: string): string | undefined {
    const definition = this.permissions?.definition(id, run);
    return definition && !definition.registered && 'unavailableReason' in definition
      ? definition.unavailableReason
      : undefined;
  }
  describeCapability(id: string): ToolCapability | null {
    const tool = this.canExecute(id) ? this.toolIndex.get(id) : undefined;
    if (!tool) return null;
    let cached = this.capabilityCache.get(id);
    if (cached?.tool !== tool) {
      const display = capabilityDisplay(tool.id, tool.display, tool.description);
      const capability: ToolCapability = {
        id,
        ...(tool.sessionRole ? { sessionRole: tool.sessionRole } : {}),
        ...(tool.sessionDocumentReferences ? { sessionDocumentReferences: true } : {}),
        ...(display ? { display } : {}),
        ...(tool.activity ? { activity: tool.activity } : {}),
        ...(tool.operationActivities ? { operationActivities: tool.operationActivities } : {}),
        version: '1.0.0',
        sideEffect: tool.sideEffect ?? 'none',
        ...parallelRead(tool),
        ...(tool.isIsolatedRead ? { isIsolatedRead: tool.isIsolatedRead } : {}),
        description: tool.description,
        inputSchema: this.schemaFor(tool),
        ...declaredOutput(tool),
        ...(tool.prepare ? { prepares: true } : {}),
        ...(tool.executionTimeoutMs !== undefined
          ? { executionTimeoutMs: tool.executionTimeoutMs }
          : {}),
        async run() {
          throw new Error('Native tools require sealed dispatch');
        }
      };
      cached = { tool, capability };
      this.capabilityCache.set(id, cached);
    }
    return {
      ...cached.capability,
      ...(cached.capability.display ? { display: structuredClone(cached.capability.display) } : {}),
      ...(cached.capability.inputSchema !== undefined
        ? { inputSchema: structuredClone(cached.capability.inputSchema) }
        : {})
    };
  }
  async close(): Promise<void> {
    this.closed = true;
    for (const remove of this.ownerListeners.values()) remove();
    this.ownerListeners.clear();
    const failures: unknown[] = [];
    for (const dispose of [...this.capabilityRegistrations.keys()]) {
      try {
        dispose();
      } catch (error) {
        failures.push(error);
      }
    }
    for (const controller of this.controllers)
      controller.abort(new Error('Native tool owner closed'));
    await Promise.allSettled([...this.jobs]);
    for (const release of this.ownerReleases) {
      try {
        await release();
      } catch (error) {
        failures.push(error);
      }
    }
    this.ownerReleases.clear();
    if (failures.length)
      throw new AggregateError(failures, 'native_tool_registration_cleanup_failed');
  }

  /** Business handlers and their advertised tools have the same owner.
   * Unmounting this plugin retracts discovery as well as refusing execution. */
  registerCapabilities(input: {
    register: (definitions: readonly ToolDefinition[]) => () => void;
    runFor: NativeRunResolver;
    dispatchOf?: NativeToolBridgeInput['dispatchOf'];
    childWaitOf?: NativeToolBridgeInput['childWaitOf'];
  }): () => void {
    if (this.closed) throw new Error('native_tool_owner_closed');
    const handles = new Set<() => void>();
    const dispose = () => {
      const errors: unknown[] = [];
      for (const retract of handles) {
        try {
          retract();
        } catch (error) {
          errors.push(error);
        }
      }
      this.capabilityRegistrations.delete(dispose);
      if (errors.length)
        throw new AggregateError(errors, 'native_tool_registration_cleanup_failed');
    };
    try {
      const register = (tool: Tool) => {
        const definitions = defineNativeToolDefinitions({
          specs: [
            {
              ...this.toolSpec(tool),
              ...(tool.isIsolatedRead ? { isIsolatedRead: tool.isIsolatedRead } : {}),
              ...(tool.presentationMeta ? { presentationMeta: tool.presentationMeta } : {}),
              ...(tool.activity ? { activity: tool.activity } : {}),
              ...(tool.taskReadScope ? { taskReadScope: tool.taskReadScope } : {})
            }
          ],
          invoke: (id, args, run, signal, dispatch) =>
            this.invokeTool(id, args, run, signal, dispatch),
          prepare: (id, args, run, callId, signal) =>
            this.prepareTool(id, args, run, callId, signal),
          runFor: input.runFor,
          deliveredDocuments: async (run, signal) =>
            (await this.sessionOwners?.()?.deliveredDocuments?.(run, signal)) ?? [],
          ...(input.childWaitOf ? { childWaitOf: input.childWaitOf } : {}),
          ...(input.dispatchOf ? { dispatchOf: input.dispatchOf } : {})
        });
        if (this.discoveryOwners.has(tool) && catalogDiscoveryTools.includes(tool.id))
          registerCatalogSource(definitions[0]!);
        if (tool.id === 'tools.load' && this.discoveryOwners.has(tool)) {
          // A fresh composer is admitted before its Session row exists. Resolve the
          // file surface during assembly against the persisted owner and folder.
          const fileScope = this.options.sessionFileScope;
          if (fileScope)
            registerSessionInitialTools(definitions[0]!, async (runId) => {
              const run = await this.options.store.getRun(runId);
              const principal = run?.input.principal;
              const session = run?.input.sessionContext;
              if (
                this.closed ||
                !run?.binding ||
                run.status !== 'running' ||
                run.barrier.active ||
                !session ||
                run.parentRunId ||
                session.parentRunId ||
                run.binding.agentDebug ||
                run.binding.catalogConsultation ||
                !principal ||
                principal.subject.kind !== 'user' ||
                principal.delegatedBy ||
                principal.source === 'automation' ||
                !(await this.options.store.revalidateSessionRun?.(runId))?.ok
              )
                return [];
              if (run.binding.agent)
                return localPathSearchId &&
                  (await this.options.canSearchLocalPaths?.(run).catch(() => false))
                  ? [localPathSearchId]
                  : [];
              if (!workspaceSources) return [];
              const scope = await fileScope(
                { tenantId: principal.tenantId, userId: principal.subject.id },
                session.sessionId,
                workspaceSources.readPermission,
                Boolean(principal.peerAccess)
              ).catch(() => null);
              if (scope === 'workspace')
                return (await this.options.sourceToolDeferral?.(run))
                  ? []
                  : [...workspaceSources.initial];
              return scope === 'desktop' &&
                principal.localOwnerAuthentication &&
                !principal.peerAccess &&
                localPathSearchId
                ? [localPathSearchId]
                : [];
            });
          registerRuntimeCatalog(definitions[0]!, async (runId, onDemand) => {
            const run = await this.options.store.getRun(runId);
            if (!run) return { catalog: [] };
            if (!onDemand) return { catalog: await this.liveCatalog(run) };
            const [catalog, products] = await Promise.all([
              this.liveCatalog(run, false).catch(() => []),
              this.searchAssets(
                run,
                {
                  kinds: ['mcp', 'plugin'],
                  source: 'host',
                  limit: 50,
                  [sessionCatalogProducts]: true
                },
                'context'
              ).catch(() => undefined)
            ]);
            const items = products?.[sessionCatalogProducts] ?? products?.items ?? [];
            return {
              catalog,
              products: ['mcp', 'plugin'].flatMap((kind) =>
                items.filter((row) => row.kind === kind)
              ),
              query: run.input.prompt
            };
          });
          registerDiscoveryFilter(definitions[0]!, async (runId, names, catalog) => {
            const run = await this.options.store.getRun(runId);
            if (
              this.closed ||
              !this.permissions ||
              !run?.binding ||
              run.input.principal?.subject.kind !== 'user' ||
              run.status !== 'running' ||
              run.barrier.active ||
              !run.input.sessionContext ||
              !(await this.options.store.revalidateSessionRun?.(runId))?.ok
            )
              return new Set();
            return this.filterDiscoverable(run, names, undefined, catalog);
          });
        }
        const retract = input.register(definitions);
        const entries = this.registrationsByTool.get(tool) ?? new Set<() => void>();
        let active = true;
        const release = () => {
          if (!active) return;
          active = false;
          handles.delete(release);
          entries.delete(release);
          if (!entries.size) this.registrationsByTool.delete(tool);
          retract();
        };
        entries.add(release);
        this.registrationsByTool.set(tool, entries);
        handles.add(release);
      };
      for (const tool of this.tools) register(tool);
      this.capabilityRegistrations.set(dispose, register);
      return dispose;
    } catch (error) {
      dispose();
      throw error;
    }
  }

  /**
   * B05 native projection surface: the model-facing tool inventory (id,
   * description, JSON schema, side-effect declaration) without any execution
   * capability — the native bridge turns each spec into a DSH ToolDefinition
   * whose execute path goes back through {@link invokeTool} under a lease.
   */
  toolSpecs(): readonly {
    display?: NonNullable<ReturnType<typeof capabilityDisplay>>;
    id: string;
    sessionRole?: ToolCapability['sessionRole'];
    description: string;
    schema: Record<string, unknown>;
    outputSchema?: Record<string, unknown>;
    preparedSchema?: Record<string, unknown>;
    readResult?: NonNullable<Tool['readResult']>;
    verify?: NonNullable<Tool['verify']>;
    settles?: NonNullable<Tool['settles']>;
    prepares?: true;
    sideEffect: 'none' | 'idempotent' | 'external-unknown';
    parallelRead?: true;
    streamingRead?: true;
    effects?: NonNullable<Tool['effects']>;
  }[] {
    return this.tools.filter((tool) => this.canExecute(tool.id)).map((tool) => this.toolSpec(tool));
  }

  private toolSpec(tool: Tool) {
    const display = capabilityDisplay(tool.id, tool.display, tool.description);
    return {
      id: tool.id,
      ...(tool.sessionRole ? { sessionRole: tool.sessionRole } : {}),
      ...(display ? { display } : {}),
      description: tool.description,
      schema: this.schemaFor(tool),
      ...(tool.readResult ? { readResult: tool.readResult } : {}),
      ...declaredOutput(tool),
      ...(tool.prepare ? { prepares: true as const } : {}),
      sideEffect: tool.sideEffect ?? 'none',
      ...parallelRead(tool),
      ...(tool.effects ? { effects: tool.effects } : {})
    };
  }

  /** Reads what the exact call needs. It holds no dispatch, so it can never write. */
  async prepareTool(
    id: string,
    input: Record<string, unknown>,
    run: RunRecord,
    callId: string,
    signal: AbortSignal
  ): Promise<Record<string, unknown>> {
    if (this.closed) throw new Error('native_tool_owner_closed');
    const tool = this.canExecute(id) ? this.toolIndex.get(id) : undefined;
    if (!tool?.prepare) throw new Error(`native_tool_not_found:${id}`);
    const pinned = run.binding?.tools.some(
      (entry) => entry.capability === id && entry.capabilityVersion === '1.0.0'
    );
    if (!pinned) throw new Error('native_tool_binding_invalid');
    // The user already chose these exact arguments, and the goal is bound to their digest.
    if (run.binding?.goalOperation?.capability === id) return input;
    return tool.prepare.schema.parse(
      await tool.prepare.run(tool.schema.parse(input), run, callId, signal)
    );
  }

  /**
   * B05 native bridge entry: run one tool's handler for a resolved RunRecord
   * under the caller's signal. The closed guard applies; the ledger-owned
   * identity, permission and receipt semantics stay with the run facts the
   * caller resolved — this method never fabricates them from arguments.
   */
  async invokeTool(
    id: string,
    input: Record<string, unknown>,
    run: RunRecord,
    signal?: AbortSignal,
    dispatch?: {
      readonly callId: string;
      readonly attemptId?: string;
      readonly native?: import('@keeco/contracts').NativeToolDispatchReference;
      readonly ownerSnapshot?: unknown;
      readonly waitForChild?: <T>(work: () => Promise<T>, signal: AbortSignal) => Promise<T>;
      readonly nested?: import('./script-sandbox.js').ScriptCall;
      readonly toolCatalog?: readonly import('@keeco/agent-runtime').ModelToolSpec[];
    }
  ): Promise<Record<string, unknown>> {
    if (this.closed) throw new Error('native_tool_owner_closed');
    this.dispatchStarted = true;
    const tool = this.canExecute(id) ? this.toolIndex.get(id) : undefined;
    if (!tool) throw new Error(`native_tool_not_found:${id}`);
    const current = await this.options.store.getRun(run.id);
    if (
      !current?.binding ||
      current.status !== 'running' ||
      current.tenantId !== run.tenantId ||
      current.workspaceId !== run.workspaceId ||
      current.binding.closureDigest !== run.binding?.closureDigest ||
      !current.binding.tools.some(
        (entry) => entry.capability === id && entry.capabilityVersion === '1.0.0'
      )
    )
      throw new Error('native_tool_binding_invalid');
    if (current.input.sessionContext) {
      const grant = await this.options.store.revalidateSessionRun?.(current.id);
      if (!grant?.ok) throw new Error('session_authorization_revoked');
    }
    if (
      isDesktopFileTool(id) &&
      (!(await this.hasLocalWorkspace(current)) ||
        this.options.canUseDesktopFileTool?.(id) === false)
    )
      throw new Error('desktop_file_unavailable');
    // The harness passes plain schema arguments, not a legacy call envelope.
    // Business fields such as name must survive; the strict schema rejects
    // undeclared metadata. Legacy dispatch strips its own envelope below.
    // Policy preparation records the exact invocation before schema defaults
    // are materialized. Keep that evidence separate from the business arguments.
    const declared = structuredClone(input);
    const accepted = tool.prepare?.schema ?? tool.schema;
    const schema =
      current.binding.sessionContinuityVersion === 1 ? evidenceInputSchema(id, accepted) : accepted;
    const parsed = schema.safeParse(declared);
    // Validation happens before the tool body: this call cannot have an external effect.
    if (!parsed.success)
      throw new HarnessError(nativeToolFailure(parsed.error).message, 'DISPATCH_REFUSED', {
        cause: parsed.error
      });
    const arguments_ = parsed.data;
    // A call ID names the work; only the dispatch presented by its current
    // writer can read these resources or receive their asynchronous results.
    const guardedDispatch =
      current.executionKind === 'harness' &&
      (toolResourceAccess(id)?.guardDispatch ||
        isDesktopFileTool(id) ||
        isBoundResourceRead(id) ||
        supportsFolderWriteRecovery(id) ||
        canCommitResource(id));
    const checkResourceDispatch = async () => {
      const invalid = isBoundResourceRead(id)
        ? 'native_read_dispatch_invalid'
        : 'native_write_dispatch_invalid';
      const ref = dispatch?.native;
      if (
        !ref ||
        ref.runId !== current.id ||
        ref.callId !== 'tool:' + dispatch?.callId ||
        ref.bindingDigest !== current.binding!.closureDigest ||
        ref.generation !== current.leaseGeneration
      )
        throw new Error(invalid);
      const observed = await this.options.store.readNativeToolDispatch(ref);
      const original = observed && schema.safeParse(observed.arguments);
      if (
        observed?.capabilityId !== id ||
        observed.capabilityVersion !== '1.0.0' ||
        !original?.success ||
        executionValueDigest(original.data) !== executionValueDigest(arguments_)
      )
        throw new Error(invalid);
    };
    const controller = new AbortController();
    this.controllers.add(controller);
    const effective = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    const job = Promise.resolve().then(() =>
      withAgentBindingUse(
        current.binding,
        this.options.withBindingCommitGuard,
        async (effectCompleted) => {
          effective.throwIfAborted();
          const callId = dispatch?.callId ?? newEntityId();
          if (guardedDispatch) await checkResourceDispatch();
          await this.assertResourcePolicy(current, id, declared, callId);
          const origin = invocationOf(
            { run: current, call: { id: callId }, command: { capabilityId: id } },
            { id: `tool:${current.id}:${callId}`, generation: current.leaseGeneration }
          );
          const result = await withModelInvocationOrigin(origin, () =>
            callBuiltinMcp(
              schema === tool.schema ? tool : { ...tool, schema },
              arguments_,
              async (_id, args, signal) => {
                const value = await tool.run(
                  args,
                  current,
                  signal,
                  dispatch ? { ...dispatch, declaredArguments: declared } : undefined
                );
                effectCompleted();
                return value;
              },
              effective
            )
          );
          await this.assertResourcePolicy(current, id, declared, callId, result);
          if (guardedDispatch) await checkResourceDispatch();
          return result;
        },
        tool.sideEffect ?? 'none',
        id
      )
    );
    this.jobs.add(job);
    try {
      return await job;
    } catch (error) {
      // Preserve the owner's typed reason in the native tool receipt, alongside the model's text.
      const failure = sessionNativeFailure(error);
      if (failure?.harness) throw new HarnessError(failure.message, failure.code, { cause: error });
      throw error;
    } finally {
      this.controllers.delete(controller);
      this.jobs.delete(job);
    }
  }

  execute(command: ExecutionCommand, runtime?: ExecutionRuntimeContext): Promise<ExecutionReceipt> {
    this.dispatchStarted = true;
    const controller = new AbortController();
    this.controllers.add(controller);
    const signal = runtime?.signal
      ? AbortSignal.any([runtime.signal, controller.signal])
      : controller.signal;
    const job = this.executeCommand(command, { ...runtime, signal }).finally(() => {
      this.controllers.delete(controller);
      this.jobs.delete(job);
    });
    this.jobs.add(job);
    return job;
  }

  private async executeCommand(
    command: ExecutionCommand,
    runtime?: ExecutionRuntimeContext
  ): Promise<ExecutionReceipt> {
    const base = { attemptId: command.attemptId, leaseGeneration: command.leaseGeneration };
    try {
      runtime?.signal?.throwIfAborted();
      const tool = this.canExecute(command.capabilityId)
        ? this.toolIndex.get(command.capabilityId)
        : undefined;
      if (!tool || command.capabilityVersion !== '1.0.0')
        throw new Error('native_tool_unavailable');
      const { run, call } = await resolveBoundToolCall(this.options.store, command);
      // Arguments come from the committed call, not a caller-supplied invocation envelope.
      const sealed = toolUserArguments(call.input);
      const input = tool.schema.parse(sealed);
      const planRead = (tool.sideEffect ?? 'none') === 'none' && sealedPlanRead(run, tool.id);
      const policed = planRead ? sealed : input;
      const output = await withAgentBindingUse(
        run.binding,
        this.options.withBindingCommitGuard,
        async (effectCompleted) => {
          await this.assertResourcePolicy(run, tool.id, policed, command.callId);
          const result = await withModelInvocationOrigin(
            invocationOf(
              { run, call, command },
              { id: command.attemptId, generation: command.leaseGeneration }
            ),
            () =>
              callBuiltinMcp(
                tool,
                input,
                async (_id, args, signal) => {
                  const value = await tool.run(args, run, signal, {
                    callId: command.callId,
                    attemptId: command.attemptId,
                    ...(planRead
                      ? {
                          declaredArguments: sealed,
                          planRead: {
                            kind: 'plan-read',
                            runId: run.id,
                            callId: 'tool:' + command.callId,
                            attemptId: command.attemptId,
                            generation: command.leaseGeneration,
                            bindingDigest: run.binding!.closureDigest
                          } as const
                        }
                      : {}),
                    ...(runtime?.toolCatalog ? { toolCatalog: runtime.toolCatalog } : {})
                  });
                  effectCompleted();
                  return value;
                },
                runtime?.signal
              )
          );
          runtime?.signal?.throwIfAborted();
          await this.assertResourcePolicy(run, tool.id, policed, command.callId, result);
          return result;
        },
        tool.sideEffect ?? 'none',
        tool.id
      );
      return {
        ...base,
        outcome: 'succeeded',
        output,
        effectReport: { sideEffect: tool.sideEffect ?? 'none', completed: true }
      };
    } catch (error) {
      const failure = nativeToolFailure(error);
      return {
        ...base,
        outcome: failure.code === 'EXTERNAL_UNKNOWN' ? 'external-unknown' : 'failed',
        error: failure,
        effectReport: {
          sideEffect: failure.code === 'EXTERNAL_UNKNOWN' ? 'external-unknown' : 'none',
          completed: false
        }
      };
    }
  }
}

declare module '@keeco/cordis' {
  interface Context {
    nativeAgentTools: NativeAgentToolHost;
  }
}
export class NativeAgentToolHost extends Service {
  readonly target: NativeAgentTools;
  constructor(ctx: Context, options: NativeAgentToolOptions) {
    super(ctx, 'nativeAgentTools');
    this.target = new NativeAgentTools(options);
  }
}
export function createNativeAgentToolsPlugin(options: NativeAgentToolOptions): Plugin.Object {
  return {
    name: 'keeco-native-agent-tools',
    async apply(ctx) {
      const host = new NativeAgentToolHost(ctx, options);
      ctx.effect(() => () => host.target.close(), 'native-agent-tools');
      await host.target.mountOwners(ctx);
    }
  };
}
