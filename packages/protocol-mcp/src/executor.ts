import {
  externalEffectUnknown,
  type PluginExternalUnknownResult,
  type PluginOperation,
  type PluginOperationContext,
  type PluginOperationExecutor,
  type PluginOperationExecutorResolver
} from '@keeco/agent-runtime';
import type { ToolCapability } from '@keeco/agent-runtime';
import type { InstalledMcpOwner } from './installed.js';
import type { InstalledMcpReadyComponent } from './installed-types.js';
import type { McpCallOutcome } from './service.js';
import { digest } from './types.js';
import { mcpInterfaceSchemaDigest, mcpOperationEvidence } from './business-operation.js';

/** Stable capability key shared by candidate projection and live execution. */
export const standardMcpPluginKey = (packageKey: string, componentId: string): string =>
  `plugin-${digest([packageKey, componentId]).slice(0, 40)}`;

/**
 * P25d — the MCP adapter for the E01 plugin execution seam
 * (`agent-runtime/execution/plugin-target.ts`), mirroring `office-invoker.ts`.
 *
 * One executor serves one standard package key (`plugin.<packageKey>`). Its
 * operations are the tool names of the MCP components this process currently
 * serves for that package (approved tool allow-list ∩ live catalog), read live
 * from the owner so the declared surface never outlives a release. The model
 * controls only `arguments`; principal, installation pin, cancellation and the
 * attempt identity come from the core-sealed `PluginOperationContext` and are
 * passed to the owner as the `InvocationContext` + `AbortSignal` it re-authorizes
 * against on every call.
 *
 * Result mapping (persistent intent record → receipt):
 * - `succeeded` / `tool-error`: observed terminal results returned as a record;
 * - `refused`: nothing was sent — thrown, so the attempt fails;
 * - `unknown` (and any crash-recovered `sent`/`input-required`/`intended`):
 *   declared through `externalEffectUnknown` — never a succeeded receipt with the
 *   unknown state buried in its JSON.
 */

export interface McpExecutorOptions {
  /** The real InstalledMcpOwner wired into StandardPluginService as the mcp-server owner. */
  owner: InstalledMcpOwner;
  /** Standard package key; the executor answers capability `plugin.<pluginKey>`. */
  pluginKey: string;
  /** Actual standard package key when pluginKey is the component capability key. */
  packageKey?: string;
  /** Exact package component exposed by a projected candidate provider. */
  componentId?: string;
  /** Capability version the target declares; defaults to '1.0.0'. */
  version?: string;
  description?: string;
}

export interface McpExecutorRuntime {
  /** Register this in the composition root's trusted executor list. */
  executor: PluginOperationExecutor;
  owner: InstalledMcpOwner;
  /** Startup: re-verify and resume bindings a previous process suspended cleanly. */
  resume(): ReturnType<InstalledMcpOwner['resumeSuspended']>;
  /** Owned resource: suspends every served binding after confirming its IO closed. */
  close(): Promise<void>;
}

const ARGUMENTS_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    arguments: {
      type: 'object',
      description:
        'Arguments for the MCP tool named by `operation`; validated against that tool input schema.'
    }
  },
  required: ['arguments']
};

/** Reserved operations that surface the server's resource catalog. They are not
 * MCP tools: `resource.list` reports what the server publishes and
 * `resource.read` fetches one of those URIs. Both keep the same pin checks and
 * settlement rules as a tool call. */
export const MCP_RESOURCE_LIST_OPERATION = 'resource.list';
export const MCP_RESOURCE_READ_OPERATION = 'resource.read';
export const MCP_RESOURCE_OPERATIONS = [
  MCP_RESOURCE_LIST_OPERATION,
  MCP_RESOURCE_READ_OPERATION
] as const;

// Escape conflicting tool names injectively, including names already using the
// escape prefix. Ordinary tool names retain their existing operation names.
const MCP_TOOL_OPERATION_PREFIX = 'tool:';
function toolOperationName(name: string): string {
  return name === MCP_RESOURCE_LIST_OPERATION ||
    name === MCP_RESOURCE_READ_OPERATION ||
    name.startsWith(MCP_TOOL_OPERATION_PREFIX)
    ? `${MCP_TOOL_OPERATION_PREFIX}${name}`
    : name;
}

/** Metadata for one durable component. No handler or local ownership is created. */
export function describeMcpPluginCapability(component: InstalledMcpReadyComponent): ToolCapability {
  const operations = [
    ...new Set([
      ...component.tools.map((tool) => toolOperationName(tool.name)),
      ...MCP_RESOURCE_OPERATIONS
    ])
  ].sort();
  return {
    id: `plugin.${standardMcpPluginKey(component.packageKey, component.componentId)}`,
    version: '1.0.0',
    sideEffect: 'external-unknown',
    inputSchema: {
      ...ARGUMENTS_SCHEMA,
      properties: {
        ...(ARGUMENTS_SCHEMA['properties'] as Record<string, unknown>),
        operation: {
          type: 'string',
          enum: operations,
          description:
            "Operation to perform; one of the plugin's allowed operations. " +
            '`resource.list` returns the resources and URI templates the server publishes (arguments: {}). ' +
            '`resource.read` fetches one published resource (arguments: {uri}). ' +
            'Both refuse when the server does not publish resources. ' +
            'Server tools named resource.list/resource.read or starting with tool: are exposed with an extra tool: prefix.'
        }
      },
      required: ['arguments', 'operation'],
      additionalProperties: false
    },
    async run() {
      throw new Error('mcp_admission_metadata_only');
    }
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function refuse(code: string): never {
  throw new Error(code);
}

/**
 * Structural check for the MCP boundary error (`name` + string `code`): the owner
 * may be constructed from another module instance than this adapter's type import,
 * so `instanceof` is not a reliable discriminator here.
 */
function boundaryCode(error: unknown): string | null {
  if (!(error instanceof Error) || error.name !== 'McpBoundaryError') return null;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' && code.length > 0 ? code : null;
}

/** Components of this package served for the sealed installation, keyed by tool name. */
function componentsFor(
  owner: InstalledMcpOwner,
  packageKey: string,
  installationId?: string,
  componentId?: string
): InstalledMcpReadyComponent[] {
  return owner
    .readyComponents()
    .filter(
      (component) =>
        component.packageKey === packageKey &&
        (installationId === undefined || component.installationId === installationId) &&
        (componentId === undefined || component.componentId === componentId)
    );
}

export function mapMcpOutcome(
  outcome: McpCallOutcome
): Record<string, unknown> | PluginExternalUnknownResult {
  const record = outcome.record;
  const evidence = {
    intentId: record.id,
    state: record.state,
    failure: record.failure,
    ...(record.failureDetail ? { failureDetail: record.failureDetail } : {}),
    sendAttempts: record.sendAttempts,
    wireRequestIds: [...record.wireRequestIds],
    cancelRequested: record.cancelRequested,
    replay: outcome.replay
  };
  switch (record.state) {
    case 'succeeded':
      return { ...evidence, result: record.result };
    case 'tool-error':
      return { ...evidence, isError: true, result: record.result };
    case 'refused':
      // Field-level violations ride along so the caller can correct the call
      // instead of retrying identical arguments.
      return refuse(
        `mcp_refused:${record.failure ?? 'refused'}${
          record.failureDetail ? `: ${record.failureDetail}` : ''
        }`
      );
    default:
      // unknown, or a crash-recovered sent/input-required/intended observation: the
      // external effect may have happened; the runtime settles the call UNKNOWN.
      return externalEffectUnknown(
        `MCP tools/call has no observable terminal state (${record.state}${record.failure ? `: ${record.failure}` : ''})`,
        evidence
      );
  }
}

async function runMcpOperation(
  options: McpExecutorOptions,
  toolName: string,
  context: PluginOperationContext
): Promise<Record<string, unknown> | PluginExternalUnknownResult> {
  const { invocation, installation, signal } = context;
  if (!installation) refuse('mcp_installation_pin_missing');
  const packageKey = options.packageKey ?? options.pluginKey;
  if (installation.packageKey !== packageKey) refuse('mcp_installation_pin_mismatch');
  if (options.componentId) {
    const provider = installation.provider;
    if (
      !provider ||
      provider.kind !== 'package' ||
      provider.protocol !== 'mcp' ||
      provider.sourceId !== installation.installationId ||
      provider.sourceRevisionId !== options.componentId
    )
      refuse('mcp_provider_pin_mismatch');
  }
  // The model may send exactly `operation` (already dispatched by the target) and `arguments`.
  if (context.input['operation'] !== toolName) refuse('mcp_operation_mismatch');
  const keys = Object.keys(context.input);
  if (keys.some((key) => key !== 'arguments' && key !== 'operation'))
    refuse('mcp_reserved_argument');
  const args = context.input['arguments'];
  if (!isPlainObject(args)) refuse('mcp_arguments_invalid');
  const resourceOperation =
    toolName === MCP_RESOURCE_LIST_OPERATION || toolName === MCP_RESOURCE_READ_OPERATION;
  const remoteToolName = toolName.startsWith(MCP_TOOL_OPERATION_PREFIX)
    ? toolName.slice(MCP_TOOL_OPERATION_PREFIX.length)
    : toolName;
  const candidates = componentsFor(
    options.owner,
    packageKey,
    installation.installationId,
    options.componentId ??
      (installation.provider?.kind === 'package' && installation.provider.protocol === 'mcp'
        ? installation.provider.sourceRevisionId
        : undefined)
  ).filter(
    (component) =>
      component.principal?.tenantId === invocation.principal.tenantId &&
      component.principal.workspaceId === invocation.principal.workspaceId &&
      component.principal.subjectKind === invocation.principal.subjectKind &&
      component.principal.subjectId === invocation.principal.subjectId &&
      component.controlVersion === installation.installationControlVersion &&
      component.packageDigest === installation.packageDigest &&
      (resourceOperation ||
        component.tools.some((tool) => toolOperationName(tool.name) === toolName))
  );
  if (candidates.length === 0) refuse('mcp_tool_not_bound');
  if (new Set(candidates.map((c) => c.componentId)).size > 1) refuse('mcp_provider_pin_missing');
  const component = candidates[0]!;
  if (resourceOperation) {
    try {
      if (toolName === MCP_RESOURCE_LIST_OPERATION) {
        // `resource.list` is documented as taking no arguments; refuse anything
        // else so the runtime matches the advertised `(arguments: {})` contract.
        if (Object.keys(args).length !== 0) refuse('mcp_resource_arguments_invalid');
        // The two listings are independent remote calls; run them together so a
        // slow server does not pay their latencies one after the other.
        const [resources, templates] = await Promise.all([
          options.owner.listResources(invocation, component.componentId, signal ?? undefined),
          options.owner.listResourceTemplates(
            invocation,
            component.componentId,
            signal ?? undefined
          )
        ]);
        return { result: { resources, templates } };
      }
      const uri = args['uri'];
      if (typeof uri !== 'string' || uri.length === 0 || Object.keys(args).length !== 1)
        refuse('mcp_resource_arguments_invalid');
      const contents = await options.owner.readResource(
        invocation,
        component.componentId,
        uri,
        signal ?? undefined
      );
      return { result: { contents } };
    } catch (error) {
      const code = boundaryCode(error);
      if (code) refuse(`mcp_${code}`);
      const platformCode = (error as { code?: unknown } | null)?.code;
      if (error instanceof Error && typeof platformCode === 'string')
        refuse(`mcp_platform_${platformCode}`);
      throw error;
    }
  }
  let outcome: McpCallOutcome;
  const operation = component.tools.find((tool) => tool.name === remoteToolName)?.businessOperation;
  try {
    const callArgs = [
      invocation.tool
        ? {
            ...invocation,
            tool: {
              ...invocation.tool,
              operations: invocation.tool.operations
                .filter(
                  (name) =>
                    name !== MCP_RESOURCE_LIST_OPERATION && name !== MCP_RESOURCE_READ_OPERATION
                )
                .map((name) =>
                  name.startsWith(MCP_TOOL_OPERATION_PREFIX)
                    ? name.slice(MCP_TOOL_OPERATION_PREFIX.length)
                    : name
                )
            }
          }
        : invocation,
      component.componentId,
      remoteToolName,
      args,
      signal ?? undefined
    ] as const;
    outcome = await (operation
      ? options.owner.call(...callArgs, context.businessOperation)
      : options.owner.call(...callArgs));
  } catch (error) {
    const code = boundaryCode(error);
    if (code === 'operation_unconfirmed')
      return externalEffectUnknown('MCP write requires reconciliation.');
    if (operation && !operation.check) context.notDispatched?.();
    if (code) refuse(`mcp_${code}`);
    const platformCode = (error as { code?: unknown } | null)?.code;
    if (error instanceof Error && typeof platformCode === 'string')
      refuse(`mcp_platform_${platformCode}`);
    throw error;
  }
  if (outcome.record.state === 'refused') context.notDispatched?.();
  if (outcome.record.state === 'tool-error' && operation && !operation.check)
    return externalEffectUnknown('MCP write requires reconciliation.', {
      intentId: outcome.record.id,
      result: outcome.record.result
    });
  const mapped = mapMcpOutcome(outcome);
  if (operation?.check && context.businessOperation) {
    const proof = mcpOperationEvidence(mapped);
    if (
      !proof ||
      proof.operationId !== context.businessOperation.operationId ||
      proof.inputDigest !== context.businessOperation.inputDigest
    )
      refuse('mcp_operation_proof_unverified');
  }
  return mapped;
}

export function createMcpPluginExecutor(options: McpExecutorOptions): McpExecutorRuntime {
  if (!options.owner) throw new Error('mcp: executor requires the real InstalledMcpOwner');
  if (!options.pluginKey) throw new Error('mcp: executor requires the standard package key');
  const packageKey = options.packageKey ?? options.pluginKey;
  // A tool call and a resource read are both remote calls whose completion this
  // process cannot prove, so one operation shape serves both.
  const operationFor = (name: string): PluginOperation => ({
    name,
    sideEffect: 'external-unknown',
    businessOperationForTool(tool) {
      const pin = tool.plugin;
      const provider = pin?.provider;
      if (
        !pin ||
        pin.packageKey !== packageKey ||
        provider?.kind !== 'package' ||
        provider.protocol !== 'mcp' ||
        provider.sourceId !== pin.installationId ||
        (options.componentId && options.componentId !== provider.sourceRevisionId) ||
        !tool.operations.includes(name)
      )
        return;
      const component = componentsFor(
        options.owner,
        packageKey,
        pin.installationId,
        provider.sourceRevisionId
      ).find(
        (row) =>
          row.controlVersion === pin.installationControlVersion &&
          row.packageDigest === pin.packageDigest &&
          mcpInterfaceSchemaDigest(row.tools) === provider.interfaceSchemaDigest
      );
      return component?.tools.find((entry) => toolOperationName(entry.name) === name)
        ?.businessOperation;
    },
    operationEvidence: mcpOperationEvidence,
    handler: (context) => runMcpOperation(options, name, context)
  });
  const executor: PluginOperationExecutor = {
    wrappedArguments: true,
    pluginKey: options.pluginKey,
    version: options.version ?? '1.0.0',
    description:
      options.description ??
      `MCP tools of standard package ${packageKey}: operations are the approved tool names currently served by this process.`,
    inputSchema: ARGUMENTS_SCHEMA,
    // The operation name is logical. The sealed installation, component and
    // principal select its implementation at dispatch, never global name counts.
    get operations(): readonly PluginOperation[] {
      const components = componentsFor(options.owner, packageKey, undefined, options.componentId);
      // No ready binding, no capability. The resource operations exist while the
      // component they read from is served — a server can publish resources
      // without exposing any tool, so the gate is the binding, not `tools.length`.
      if (components.length === 0) return [];
      const tools = [
        ...new Set(
          components.flatMap((component) =>
            component.tools.map((tool) => toolOperationName(tool.name))
          )
        )
      ].sort();
      return [...tools.map(operationFor), ...MCP_RESOURCE_OPERATIONS.map(operationFor)];
    }
  };
  return {
    executor,
    owner: options.owner,
    resume: () => options.owner.resumeSuspended(),
    close: () => options.owner.close()
  };
}

/**
 * Live standard-MCP capability projection. It never acquires resources: a
 * capability exists only while the owner already holds at least one ready
 * binding for the exact package component, and disappears immediately when
 * the owner releases or loses that binding.
 */
export function createMcpPluginExecutorResolver(
  owner: InstalledMcpOwner
): PluginOperationExecutorResolver {
  const cache = new Map<
    string,
    { packageKey: string; componentId: string; executor: PluginOperationExecutor }
  >();
  return {
    resolve(pluginKey) {
      const matches = owner
        .readyComponents()
        .filter(
          (component) =>
            standardMcpPluginKey(component.packageKey, component.componentId) === pluginKey
        );
      if (matches.length === 0) {
        cache.delete(pluginKey);
        return null;
      }
      const first = matches[0]!;
      if (
        matches.some(
          (component) =>
            component.packageKey !== first.packageKey || component.componentId !== first.componentId
        )
      )
        return null;
      let cached = cache.get(pluginKey);
      if (
        !cached ||
        cached.packageKey !== first.packageKey ||
        cached.componentId !== first.componentId
      ) {
        cached = {
          packageKey: first.packageKey,
          componentId: first.componentId,
          executor: createMcpPluginExecutor({
            owner,
            pluginKey,
            packageKey: first.packageKey,
            componentId: first.componentId
          }).executor
        };
        cache.set(pluginKey, cached);
      }
      return cached.executor;
    }
  };
}
