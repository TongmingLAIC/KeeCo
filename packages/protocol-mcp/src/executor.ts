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

/** Metadata for one durable component. No handler or local ownership is created. */
export function describeMcpPluginCapability(component: InstalledMcpReadyComponent): ToolCapability {
  const operations = [...new Set(component.tools.map((tool) => tool.name))].sort();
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
          description: `Operation to perform; one of the plugin's allowed operations`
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
      component.tools.some((tool) => tool.name === toolName)
  );
  if (candidates.length === 0) refuse('mcp_tool_not_bound');
  if (new Set(candidates.map((c) => c.componentId)).size > 1) refuse('mcp_provider_pin_missing');
  const component = candidates[0]!;
  let outcome: McpCallOutcome;
  try {
    outcome = await options.owner.call(
      invocation,
      component.componentId,
      toolName,
      args,
      signal ?? undefined
    );
  } catch (error) {
    // Everything the owner throws is refused BEFORE any send (authorization, fence,
    // admission, conflict); the runtime persists post-send failures as records instead.
    const code = boundaryCode(error);
    if (code) refuse(`mcp_${code}`);
    const platformCode = (error as { code?: unknown } | null)?.code;
    if (error instanceof Error && typeof platformCode === 'string')
      refuse(`mcp_platform_${platformCode}`);
    throw error;
  }
  return mapMcpOutcome(outcome);
}

export function createMcpPluginExecutor(options: McpExecutorOptions): McpExecutorRuntime {
  if (!options.owner) throw new Error('mcp: executor requires the real InstalledMcpOwner');
  if (!options.pluginKey) throw new Error('mcp: executor requires the standard package key');
  const packageKey = options.packageKey ?? options.pluginKey;
  const operationFor = (name: string): PluginOperation => ({
    name,
    // Every remote tools/call is an external effect whose completion this process cannot prove.
    sideEffect: 'external-unknown',
    handler: (context) => runMcpOperation(options, name, context)
  });
  const executor: PluginOperationExecutor = {
    pluginKey: options.pluginKey,
    version: options.version ?? '1.0.0',
    description:
      options.description ??
      `MCP tools of standard package ${packageKey}: operations are the approved tool names currently served by this process.`,
    inputSchema: ARGUMENTS_SCHEMA,
    // The operation name is logical. The sealed installation, component and
    // principal select its implementation at dispatch, never global name counts.
    get operations(): readonly PluginOperation[] {
      return [
        ...new Set(
          componentsFor(options.owner, packageKey, undefined, options.componentId).flatMap(
            (component) => component.tools.map((tool) => tool.name)
          )
        )
      ]
        .sort()
        .map(operationFor);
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
