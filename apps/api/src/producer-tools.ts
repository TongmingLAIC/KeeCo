import { currentModelInvocationOrigin } from '@keeco/agent-runtime';
import {
  applicationDomainPermissions,
  type SqliteApplicationInvocation
} from '@keeco/execution-plane';
import type { BuiltinToolContribution } from '@keeco/plugins/catalog';
import { join } from 'node:path';
import type { HostBundle } from './builtin-bundles.js';
import type { PluginEngineHost } from './plugin-engine-host.js';

export interface ProducerToolOptions {
  bundle: HostBundle;
  host: {
    validateProgram(id: string): Promise<void>;
  };
  directory: string;
  configuration: Record<string, string>;
  bridge(): PluginEngineHost | undefined;
  authority(): SqliteApplicationInvocation | undefined;
  lifetime(): AbortSignal | undefined;
}

import type {
  ProducerTool,
  ProducerToolContext
} from '@keeco/plugins/composition/producer-contracts';

export function producerToolContext(
  name: string,
  options: ProducerToolOptions
): ProducerToolContext {
  return {
    bundle: options.bundle,
    configuration: options.configuration,
    register: (adapter, tools) => producerTools(name, options, adapter, tools)
  };
}

/** The selected session operation, live installation and exact Bundle bytes authorize each call. */
export function producerTools(
  name: string,
  options: ProducerToolOptions,
  adapterPath: string,
  tools: ProducerTool[]
): BuiltinToolContribution[] {
  const allowed = applicationDomainPermissions(name);
  if (
    !allowed.length ||
    allowed.length !== tools.length ||
    !allowed.every((id) => tools.some((tool) => tool.id === id))
  )
    throw Error(`${name}_permission_inventory_changed`);
  const adapter = options.bundle.supply.files.find((file) => file.path === adapterPath);
  if (!adapter) throw Error(`${name}_adapter_missing`);
  const executableId = 'bundle.' + name;
  return tools.map((tool) => {
    const { id, description, schema, sideEffect, display } = tool;
    // The runtime accepts at most one hour per call. The same budget bounds execution and lease renewal.
    const timeoutMs = tool.executionTimeoutMs ?? 600000;
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 60 * 60_000)
      throw Error(`${name}_execution_timeout_invalid`);
    return {
      id,
      description,
      schema,
      ...(sideEffect === 'none'
        ? { sideEffect, parallelRead: tool.parallelRead === true }
        : sideEffect
          ? { sideEffect }
          : {}),
      ...(display ? { display } : {}),
      executionTimeoutMs: timeoutMs,
      async run(input, run, signal, dispatch) {
        const lifetime = options.lifetime();
        const bridge = options.bridge();
        const invocation = currentModelInvocationOrigin();
        const pin = run.binding?.tools.find((tool) => tool.capability === id);
        const authority = options.authority();
        if (
          !lifetime ||
          !bridge ||
          !authority ||
          !invocation ||
          invocation.runId !== run.id ||
          !invocation.sessionId ||
          pin?.component?.packageDigest !== options.bundle.supply.digest ||
          !dispatch?.native ||
          !pin.sessionPlugin ||
          !('cordis' in pin.sessionPlugin) ||
          pin.sessionPlugin.cordis.sourceNamespace !== 'bundled' ||
          !pin.sessionPlugin.operations.includes(id) ||
          pin.sessionPlugin.cordis.packageKey !== name
        )
          throw Error(`${name}_plugin_dispatch_required`);
        const active = AbortSignal.any([
          lifetime,
          ...(signal ? [signal] : []),
          AbortSignal.timeout(timeoutMs)
        ]);
        const declared = dispatch.declaredArguments ?? input;
        const args = schema.parse(declared);
        const access = () => authority.invocation(run, id, declared, dispatch.native);
        const assertCurrent = async () => {
          active.throwIfAborted();
          await access();
          active.throwIfAborted();
        };
        active.throwIfAborted();
        const current = await access();
        active.throwIfAborted();
        await options.host.validateProgram(executableId);
        const prepared = tool.prepare
          ? await current.invocation.withCommitGuard(() =>
              tool.prepare!(args, run, {
                ownerId: current.ownerId,
                tenantId: invocation.principal.tenantId,
                userId: invocation.principal.subjectId
              })
            )
          : undefined;
        const hosts = prepared?.networkHosts ?? tool.networkHosts;
        const result = (await bridge.invokeBundle(
          {
            executableId,
            installationId: pin.component.installationId,
            invocation,
            toolName: id,
            arguments: prepared?.arguments ?? args,
            signal: active,
            assertCurrent,
            revoked: () => lifetime.aborted,
            readOnlyBrowser: tool.readOnlyBrowser(args),
            allowSameOriginPopups: tool.allowSameOriginPopups === true,
            useUniqueBrowser: tool.useUniqueBrowser === true,
            bundleGuard: async (task) => (await access()).invocation.withCommitGuard(task)
          },
          {
            entry: join(options.directory, adapter.path),
            sha256: adapter.digest.replace(/^sha256:/, ''),
            configuration: options.configuration,
            resources: tool.resources,
            displayName: typeof display?.provider === 'string' ? display.provider : name,
            ...(hosts ? { networkHosts: hosts } : {}),
            capabilities: tool.capabilities
          }
        )) as { structuredContent: Record<string, unknown> };
        return result.structuredContent;
      }
    };
  });
}
