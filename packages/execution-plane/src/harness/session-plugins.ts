import { Context, FiberState, mountServiceScope, type Plugin } from '@keeco/cordis';
import {
  type BoundSessionPlugin,
  type BoundTool,
  type ExecutionBinding,
  type ExecutionTarget
} from '@keeco/agent-runtime';
import { sessionPluginSelectionKey } from '@keeco/contracts';
import { registerDeferredSessionPlugins, sessionPluginGroups } from './deferred-session-plugins.js';
import {
  createCompositionPlugin,
  createCompositionRevision,
  type PluginRegistration
} from '@keeco/plugins';
import { ToolRuntime } from '@keeco/harness/runtime/tools';
import { SystemPrompt, renderPrompt, renderContextSections } from '@keeco/harness/runtime/context';
import { nativeToolParameters } from './tool-parameters.js';
import { defineNativeTargetToolDefinitions, type NativeRunResolver } from './native-tool-bridge.js';
import { SessionPluginBindingError } from './session-plugin-error.js';
import type { AgentBindingUseGuard } from '../agent-binding-use.js';
import type { PluginLifecycleObserver } from './session-plugin-lifecycle.js';
import { sessionKernelPorts, type SessionRunSource } from './session-kernel.js';

/** The closure holds the host runtime and binding. Only register is published in the child. */
function sessionCapabilities(
  root: Context,
  boundTools: readonly BoundTool[],
  targets: readonly ExecutionTarget[],
  runFor: NativeRunResolver,
  modelTools: ToolRuntime | undefined,
  withBindingCommitGuard?: AgentBindingUseGuard
): Context['sessionCapabilities'] {
  return Object.freeze({
    register(
      caller: Context,
      capabilities: readonly string[],
      options: { initiallyVisible?: readonly string[] } = {}
    ) {
      if (
        root.fiber.uid === null ||
        !Context.is(caller) ||
        caller.fiber.ctx.root.fiber !== root.fiber
      )
        throw new Error('session_capability_owner_mismatch');
      if (!modelTools && capabilities.length) throw new Error('session_tools_unavailable');
      caller.fiber.effect(function* () {
        for (const id of capabilities) {
          const tool = boundTools.find((row) => row.capability === id);
          if (!tool) continue;
          const target = targets.find((value) => value.describeCapability?.(id));
          if (!target || target.describeCapability?.(id)?.version !== tool.capabilityVersion)
            throw new SessionPluginBindingError('session_plugin_capability_changed');
          for (const definition of defineNativeTargetToolDefinitions({
            target,
            capabilityId: id,
            runFor,
            ...(withBindingCommitGuard ? { withBindingCommitGuard } : {})
          })) {
            yield modelTools!.register({
              ...definition,
              ...(options.initiallyVisible?.includes(id)
                ? { initiallyVisible: true as const }
                : {}),
              parameters: nativeToolParameters(definition.parameters, tool)
            });
          }
        }
      }, 'session capability registrations');
    }
  });
}

/** Load the exact registered Cordis modules using a single Loader batch. */
export async function sessionPluginComposition(
  binding: ExecutionBinding,
  targets: readonly ExecutionTarget[],
  runFor: NativeRunResolver,
  resolve: (entry: BoundSessionPlugin) => Promise<PluginRegistration>,
  withBindingCommitGuard?: AgentBindingUseGuard,
  lifecycle?: PluginLifecycleObserver,
  run: Omit<SessionRunSource, 'runFor'> = {}
): Promise<readonly Plugin[]> {
  const ports = sessionKernelPorts({ ...run, runFor });
  const composition = binding.pluginComposition ?? [];
  const deferred = sessionPluginGroups(composition.filter((entry) => entry.onDemand));
  const eager = composition.filter((entry) => !entry.onDemand);
  const grouped = deferred.map((entries) => {
    const keys = new Set(entries.map((entry) => sessionPluginSelectionKey(entry.selection)));
    return {
      entries,
      tools: binding.tools.filter(
        (tool) => tool.sessionPlugin && keys.has(sessionPluginSelectionKey(tool.sessionPlugin))
      )
    };
  });
  // A tool-only installation has no Cordis session entry. Its scoped adapter follows
  // the same discovery boundary, including MCP tools called through registry aliases.
  if (binding.tools.some((tool) => tool.capability === 'tools.load')) {
    const installations = new Map<string, BoundTool[]>();
    for (const tool of binding.tools) {
      if (!tool.automaticSessionPlugin || !tool.sessionPlugin) continue;
      const key = sessionPluginSelectionKey(tool.sessionPlugin);
      const group = installations.get(key) ?? [];
      group.push(tool);
      installations.set(key, group);
    }
    for (const tools of installations.values()) grouped.push({ entries: [], tools });
  }
  const deferredTools = new Set(grouped.flatMap((group) => group.tools));
  const installed = sessionPluginAdapters(
    {
      ...binding,
      tools: binding.tools.filter(
        (tool) => (!binding.pluginComposition || !tool.cordis) && !deferredTools.has(tool)
      )
    },
    targets,
    runFor,
    withBindingCommitGuard
  );

  async function mount(
    ctx: Context,
    rows: readonly BoundSessionPlugin[],
    tools: readonly BoundTool[]
  ) {
    const registrations = await Promise.all(rows.map(resolve));
    const entries = rows.map((row, index) => ({
      ...row.entry,
      ...(!('config' in row.entry) && registrations[index]?.config !== undefined
        ? { config: registrations[index]!.config }
        : {})
    }));
    for (const [index, registration] of registrations.entries()) {
      if (registration.name !== entries[index]!.name || registration.id !== entries[index]!.id)
        throw new SessionPluginBindingError('session_plugin_module_changed');
    }
    const modules = new Map<string, PluginRegistration>();
    for (const registration of registrations) {
      const previous = modules.get(registration.name);
      if (previous && previous.plugin !== registration.plugin)
        throw new Error('Conflicting Cordis module versions in one session');
      modules.set(registration.name, registration);
    }
    const preset = createCompositionPlugin(
      createCompositionRevision(binding.bindingId, entries),
      [...modules.values()].map(({ name, plugin }) => ({ name, plugin })),
      ports
    );
    const modelTools = ctx.get('tools');
    const parentPrompt = ctx.get('systemPrompt');
    const scope = mountServiceScope(ctx, `session plugins ${binding.bindingId}`).context;
    const observed = lifecycle?.scope(
      scope,
      rows.map((row, index) => ({ row, plugin: registrations[index]?.plugin })),
      tools
    );
    const provides = new Set(rows.flatMap((row) => row.provide));
    // A module can supply its own tools or prompt. A native tool runtime always
    // needs a private prompt for its schema provider, even in that case.
    if (parentPrompt || modelTools) {
      const promptScope =
        provides.has('systemPrompt') || !parentPrompt ? scope.isolate('systemPrompt') : scope;
      await promptScope.plugin((local) => {
        new SystemPrompt(local, {}, 'contributions');
      });
      if (modelTools && !provides.has('tools')) await promptScope.plugin(ToolRuntime);
    }
    scope.provide(
      'sessionCapabilities',
      sessionCapabilities(scope, tools, targets, runFor, modelTools, withBindingCommitGuard)
    );
    try {
      await scope.plugin(preset);
    } catch (error) {
      observed?.failed(error);
      throw error;
    }
    observed?.mounted();
    // Publish only after the full Loader batch is ready. Unpublish first on
    // shutdown, and retract the projection if the private prompt is withdrawn.
    if (parentPrompt && !provides.has('systemPrompt'))
      await scope.inject(['systemPrompt'], (local) =>
        parentPrompt.includeContributions(local.systemPrompt)
      );
  }
  if (!composition.length && !grouped.length) return installed;
  return [
    ...installed,
    {
      name: 'session-plugin-composition',
      async apply(ctx) {
        const inject = ['tools', 'systemPrompt'].filter((name) => ctx.get(name) !== undefined);
        await ctx.plugin({
          name: 'session-plugin-services',
          inject,
          async apply(local) {
            if (eager.length)
              await mount(
                local,
                eager,
                binding.tools.filter((tool) => !deferredTools.has(tool))
              );
            if (!grouped.length) return;
            registerDeferredSessionPlugins(
              local,
              grouped.map((group) => ({
                tools: group.tools,
                async mount(owner: Context) {
                  if (group.entries.length) await mount(owner, group.entries, group.tools);
                  for (const adapter of sessionPluginAdapters(
                    { ...binding, tools: group.tools.filter((tool) => !tool.cordis) },
                    targets,
                    runFor,
                    withBindingCommitGuard
                  )) {
                    const fiber = owner.plugin(adapter);
                    // Discovery already checked the live installation before mounting it.
                    lifecycle?.adapter(fiber, String(adapter.name ?? ''), true);
                    await fiber;
                  }
                }
              })),
              (tool) => {
                const target = targets.find(
                  (value) =>
                    value.describeCapability?.(tool.capability)?.version === tool.capabilityVersion
                );
                if (!target) return [];
                return defineNativeTargetToolDefinitions({
                  target,
                  capabilityId: tool.capability,
                  runFor
                }).map((definition) => ({
                  ...definition,
                  parameters: nativeToolParameters(definition.parameters, tool)
                }));
              }
            );
          }
        });
      }
    }
  ];
}

export interface GraphSessionCompositionPort {
  project(
    runId: string,
    nodeKey: string,
    binding: ExecutionBinding,
    signal?: AbortSignal
  ): Promise<{
    instructions: string;
    contexts: string[];
  }>;
  release(runId: string, nodeKey?: string): Promise<void>;
}

interface GraphNodeScope {
  runId: string;
  bindingId: string;
  context: Context;
  ready: Promise<unknown>;
  dispose: () => Promise<void>;
  retiring: boolean;
}

/** Each graph node keeps a private service and event namespace. Its host owns the cleanup. */
export class GraphSessionCompositions implements GraphSessionCompositionPort {
  private readonly scopes = new Map<string, GraphNodeScope>();
  private readonly timer: ReturnType<typeof setInterval>;
  private sweeping: Promise<void> | undefined;
  private closed = false;
  constructor(
    private readonly options: {
      owner: Context;
      plugins: (binding: ExecutionBinding, runId: string) => Promise<readonly Plugin[]>;
      active: (runId: string) => Promise<boolean>;
    }
  ) {
    options.owner.effect(() => () => this.close(), 'graph session compositions');
    this.timer = setInterval(() => {
      this.sweeping ??= this.sweep().finally(() => {
        this.sweeping = undefined;
      });
      void this.sweeping.catch(() => {}); // Retain failed scopes for the next cleanup attempt.
    }, 3000);
    this.timer.unref();
  }
  private get closing() {
    const owner = this.options.owner.fiber;
    return this.closed || owner.uid === null || owner.state === FiberState.UNLOADING;
  }
  private async sweep() {
    for (const runId of new Set([...this.scopes.values()].map((scope) => scope.runId)))
      if (!(await this.options.active(runId))) await this.release(runId);
  }
  async project(runId: string, nodeKey: string, binding: ExecutionBinding, signal?: AbortSignal) {
    if (this.closing) throw new Error('session_composition_closed');
    const key = JSON.stringify([runId, nodeKey]);
    let state = this.scopes.get(key);
    if (state && state.bindingId !== binding.bindingId)
      throw new Error('session_composition_binding_changed');
    if (!state) {
      const { context, dispose } = mountServiceScope(this.options.owner, `graph node ${key}`);
      const ready = context
        .plugin({
          name: 'graph-session',
          apply: async (node) => {
            await node.plugin(SystemPrompt, { includeHarnessIdentity: false });
            await node.plugin(ToolRuntime);
            for (const plugin of await this.options.plugins(binding, runId))
              await node.plugin(plugin);
          }
        })
        .await();
      const scope: GraphNodeScope = {
        runId,
        bindingId: binding.bindingId,
        context,
        ready,
        dispose,
        retiring: false
      };
      state = scope;
      this.scopes.set(key, state);
    }
    try {
      await state.ready;
    } catch (cause) {
      try {
        await this.releaseScope(key, state);
      } catch (cleanup) {
        throw new AggregateError([cause, cleanup], 'Graph node setup and cleanup failed', {
          cause: cleanup
        });
      }
      throw cause;
    }
    if (this.closing || state.retiring || state.context.fiber.uid === null)
      throw new Error('session_composition_closed');
    signal?.throwIfAborted();
    const assembly = await (state.context.get('systemPrompt') as SystemPrompt).assemble({
      ...(signal ? { signal } : {})
    });
    await assembly.validate?.(signal);
    if (this.closing || state.retiring || state.context.fiber.uid === null)
      throw new Error('session_composition_closed');
    return {
      instructions: renderPrompt(assembly),
      contexts: renderContextSections(assembly).map((row) => row.text)
    };
  }
  private async releaseScope(key: string, scope: GraphNodeScope) {
    scope.retiring = true;
    await scope.dispose();
    if (this.scopes.get(key) === scope) this.scopes.delete(key);
  }
  async release(runId: string, nodeKey?: string) {
    for (const [key, scope] of this.scopes) {
      if (
        scope.runId !== runId ||
        (nodeKey !== undefined && key !== JSON.stringify([runId, nodeKey]))
      )
        continue;
      await this.releaseScope(key, scope);
    }
  }
  async close() {
    this.closed = true;
    clearInterval(this.timer);
    const results = await Promise.allSettled([
      this.sweeping,
      ...[...new Set([...this.scopes.values()].map((scope) => scope.runId))].map((runId) =>
        this.release(runId)
      )
    ]);
    const failures = results.filter(
      (result): result is PromiseRejectedResult => result.status === 'rejected'
    );
    if (failures.length)
      throw new AggregateError(
        failures.map((result) => result.reason),
        'Session composition cleanup failed'
      );
  }
}

/** Session adapters borrow the application plugin's governed capability.
 * Cordis owns every scoped registration and retracts it with the Agent scope.
 * No product names, HTTP bridges or persistent installation writes here. */
export function sessionPluginAdapters(
  binding: ExecutionBinding,
  targets: readonly ExecutionTarget[],
  runFor: NativeRunResolver,
  withBindingCommitGuard?: AgentBindingUseGuard
): readonly Plugin[] {
  const groups = new Map<string, (typeof binding.tools)[number][]>();
  for (const tool of binding.tools) {
    if (!tool.cordis && !tool.plugin && !tool.connector) continue;
    const id = tool.cordis
      ? `${tool.cordis.sourceNamespace}:${tool.cordis.packageKey}`
      : tool.plugin
        ? tool.plugin.installationId
        : `connector:${tool.connector!.connectorId}`;
    const group = groups.get(id) ?? [];
    group.push(tool);
    groups.set(id, group);
  }
  return [...groups].map(([id, tools]) => ({
    name: `session-adapter:${id}`,
    inject: ['tools', 'systemPrompt'],
    apply(ctx) {
      const runtime = ctx.tools;
      const unavailable: string[] = [];
      for (const tool of tools) {
        // Free conversations discover these tools without selecting a connection
        // or declaring them as task dependencies. Availability is not authority:
        // an unavailable optional tool is removed, never rebound or executed.
        const optional =
          tool.automaticSessionPlugin ||
          (!binding.agent &&
            !binding.agentDebug &&
            !binding.graph &&
            tool.connector?.unbound === true &&
            !tool.plugin &&
            !tool.cordis &&
            !tool.sessionPlugin &&
            !tool.workflow);
        const registrations: (() => void)[] = [];
        try {
          const target = targets.find((value) => value.describeCapability?.(tool.capability));
          const capability = target?.describeCapability?.(tool.capability);
          if (!target || !capability || capability.version !== tool.capabilityVersion)
            throw new SessionPluginBindingError('session_plugin_adapter_changed');
          const definitions = defineNativeTargetToolDefinitions({
            target,
            capabilityId: tool.capability,
            runFor,
            ...(withBindingCommitGuard ? { withBindingCommitGuard } : {})
          });
          for (const definition of definitions)
            registrations.push(
              runtime.register({
                ...definition,
                ...(!tool.automaticSessionPlugin &&
                tool.sessionPlugin &&
                !('cordis' in tool.sessionPlugin) &&
                tool.plugin
                  ? {
                      initiallyVisible: true as const,
                      description: `${tool.plugin.packageKey}: ${definition.description}`
                    }
                  : {}),
                parameters: nativeToolParameters(definition.parameters, tool)
              })
            );
        } catch (error) {
          for (const dispose of registrations.reverse()) dispose();
          if (!optional) throw error;
          unavailable.push(tool.capability);
          ctx.logger('session-tools').warn('optional_tool_unavailable: %s', tool.capability);
        }
      }
      if (unavailable.length) {
        ctx.systemPrompt.context({
          name: `optional-tools:${id}`,
          order: ctx.systemPrompt.getContextOrder('OPTIONAL_TOOL_AVAILABILITY'),
          interpolate: false,
          text: `These optional tools are unavailable for this run: ${unavailable.join(', ')}. Do not call them or claim to have used them. Continue work that does not require them. If the user's task needs one, explain that the required tool is currently unavailable.`
        });
      }
    }
  }));
}
