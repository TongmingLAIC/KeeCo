import type { ExternalAgentMemoryFactory } from './memory-port.js';
import { externalAgentDelegationPlatformSupported } from './delegation-platform.js';
import { isNativeAcpProvider } from './native-acp-config.js';
import { DesktopAgentConnection, type DesktopAgentConnectionConfig } from './desktop-connection.js';
import type { ExternalFileApproval } from './file-permission.js';
import type { ProjectAccess } from './project-grants.js';
import type { Context, Plugin } from '@keeco/cordis';
import { z } from 'zod';
import {
  externalAgentNames,
  EXTERNAL_AGENT_DLP_NOTICE,
  EXTERNAL_AGENT_MODEL_CONTENT_POLICY
} from '@keeco/contracts';
import type { RunRecord, RunStore } from '@keeco/agent-runtime';
import { ownBuiltinTools } from '../owned-tools.js';
import { sessionToolContext } from '../tool-context.js';
import type { BuiltinToolContribution } from '../types.js';
import type { CodexConnection } from './codex.js';
import type { ExternalAgentStore } from './store.js';
import type { ClaudeConnection } from './claude.js';

import type { OpenCodeConnection } from './opencode.js';

export interface ExternalAgentAuthority {
  memory?(
    run: RunRecord,
    provider: 'codex' | 'claude-code',
    ownerId: string,
    authorize: () => Promise<void>
  ): ExternalAgentMemoryFactory;
  present?(run: RunRecord, activity: import('./store.js').StoredExternalActivity): Promise<void>;
  modelAccess?(
    run: RunRecord,
    identifier: string
  ): Promise<import('./model-relay.js').ExternalModelAccess>;
  nativeSession?(
    run: RunRecord,
    provider: string,
    project?: ProjectAccess
  ): Promise<string | undefined>;
  projectAccess?(
    run: RunRecord,
    provider: 'codex' | import('./desktop-protocols.js').DesktopProvider
  ): Promise<ProjectAccess | undefined>;
  approveFile?(
    run: RunRecord,
    request: ExternalFileApproval,
    signal: AbortSignal
  ): Promise<boolean>;
  /** Resolve authoritative ownerId, verify current Run, binding and capability. */
  authorize(
    run: RunRecord,
    capability: string,
    args: Record<string, unknown>,
    callId: string
  ): Promise<string>;
}
declare module '@keeco/cordis' {
  interface Context {
    deepseekHarnessConnection: {
      tools: readonly BuiltinToolContribution[];
      connection: DesktopAgentConnection;
    };
    openClawConnection: {
      tools: readonly BuiltinToolContribution[];
      connection: DesktopAgentConnection;
    };
    cursorConnection: {
      tools: readonly BuiltinToolContribution[];
      connection: DesktopAgentConnection;
    };
    hermesAgentConnection: {
      tools: readonly BuiltinToolContribution[];
      connection: DesktopAgentConnection;
    };
    zcodeConnection: {
      tools: readonly BuiltinToolContribution[];
      connection: DesktopAgentConnection;
    };
    workbuddyConnection: {
      tools: readonly BuiltinToolContribution[];
      connection: DesktopAgentConnection;
    };
    openCodeConnection: {
      tools: readonly BuiltinToolContribution[];
      connection: OpenCodeConnection;
    };
    claudeConnection: { tools: readonly BuiltinToolContribution[]; connection: ClaudeConnection };
    codexConnection: { tools: readonly BuiltinToolContribution[]; connection: CodexConnection };
  }
}

export interface SharedPluginInput {
  store: ExternalAgentStore;
  runs: Pick<RunStore, 'getRun' | 'revalidateSessionRun'>;
  authority: ExternalAgentAuthority;
  environment?: NodeJS.ProcessEnv;
}

export function createDesktopAgentCordisPlugin(
  input: SharedPluginInput & {
    config: DesktopAgentConnectionConfig;
    resolveConfig?: (ownerId: string) => Promise<DesktopAgentConnectionConfig>;
  }
): ExternalConnectionPlugin {
  const provider = input.config.provider;
  return createConnectionPlugin({
    ...input,
    provider: externalAgentNames[provider],
    projectFiles: true,
    modelAccess: true,
    service: (
      {
        cursor: 'cursorConnection',
        zcode: 'zcodeConnection',
        workbuddy: 'workbuddyConnection',
        'deepseek-harness': 'deepseekHarnessConnection',
        openclaw: 'openClawConnection',
        'hermes-agent': 'hermesAgentConnection'
      } as const
    )[provider],
    name: `keeco-${provider}-connection`,
    capabilities: {
      run: `external.${provider}.run`,
      status: `external.${provider}.status`,
      reconcile: `external.${provider}.reconcile`
    },
    create: () => new DesktopAgentConnection(input.config, input.store),
    ...(input.resolveConfig
      ? {
          refresh: async (ownerId: string) =>
            new DesktopAgentConnection(await input.resolveConfig!(ownerId), input.store)
        }
      : {}),
    runDescription: `通过桌面 ${isNativeAcpProvider(provider) ? externalAgentNames[provider] : provider === 'zcode' ? 'ZCode Protocol' : 'WorkBuddy ACP/A2A'} 委托任务，可在本会话任务目录读写文件、修改代码。文件修改经 KeeCo 审批，命令执行和越界权限拒绝；本机模式由原应用读取自己的登录与模型；明确关联的原生会话使用原运行时上下文，不自动共享 KeeCo 的其他记忆。`,
    reconcileDescription:
      '检查本会话未知任务记录，不重试；已退出的外部进程不能核对其内存中的任务终态。'
  });
}

export interface ExternalConnectionPlugin extends Plugin.Object {
  /** Stable Session definitions dispatch through the currently active plugin fiber. */
  sessionTools(ctx: Context): BuiltinToolContribution[];
}

export function createConnectionPlugin(
  input: SharedPluginInput & {
    config: { timeoutMs: number };
    provider: string;
    projectFiles?: true;
    modelAccess?: true;
    memoryProvider?: 'codex' | 'claude-code';
    service:
      | 'deepseekHarnessConnection'
      | 'openClawConnection'
      | 'hermesAgentConnection'
      | 'cursorConnection'
      | 'codexConnection'
      | 'claudeConnection'
      | 'openCodeConnection'
      | 'zcodeConnection'
      | 'workbuddyConnection';
    name: string;
    capabilities: { run: string; status: string; reconcile: string };
    create(): CodexConnection | ClaudeConnection | OpenCodeConnection | DesktopAgentConnection;
    refresh?: (
      ownerId: string
    ) => Promise<CodexConnection | ClaudeConnection | OpenCodeConnection | DesktopAgentConnection>;
    runDescription: string;
    reconcileDescription: string;
  }
): ExternalConnectionPlugin {
  const definitions = {
    reconcile: {
      id: input.capabilities.reconcile,
      description: input.reconcileDescription,
      schema: z.strictObject({}),
      sideEffect: 'idempotent',
      display: { provider: input.provider, operation: '核对任务状态' }
    },
    status: {
      id: input.capabilities.status,
      description: `检查桌面 ${input.provider} 连接的安装状态和控制范围，不启动任务、不读取外部历史或凭据。`,
      schema: z.strictObject({}),
      sideEffect: 'none',
      display: { provider: input.provider, operation: '检查连接' }
    },
    run: {
      id: input.capabilities.run,
      description: `${input.runDescription} ${['deepseek-harness', 'openclaw', 'hermes-agent'].includes(input.provider) ? '模型来源由用户选择；使用 KeeCo 模型时经统一网关与资源授权。' : EXTERNAL_AGENT_DLP_NOTICE}`,
      schema: z.strictObject({ prompt: z.string().trim().min(1).max(32_768) }),
      sideEffect: 'external-unknown',
      executionTimeoutMs: input.config.timeoutMs + 20_000,
      display: { provider: input.provider, operation: '委托任务' }
    }
  } satisfies Record<string, Omit<BuiltinToolContribution, 'run'>>;
  // run is only bindable where the platform delegation rule passes; status
  // stays bound everywhere as the self-diagnosis entry.
  const runBindable = externalAgentDelegationPlatformSupported(
    input.capabilities.run.replace(/^external\./, '').replace(/\.run$/, '')
  );
  return {
    name: input.name,
    sessionTools(ctx) {
      return Object.values(definitions)
        .filter((definition) => definition.id !== input.capabilities.run || runBindable)
        .map((definition) => ({
          ...definition,
          run(...args) {
            const active = ctx.get(input.service)?.tools.find((tool) => tool.id === definition.id);
            if (!active) throw new Error('external_agent_plugin_disabled');
            return active.run(...args);
          }
        }));
    },
    provide: [input.service],
    apply(ctx: Context) {
      const connection = input.create();
      let closed = false;
      const active = new Set<typeof connection>();
      ctx.effect(() => async () => {
        closed = true;
        await Promise.all([connection.close(), ...[...active].map((item) => item.close())]);
      });
      const use = async <T>(
        ownerId: string,
        work: (current: typeof connection) => Promise<T>
      ): Promise<T> => {
        if (closed) throw new Error('external_agent_plugin_closed');
        const current = input.refresh ? await input.refresh(ownerId) : connection;
        if (closed) {
          await current.close();
          throw new Error('external_agent_plugin_closed');
        }
        active.add(current);
        try {
          return await work(current);
        } finally {
          active.delete(current);
          if (input.refresh) await current.close();
        }
      };
      const authorize = async (
        run: RunRecord,
        capability: string,
        args: Record<string, unknown>,
        callId: string
      ) => {
        const current = await input.runs.getRun(run.id);
        if (
          !current?.binding ||
          current.status !== 'running' ||
          current.tenantId !== run.tenantId ||
          current.workspaceId !== run.workspaceId ||
          current.binding.closureDigest !== run.binding?.closureDigest ||
          current.input.sessionContext?.sessionId !== run.input.sessionContext?.sessionId ||
          !current.binding.tools.some(
            (tool) => tool.capability === capability && tool.capabilityVersion === '1.0.0'
          ) ||
          !(await input.runs.revalidateSessionRun?.(current.id))?.ok
        )
          throw new Error('external_agent_authorization_revoked');
        const selected = current.input.sessionContext?.externalAgent;
        if (
          selected &&
          (capability !== `external.${selected}.run` || args.prompt !== current.input.prompt)
        )
          throw new Error('external_agent_selection_mismatch');
        return input.authority.authorize(current, capability, args, callId);
      };
      const tools: BuiltinToolContribution[] = [
        {
          ...definitions.reconcile,
          async run(args, run, signal, dispatch) {
            const context = sessionToolContext(run, dispatch);
            const ownerId = await authorize(
              run,
              input.capabilities.reconcile,
              args,
              context.callId
            );
            return use(ownerId, (connection) =>
              connection.reconcile({
                ownerId,
                sessionId: context.sessionId,
                runId: run.id,
                executionScope: { tenantId: run.tenantId, workspaceId: run.workspaceId },
                callId: context.callId,
                signal: signal ?? new AbortController().signal,
                async authorize() {
                  if (
                    (await authorize(run, input.capabilities.reconcile, args, context.callId)) !==
                    ownerId
                  )
                    throw new Error('external_agent_account_changed');
                }
              })
            );
          }
        },
        {
          ...definitions.status,
          async run(args, run, _signal, dispatch) {
            const context = sessionToolContext(run, dispatch);
            const ownerId = await authorize(run, input.capabilities.status, args, context.callId);
            const result = await use(ownerId, (connection) => connection.status(ownerId));
            return { modelContentPolicy: EXTERNAL_AGENT_MODEL_CONTENT_POLICY, ...result };
          }
        },
        {
          ...definitions.run,
          async run(args, run, signal, dispatch) {
            // Bindings created before the platform gate removed run must fail
            // with a directed next step instead of a raw runtime error.
            if (!runBindable)
              throw new Error(
                `external_agent_unsupported_platform: 本平台暂不支持 ${input.provider} 委托执行；先调 ${input.capabilities.status} 查看 runtimeSupported。`
              );
            const context = sessionToolContext(run, dispatch);
            const ownerId = await authorize(run, input.capabilities.run, args, context.callId);
            const result = await use(ownerId, async (connection) => {
              const selectedProvider = run.input.sessionContext?.externalAgent;
              const project =
                input.projectFiles &&
                (selectedProvider === 'codex' ||
                  selectedProvider === 'zcode' ||
                  selectedProvider === 'workbuddy' ||
                  (selectedProvider && isNativeAcpProvider(selectedProvider)))
                  ? await input.authority.projectAccess?.(run, selectedProvider)
                  : undefined;
              if (run.input.sessionContext?.externalProjectGrantId && !project)
                throw new Error('project_grant_unavailable');
              const nativeSessionRef = await input.authority.nativeSession?.(
                run,
                selectedProvider ?? '',
                project
              );
              const reauthorize = async () => {
                if (
                  (await authorize(run, input.capabilities.run, args, context.callId)) !== ownerId
                )
                  throw new Error('external_agent_account_changed');
              };
              return connection.run({
                ...(input.memoryProvider && input.authority.memory
                  ? {
                      memory: input.authority.memory(
                        run,
                        input.memoryProvider,
                        ownerId,
                        reauthorize
                      )
                    }
                  : {}),
                ...(input.authority.present
                  ? {
                      present: (activity: import('./store.js').StoredExternalActivity) =>
                        input.authority.present!(run, activity)
                    }
                  : {}),
                ...(input.modelAccess && input.authority.modelAccess
                  ? {
                      modelAccess: (identifier: string) =>
                        input.authority.modelAccess!(run, identifier)
                    }
                  : {}),
                ...(nativeSessionRef ? { nativeSessionRef } : {}),
                ...(project ? { project } : {}),
                ownerId,
                sessionId: context.sessionId,
                runId: run.id,
                executionScope: { tenantId: run.tenantId, workspaceId: run.workspaceId },
                callId: run.input.sessionContext?.externalAgent
                  ? `selected:${run.id}`
                  : context.callId,
                prompt: String(args.prompt),
                signal: signal ?? new AbortController().signal,
                ...(input.projectFiles && input.authority.approveFile
                  ? {
                      approveFile: (request: ExternalFileApproval, active: AbortSignal) =>
                        input.authority.approveFile!(run, request, active)
                    }
                  : {}),
                authorize: reauthorize
              });
            });
            return { modelContentPolicy: EXTERNAL_AGENT_MODEL_CONTENT_POLICY, ...result };
          }
        }
      ];
      ctx.provide(input.service, { connection, tools: ownBuiltinTools(ctx, tools) });
    }
  };
}
