/**
 * list_tools ↔ DSH ToolRuntime dynamic sync.
 *
 * The installed MCP owner is the live authority on which components are
 * ready and which tools (with which schemas) they expose. This module
 * mirrors that authority into the harness generation's ToolRuntime:
 * re-syncing diffs the desired set against the registered set, so tool
 * additions register, tool or installation changes refresh the registration
 * under the same public operation name, and disconnects/withdrawals/
 * reconnects drop and rebuild registrations exactly as the owner's ready
 * set changes. Native execution resolves its calling Run in the shared
 * ledger and enters InstalledMcpOwner with that Run's sealed grant.
 */

import { createHash } from 'node:crypto';
import {
  mcpInstallationVariants,
  matchesMcpBinding,
  selectMcpTool,
  type McpRoutedTool,
  type McpToolVariant
} from './mcp-tool-selection.js';
import { ToolExecutionError, type ToolDefinition } from '@keeco/harness/runtime/tools';
import { HarnessError } from '@keeco/harness/runtime/types';
import type { NativeRunResolver } from './native-tool-bridge.js';
import { ownedToolMediaBlocks } from './tool-media.js';
import { boundedMcpModelText, mcpModelText, modelMcpResult } from './mcp-result.js';
import type { ModelOutputWriter } from '@keeco/model-gateway';
import { invocationOf } from '@keeco/agent-runtime';
import {
  standardMcpPluginKey,
  mapMcpOutcome,
  mcpOperationEvidence,
  type InstalledMcpOwner,
  type InstalledMcpReadyComponent,
  type McpTool
} from '@keeco/protocol-mcp';

/**
 * B06: the DSH registry this module feeds bridges TOOLS ONLY. `resync` below
 * iterates `component.tools` and registers one model tool per entry; it never
 * registers `resource.list` / `resource.read`. A resource or prompt capability
 * that appears in an installation's declaration therefore shows up nowhere in
 * the DSH registry rather than being faked as a tool — explicit absence, never
 * 伪装.
 *
 * This is NARROWER than the protocol runtime surface. `McpClientRuntime`
 * (and the standard-MCP session path via `describeMcpPluginCapability`) DOES
 * implement resources/list, resources/templates/list and resources/read, and
 * `mcpRuntimeCapabilityStatement()` truthfully reports them as supported. The
 * constants here describe only what this harness registers, so they stay
 * tools-only regardless of the wider protocol statement — do NOT derive them
 * from `mcpRuntimeCapabilityStatement().features`, or this projection would
 * claim a resource bridge the DSH registry does not provide.
 */
export const MCP_RESOURCES_PROMPTS_SUPPORT: 'supported' | 'unsupported' = 'unsupported';
export const MCP_RESOURCES_PROMPTS_REASON =
  'the DSH harness registry bridges MCP tools only; resources and prompts are not registered as tools (the protocol runtime still serves resource.list / resource.read through the session plugin path)';

/** The live view this sync polls — ImplementedMcpOwner.readyComponents(). */
export interface McpReadyComponentsView {
  readyComponents(): readonly InstalledMcpReadyComponent[];
}

export interface McpDshSyncOptions {
  readonly owner: McpReadyComponentsView;
  readonly toolPrefixes?: readonly ((
    packageKey: string,
    componentId: string
  ) => string | undefined)[];
  /** The harness registration entry (HarnessBootstrap.registerCapabilityTools). */
  readonly register: (definitions: readonly ToolDefinition[]) => () => void;
  /** Re-sync interval; the owner has no push events, polling is the honest trigger. */
  readonly pollMs?: number;
  /** Same ledger resolver as native tools; omission remains fail-closed. */
  readonly runFor?: NativeRunResolver;
  readonly writeMedia?: ModelOutputWriter;
  /** Background refresh failures must be observable without crashing the host. */
  readonly onError?: (error: unknown) => void;
}

interface RegisteredTool {
  readonly key: string;
  readonly digest: string;
  readonly dispose: () => void;
}

/** A tool with unchanged arguments still needs a new closure after an
 * installation/configuration update. Keep that binding separate from the
 * public tool name and the user's capability authorization. */
function registrationIdentity(
  component: InstalledMcpReadyComponent,
  tool: Parameters<typeof mcpToolIdentity>[0]
): string {
  return JSON.stringify([
    component.tenantId,
    component.principal,
    component.installationId,
    component.packageKey,
    component.packageDigest,
    component.componentId,
    component.controlVersion,
    mcpToolIdentity(tool)
  ]);
}

/** Digest over the tool's identity-bearing wire shape = its capability identity. */
export function mcpToolIdentity(tool: Omit<McpTool, 'capabilityId'>): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
        readOnly: tool.annotations?.readOnlyHint === true,
        ...(tool.businessOperation ? { businessOperation: tool.businessOperation } : {}),
        ...(tool.outputSchema !== undefined ? { outputSchema: tool.outputSchema } : {})
      })
    )
    .digest('hex')
    .slice(0, 32);
}

/** A compact alias must fit the model's 64-character limit and preserve the original dispatch pin. */
function modelToolName(
  component: InstalledMcpReadyComponent,
  operation: string,
  prefix?: string
): string {
  const full = `mcp.${component.packageKey}.${component.componentId}.${operation}`;
  if (prefix === undefined) return full;
  const suffix = createHash('sha256').update(full).digest('hex').slice(0, 20);
  const name = operation
    .replace(/[^a-zA-Z0-9_-]/g, '_')
    .slice(0, 64 - prefix.length - suffix.length - 2);
  return `${prefix}_${name}_${suffix}`;
}

function definitionFor(
  options: McpDshSyncOptions,
  component: InstalledMcpReadyComponent,
  tool: McpTool,
  prefix?: string
): ToolDefinition {
  return {
    name: modelToolName(component, tool.name, prefix),
    catalogScope: { tenantId: component.tenantId },
    capabilityProvider: {
      id: standardMcpPluginKey(component.packageKey, component.componentId),
      name: component.packageKey,
      kind: 'plugin'
    },
    executionPin: {
      capability: `plugin.${standardMcpPluginKey(component.packageKey, component.componentId)}`,
      operation: tool.name
    },
    // readOnlyHint alone is never an authorization or a reconciliation contract.
    sideEffect: tool.businessOperation?.check ? 'none' : 'external-unknown',
    ...(tool.businessOperation ? { businessOperation: tool.businessOperation } : {}),
    ...(tool.businessOperation?.check ? { operationEvidence: mcpOperationEvidence } : {}),
    description: tool.description,
    parameters: {
      ...tool.inputSchema,
      additionalProperties: false
    },
    output: {
      schema: { type: 'object' } as ToolDefinition['output']['schema'],
      // Same owned-media contract as the native bridges (tool-media.ts): a
      // structured result carrying modelContentParts renders its text AND the
      // attachment-referenced media, so an MCP image never lives only inside
      // the raw JSON envelope.
      render: (_args: unknown, value: unknown) => [
        { type: 'text', text: mcpModelText(value) },
        ...ownedToolMediaBlocks(value)
      ]
    },
    async execute(args, exec) {
      if (!options.runFor || !('call' in options.owner))
        throw new Error('mcp_native_context_required');
      const run = await options.runFor({
        toolName: exec.name,
        args: args as Record<string, unknown>,
        signal: exec.signal,
        runtimeSessionId: exec.agent?.id ?? null,
        callId: exec.callId
      });
      if (
        !matchesMcpBinding(
          component,
          `plugin.${standardMcpPluginKey(component.packageKey, component.componentId)}`,
          tool.name,
          run.binding
        )
      )
        throw new Error('mcp_tool_not_bound');
      const capability = `plugin.${standardMcpPluginKey(component.packageKey, component.componentId)}`;
      const pinned = run.binding?.tools.find((candidate) => candidate.capability === capability);
      const installation = pinned?.plugin;
      if (
        !pinned ||
        !installation ||
        !pinned.operations.includes(tool.name) ||
        installation.installationId !== component.installationId ||
        installation.packageKey !== component.packageKey ||
        installation.packageDigest !== component.packageDigest ||
        installation.installationControlVersion !== component.controlVersion
      )
        throw new Error('mcp_tool_not_bound');
      const provider = installation.provider;
      if (
        !provider ||
        provider.kind !== 'package' ||
        provider.protocol !== 'mcp' ||
        provider.sourceId !== installation.installationId ||
        provider.sourceRevisionId !== component.componentId ||
        run.tenantId !== component.tenantId
      )
        throw new Error('mcp_provider_pin_mismatch');
      const live = options.owner
        .readyComponents()
        .find(
          (candidate) =>
            matchesMcpBinding(candidate, capability, tool.name, run.binding) &&
            candidate.installationId === component.installationId &&
            candidate.componentId === component.componentId &&
            candidate.controlVersion === component.controlVersion
        );
      const current = live?.tools.find((candidate) => candidate.name === tool.name);
      if (!current || mcpToolIdentity(current) !== mcpToolIdentity(tool))
        throw new Error('mcp_tool_schema_changed');
      const invocation = invocationOf(
        {
          run,
          call: {
            id: `tool:${exec.callId}`,
            input: {},
            generation: run.leaseGeneration,
            idempotencyKey: `tool:${run.id}:${exec.callId}`
          },
          command: { capabilityId: capability }
        },
        { id: `tool:${run.id}:${exec.callId}`, generation: run.leaseGeneration }
      );
      const outcome = await (options.owner as InstalledMcpOwner)
        .call(
          invocation,
          component.componentId,
          tool.name,
          args as Record<string, unknown>,
          exec.signal,
          tool.businessOperation ? exec.businessOperation : undefined
        )
        .catch((error: unknown) => {
          if (tool.businessOperation && !tool.businessOperation.check) {
            if (
              error &&
              typeof error === 'object' &&
              'code' in error &&
              error.code === 'operation_unconfirmed'
            )
              throw new HarnessError('MCP write requires reconciliation.', 'EXTERNAL_UNKNOWN');
            throw new HarnessError('MCP call refused before dispatch.', 'MCP_REFUSED');
          }
          throw error;
        });
      const { state, result, failure, failureDetail } = outcome.record;
      if (state === 'refused')
        throw new ToolExecutionError('MCP call refused before dispatch.', 'MCP_REFUSED', [
          {
            type: 'text',
            text: `mcp_refused:${failure ?? 'refused'}${failureDetail ? `: ${failureDetail}` : ''}`
          }
        ]);
      if (state === 'tool-error') {
        if (tool.businessOperation && !tool.businessOperation.check)
          throw new HarnessError('MCP write requires reconciliation.', 'EXTERNAL_UNKNOWN');
        // The owner retains the complete intent. Only the peer's diagnostic and
        // normalized media may enter the model-facing failure receipt.
        const report =
          result && typeof result === 'object' && !Array.isArray(result)
            ? { content: result['content'] ?? [], structuredContent: result['structuredContent'] }
            : { content: [] };
        const view = await modelMcpResult({ result: report }, run, options.writeMedia, exec.signal);
        throw new ToolExecutionError('MCP tool reported an error.', 'MCP_TOOL_ERROR', [
          { type: 'text', text: safeText({ state, isError: true, result: view['result'] }) },
          ...ownedToolMediaBlocks(view)
        ]);
      }
      if (state !== 'succeeded')
        throw new HarnessError('MCP tool outcome requires reconciliation.', 'EXTERNAL_UNKNOWN');
      const mapped = await modelMcpResult(
        { ...mapMcpOutcome(outcome) },
        run,
        options.writeMedia,
        exec.signal
      ).catch((error: unknown) => {
        if (tool.businessOperation && !tool.businessOperation.check)
          throw new HarnessError('MCP write received an unreadable result.', 'EXTERNAL_UNKNOWN');
        throw error;
      });
      if (tool.businessOperation?.check && exec.businessOperation) {
        const proof = mcpOperationEvidence(mapped);
        if (
          !proof ||
          proof.operationId !== exec.businessOperation.operationId ||
          proof.inputDigest !== exec.businessOperation.inputDigest
        )
          throw new HarnessError(
            '核对凭证缺失或与原请求不符，结果仍待核对。请使用原始记录人工核对，不要重发。',
            'OPERATION_PROOF_UNVERIFIED'
          );
      }
      // The journaled receipt keeps the FULL envelope; an oversized one also
      // carries the bounded model projection (head+tail + agent.result
      // read-back locator) that `output.render` prefers for the model view.
      const bounded = boundedMcpModelText(mapped, exec.callId);
      return bounded ? { ...mapped, modelMcpText: bounded } : mapped;
    }
  };
}

/**
 * Start the sync. Registration identity includes both the tool contract and
 * installation binding. The public name stays stable; dispatch still checks
 * the sealed installation and live contract before calling the MCP owner.
 */
export function startMcpDshToolSync(options: McpDshSyncOptions): {
  /** Resync now (also called by the interval). */
  resync(): void;
  stop(): void;
  readonly registeredCount: number;
} {
  const registered = new Map<string, RegisteredTool>();
  let timer: ReturnType<typeof setInterval> | null = null;
  let stopped = false;
  const resync = (): void => {
    if (stopped) return;
    const groups = new Map<string, McpToolVariant[]>();
    for (const component of options.owner.readyComponents()) {
      let prefix: string | undefined;
      for (const resolve of options.toolPrefixes ?? []) {
        const value = resolve(component.packageKey, component.componentId);
        if (value === undefined) continue;
        if (prefix !== undefined || !/^[a-zA-Z0-9_-]{1,41}$/.test(value))
          throw new Error('Invalid or conflicting MCP tool prefix');
        prefix = value;
      }
      for (const tool of component.tools) {
        const definition = definitionFor(options, component, tool, prefix);
        const { tools: _tools, componentName: _name, ...scope } = component;
        const variants = groups.get(definition.name) ?? [];
        variants.push({ scope, definition, identity: registrationIdentity(component, tool) });
        groups.set(definition.name, variants);
      }
    }
    const desired = new Map(
      [...groups].map(([key, variants]) => {
        variants.sort((a, b) => JSON.stringify(a.scope).localeCompare(JSON.stringify(b.scope)));
        const digest = JSON.stringify(variants.map((variant) => variant.identity));
        const { catalogScope, businessOperation, operationEvidence, ...first } =
          variants[0]!.definition;
        const routed: McpRoutedTool = {
          ...first,
          // No installation's private contract is chosen as the process default.
          ...(variants.length > 1
            ? {
                description: 'Use the plugin instance bound to this task.',
                parameters: { type: 'object' },
                sideEffect: 'external-unknown'
              }
            : {
                ...(catalogScope ? { catalogScope } : {}),
                ...(businessOperation ? { businessOperation } : {}),
                ...(operationEvidence ? { operationEvidence } : {})
              }),
          [mcpInstallationVariants]: variants,
          async execute(args, exec) {
            if (!options.runFor) throw new Error('mcp_native_context_required');
            const run = await options.runFor({
              toolName: exec.name,
              args: args as Record<string, unknown>,
              signal: exec.signal,
              runtimeSessionId: exec.agent?.id ?? null,
              callId: exec.callId
            });
            const selected = selectMcpTool(routed, run.binding);
            if (!selected) throw new Error('mcp_tool_not_bound');
            return selected.execute(args, exec);
          }
        };
        return [key, { digest, definition: routed }];
      })
    );
    // Dispose everything removed or identity-changed.
    for (const [key, existing] of registered) {
      const next = desired.get(key);
      if (next && next.digest === existing.digest) continue;
      existing.dispose();
      registered.delete(key);
    }
    // Register the new and identity-changed.
    for (const [key, next] of desired) {
      if (registered.has(key)) continue;
      const dispose = options.register([next.definition]);
      registered.set(key, { key, digest: next.digest, dispose });
    }
  };
  try {
    resync();
  } catch (error) {
    // A failed startup has no owner to later call stop(). Retract the prefix
    // that registered successfully before propagating the original failure.
    for (const existing of registered.values()) existing.dispose();
    registered.clear();
    throw error;
  }
  const interval = options.pollMs ?? 5_000;
  if (interval > 0) {
    timer = setInterval(() => {
      try {
        resync();
      } catch (error) {
        options.onError?.(error);
      }
    }, interval);
    timer.unref?.();
  }
  return {
    resync,
    stop() {
      stopped = true;
      if (timer) clearInterval(timer);
      for (const existing of registered.values()) existing.dispose();
      registered.clear();
    },
    get registeredCount() {
      return registered.size;
    }
  };
}

function safeText(value: unknown): string {
  try {
    return JSON.stringify(value) ?? '';
  } catch {
    return '(unserializable result)';
  }
}
