import type { StandardPluginService, StandardResourceContext } from '@keeco/plugin-platform';
import type { PluginCapabilityRequirement } from '@keeco/contracts';
import type { declaredBundleAccess } from './declared-bundle-access.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { InvocationContext, ModelClient, ToolCapability } from '@keeco/agent-runtime';
import {
  GovernedLlmAdapter,
  type HarnessBootstrap,
  type HarnessMountRequest
} from '@keeco/execution-plane';
import type { Plugin } from '@keeco/cordis';
import type {
  ApprovalService,
  ToolExecutionInput,
  ToolExecutionToken,
  ToolRuntime
} from '@keeco/harness/runtime/tools';
import { generationTools, offerGenerationPorts } from '@keeco/harness';
import type { LlmRuntime } from '@keeco/harness/runtime/models';
import { HarnessError } from '@keeco/harness/runtime/types';

/** Authority exists only during an admitted tool call; package arguments cannot mint it. */
export const nativeInvocation = new AsyncLocalStorage<{
  invocation: InvocationContext;
  onPermissionDenied?(): void;
  /** Immutable, validated arguments of this exact operation, before handing control to package code. */
  operation?: { name: string; argumentsJson: string };
  installationId: string;
  publicationId: string;
  signal: AbortSignal;
}>();

const websiteRefusals = {
  select: {
    code: 'WEBSITE_TAB_REQUIRED',
    message: '未能从当前会话的已授权标签中定位目标网站标签。'
  },
  human: {
    code: 'WEBSITE_TAB_HUMAN_CONTROL',
    message: '目标网站标签正在人工接管中。'
  },
  busy: {
    code: 'WEBSITE_TAB_BUSY',
    message: '目标网站标签正在运行其他任务。'
  }
} as const;

export class WebsiteAdmissionError extends HarnessError {
  constructor(reason: keyof typeof websiteRefusals) {
    const { message, code } = websiteRefusals[reason];
    super(message, code);
  }
}

// The outer operation executor has already verified the installation pin and acquired its lease.
const admittedTool = new AsyncLocalStorage<{
  tenantId: string;
  installationId: string;
  publicationId: string;
  input: ToolExecutionInput;
  token?: ToolExecutionToken;
}>();

export async function executeAdmittedNativeTool(
  tools: ToolRuntime,
  binding: { tenantId: string; installationId: string; publicationId: string },
  input: ToolExecutionInput
) {
  const lifetime = new AbortController();
  const call = { ...input, signal: AbortSignal.any([input.signal, lifetime.signal]) };
  try {
    return await admittedTool.run({ ...binding, input: call }, () => tools.execute(call));
  } finally {
    lifetime.abort();
  }
}

/** Publish only the mounted generation, and withdraw its catalog entry with its Cordis scope. */
export function registerNativeCapability(
  bootstrap: HarnessBootstrap,
  request: HarnessMountRequest,
  tenantId: string,
  read: (name: string) => ToolCapability | null | undefined
) {
  const installationId = request.installationId;
  if (!installationId) throw new Error('Installed capabilities require an installation');
  const name = `plugin.native-${installationId}`;
  return bootstrap.capabilityCatalog.registerInstallation(name, () => {
    const generation = bootstrap.installationGeneration(installationId);
    if (!generation || generation.publicationId !== request.publicationId) return undefined;
    const definition = read(name);
    return definition?.inputSchema
      ? {
          name,
          description: definition.description ?? name,
          parameters: definition.inputSchema,
          sideEffect: definition.sideEffect,
          catalogScope: { tenantId }
        }
      : undefined;
  });
}

export function nativeHostServices(
  request: HarnessMountRequest,
  tenantId: string,
  client: () => ModelClient | null,
  registerCapability?: () => () => void,
  declared?: ReturnType<typeof declaredBundleAccess>,
  dependencies?: { context: StandardResourceContext; platform: () => StandardPluginService }
): readonly Plugin[] {
  return [
    {
      name: 'keeco-installed-services',
      inject: ['llm'],
      async apply(ctx) {
        if (dependencies) {
          const { context, platform } = dependencies;
          const binding = {
            installationId: context.installationId,
            controlVersion: context.controlVersion,
            digest: context.revisionDigest
          };
          ctx.provide('pluginCapabilities', {
            async resolve(kind: PluginCapabilityRequirement['kind'], id: string) {
              const scope = nativeInvocation.getStore();
              const call = admittedTool.getStore();
              if (
                !scope ||
                !call ||
                call.input.signal.aborted ||
                scope.signal.aborted ||
                scope.invocation.principal.tenantId !== tenantId ||
                scope.installationId !== binding.installationId ||
                scope.publicationId !== request.publicationId ||
                call.installationId !== scope.installationId ||
                call.publicationId !== scope.publicationId ||
                call.tenantId !== tenantId
              )
                throw Error('native_operation_not_admitted');
              const { subjectId, subjectKind, workspaceId } = scope.invocation.principal;
              const result = await platform().resolveRuntimeCapability(
                { tenantId, subjectId, subjectKind },
                binding,
                kind,
                id,
                workspaceId
              );
              call.input.signal.throwIfAborted();
              scope.signal.throwIfAborted();
              return result;
            }
          });
        }
        if (declared) {
          await declared.activate(ctx);
          offerGenerationPorts(ctx, { tools: generationTools(declared.principalOf) });
        }
        if (registerCapability) ctx.effect(registerCapability);
        const approval: ApprovalService = {
          check: async (execution) => {
            const scope = admittedTool.getStore();
            if (
              !scope ||
              scope.input.signal.aborted ||
              scope.tenantId !== tenantId ||
              scope.installationId !== request.installationId ||
              scope.publicationId !== request.publicationId ||
              scope.input.callId !== execution.callId ||
              scope.input.name !== execution.name ||
              scope.input.signal !== execution.signal ||
              JSON.stringify(scope.input.arguments) !== JSON.stringify(execution.arguments) ||
              execution.parent ||
              (scope.token !== undefined && scope.token !== execution.token)
            ) {
              return { kind: 'deny', reason: 'native_operation_not_admitted' };
            }
            // The registry mints this token once per dispatch. Policy rechecks may reuse it;
            // nested and replayed calls require their own admitted operation.
            scope.token = execution.token;
            return { kind: 'allow' };
          },
          ...(declared
            ? {
                authorizeDeclared: async (
                  exec: Parameters<NonNullable<ApprovalService['authorizeDeclared']>>[0]
                ) => {
                  const scope = nativeInvocation.getStore();
                  try {
                    return await declared.authorize(exec, scope);
                  } catch (error) {
                    scope?.onPermissionDenied?.();
                    throw error;
                  }
                }
              }
            : {}),
          request: async () => 'rejected'
        };
        ctx.provide('approval', approval);
        const adapter = new GovernedLlmAdapter(
          { keeco: { name: 'KeeCo authorized model' } },
          () => {
            const current = client();
            if (!current) throw new Error('governed model client unavailable');
            const scope = nativeInvocation.getStore();
            if (!scope) throw new Error('model calls require a governed native invocation');
            return {
              id: current.id,
              generate: (input) =>
                current.generate({
                  ...input,
                  signal: AbortSignal.any([scope.signal, ...(input.signal ? [input.signal] : [])])
                })
            };
          },
          async ({ callId, model }) => {
            const scope = nativeInvocation.getStore();
            if (
              !scope ||
              scope.signal.aborted ||
              scope.installationId !== request.installationId ||
              scope.publicationId !== request.publicationId ||
              scope.invocation.principal.tenantId !== tenantId ||
              !scope.invocation.modelIdentifier ||
              scope.invocation.modelIdentifier !== model
            )
              return null;
            return { ...scope.invocation, callId: `${scope.invocation.callId}:${callId}` };
          }
        );
        const llm = ctx.get('llm') as LlmRuntime;
        llm.registerAdapter(['keeco'], adapter);
        // The caller signal is mandatory even if package code forgets options.signal.
        ctx.on('llm/stream', async function* (_options, next) {
          const scope = nativeInvocation.getStore();
          if (!scope) throw new Error('model calls require a governed native invocation');
          scope.signal.throwIfAborted();
          yield* next();
        });
      }
    }
  ];
}
